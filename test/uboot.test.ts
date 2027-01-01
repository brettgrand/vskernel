import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { tinkerInstall, tinkerPreflight, tinkerSetUp } from '../src/core/tinker';
import { fakeTinker, scratch } from './fake';

/**
 * Runs the Tinker Board's boot script in a real U-Boot, in QEMU. See build-uboot.sh.
 * With TINKER_OBJ, a build for the board, it also starts that kernel and lets it crash.
 */
const { UBOOT: uboot, TINKER_OBJ: kernel } = process.env;
const SECTOR = 8120;
process.env.PATH += ':/usr/sbin:/sbin';

// /boot/boot.cmd from Armbian 26.11 for the Tinker Board. Source: github.com/armbian/build (GPL-2.0).
const FIXTURE = path.resolve('test/fixtures/armbian-rk3288.boot.cmd');
// The emulated board has its memory elsewhere, and there is no Armbian kernel to start.
const script = () => fs.readFileSync(FIXTURE, 'utf8')
  .replace('0x39000000', '0x49000000').replace('0x21000000', '0x4b000000').replace(/^bootz .*$/m, 'echo NORMAL BOOT');

const qemu = (card: string) => ['-M', 'virt', '-cpu', 'cortex-a15', '-m', '1024', '-display', 'none', '-monitor', 'none', '-nic', 'none',
  '-serial', 'stdio', '-bios', uboot!, '-device', 'sdhci-pci', '-device', 'sd-card,drive=card', '-drive', `id=card,if=none,format=raw,file=${card}`];

/**
 * Starts the board from `card` and runs the boot script. Returns what it printed, and
 * whether the board then restarted, which ends QEMU. The card keeps its state.
 */
async function boot(card: string, seconds = 45): Promise<{ text: string; restarted: boolean }> {
  const vm = spawn('qemu-system-arm', [...qemu(card), '-no-reboot'], { stdio: ['pipe', 'pipe', 'inherit'] });
  let text = '';
  let exited = false;
  let wake = () => {};
  vm.stdout.on('data', d => { text += String(d).replaceAll('\r', ''); wake(); });
  vm.on('error', e => { text += e; exited = true; wake(); });
  vm.stdin.on('error', () => {}); // It may exit while being written to.
  vm.on('close', () => { exited = true; wake(); });
  const end = Date.now() + seconds * 1000;
  const until = async (done: () => boolean) => {
    while (!done()) {
      if (Date.now() > end || exited) throw new Error(`The board stopped after:\n${text.slice(-3000)}`);
      await new Promise<void>(resolve => { wake = resolve; setTimeout(resolve, 500); });
    }
  };
  try {
    await until(() => text.includes('stop autoboot'));
    vm.stdin.write('\n');
    await until(() => /^=> /m.test(text));
    text = '';
    vm.stdin.write('pci enum; setenv devtype mmc; setenv devnum 0; setenv prefix /boot/; setenv kernel_addr_r 0x42000000; ' +
      'setenv fdt_addr_r 0x48000000; load mmc 0 0x4a000000 /boot/boot.scr; source 0x4a000000; echo; echo SCRIPT END\n');
    await until(() => {
      // QEMU 10.2 can sleep through the kernel's request to restart until it gets some input.
      if (!exited && /^.*Rebooting in/m.test(text)) vm.stdin.write('\n');
      return exited || /^SCRIPT END$/m.test(text);
    });
    return { text, restarted: exited && vm.exitCode === 0 };
  } finally {
    vm.kill('SIGKILL');
  }
}

/** An SD card image with Armbian's layout, set up by VSKernel and with a kernel waiting to be tried. */
function makeCard(image: Buffer, dtb: Buffer, bootargs: (script: string) => string = s => s): string {
  const b = fakeTinker({ 'boot/boot.cmd': script(), 'boot/boot.scr': '\0'.repeat(72) + script(), 'bin/mkimage': '#!/bin/sh\nexec /usr/bin/mkimage "$@"\n' });
  assert.equal(b.run(tinkerSetUp()), 'ok');
  b.upload();
  fs.writeFileSync(b.at('tmp/vskernel-boot/zImage'), image);
  fs.writeFileSync(b.at('tmp/vskernel-boot/rk3288-tinker-s.dtb'), dtb);
  assert.equal(b.run(tinkerPreflight('7.4.0')), 'ok');
  assert.equal(b.run(tinkerInstall('7.4.0')), 'ok');
  const own = b.at('boot/vskernel/boot');
  fs.writeFileSync(`${own}.cmd`, bootargs(fs.readFileSync(`${own}.cmd`, 'utf8')));
  execFileSync('mkimage', ['-C', 'none', '-A', 'arm', '-T', 'script', '-d', `${own}.cmd`, `${own}.scr`], { stdio: 'ignore' });

  const dir = scratch({});
  const root = path.join(dir, 'root');
  fs.mkdirSync(root);
  fs.cpSync(b.at('boot'), path.join(root, 'boot'), { recursive: true });
  const card = path.join(dir, 'card.img');
  fs.copyFileSync(b.at('dev/mmcblk0'), card);
  fs.truncateSync(card, 128 << 20);
  execFileSync('sfdisk', ['-q', card], { input: 'start=8192, type=83' });
  execFileSync('mkfs.ext4', ['-q', '-F', '-O', '^metadata_csum_seed,^orphan_file', '-d', root, '-E', `offset=${8192 * 512}`, card, '100M'], { stdio: 'ignore' });
  return card;
}

test('U-Boot: a kernel that cannot be loaded leads to a normal boot', { skip: !uboot && 'set UBOOT to run' }, async () => {
  const card = makeCard(Buffer.from('x'), Buffer.alloc(0), s => s.replace(/bootz [^;]*/, 'false'));
  const before = fs.readFileSync(card);
  assert.equal(before.toString('latin1', SECTOR * 512, SECTOR * 512 + 4), 'VSKN');
  const first = await boot(card);
  const second = await boot(card);
  assert.match(first.text, /VSKernel: trying 7\.4\.0 once[^]*could not start it[^]*^NORMAL BOOT/m);
  assert.doesNotMatch(second.text, /VSKernel/);
  assert.match(second.text, /^NORMAL BOOT/m);
  // Only the flag has changed.
  before.fill(0, SECTOR * 512, (SECTOR + 1) * 512);
  assert.ok(before.equals(fs.readFileSync(card)));
});

test('U-Boot: a kernel that crashes leads to a normal boot', { skip: !(uboot && kernel) && 'set UBOOT and TINKER_OBJ to run' }, async () => {
  const dtb = path.join(scratch({}), 'virt.dtb');
  execFileSync('qemu-system-arm', qemu('/dev/null').map(a => a === 'virt' ? `virt,dumpdtb=${dtb}` : a), { stdio: 'ignore' });
  // It has no driver for this SD card, so it panics for want of a root file system.
  const card = makeCard(fs.readFileSync(path.join(kernel!, 'arch/arm/boot/zImage')), fs.readFileSync(dtb),
    s => s.replace('rootwait ', '').replace('ttyS2,115200n8', 'ttyAMA0').replace('panic=10', 'panic=1'));
  const first = await boot(card);
  const second = await boot(card);
  assert.match(first.text, /VSKernel: trying[^]*Linux version[^]*Kernel panic[^]*Rebooting in 1 seconds/);
  assert.doesNotMatch(first.text, /^NORMAL BOOT/m);
  assert.ok(first.restarted);
  assert.doesNotMatch(second.text, /VSKernel/);
  assert.match(second.text, /^NORMAL BOOT/m);
});
