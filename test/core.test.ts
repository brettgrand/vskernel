import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { parseCheckpatch } from '../src/core/checkpatch';
import { changes, configValues, fileKinds, FileLists, leftOut, parseDryRun, planDir, planSource, setUpPlan, compileCommandsText, sourceFiles } from '../src/core/files';
import { parseCompilerLine } from '../src/core/gcc';
import { KconfigSession } from '../src/core/kconfig';
import { BuildConfig, configArch, makeArgs, moduleName, moduleTarget, relativeToTree } from '../src/core/make';
import { navigates, updateNavigation } from '../src/core/navigation';
import { controlledFiles, optionFiles } from '../src/core/optionFiles';
import { piCleanup, piDeploy, piInstall, piMissingOptions, piPreflight } from '../src/core/pi';
import { BOOT_HOOK, tinkerCleanup, tinkerDeploy, tinkerInstall, tinkerMissingOptions, tinkerPreflight, tinkerSetUp } from '../src/core/tinker';
import { sq, sshDeployKernel, sshReloadModule, vngArgs } from '../src/core/target';
import { discoverTrees, findTree, foreignObjDir, sourceVersion, staleBuild } from '../src/core/tree';
import { armbianScript, fakeBoard, fakeTinker, scratch } from './fake';

const MAKEFILE = 'VERSION = 7\nPATCHLEVEL = 4\nSUBLEVEL = 0\nEXTRAVERSION = -rc1\nNAME = X\n';
const cfg: BuildConfig = { tree: '/src', objDir: '/obj', jobs: 4, extraArgs: ['W=1'], arch: 'arm64', crossCompile: 'aarch64-linux-gnu-' };

test('source version, with and without EXTRAVERSION', () => {
  assert.equal(sourceVersion(MAKEFILE), '7.4.0-rc1');
  assert.equal(sourceVersion(MAKEFILE.replace(' -rc1', '')), '7.4.0');
});

test('finds the enclosing tree', () => {
  const t = scratch({ Kbuild: '', MAINTAINERS: '', 'scripts/checkpatch.pl': '', Makefile: '', 'mm/slub.c': '' });
  assert.equal(findTree(path.join(t, 'mm')), t);
  assert.equal(findTree(os.tmpdir()), undefined);
});

test('stale builds are reported', () => {
  const at = (release: string) => scratch({ Makefile: MAKEFILE, 'include/config/kernel.release': release });
  const check = (r: string) => { const t = at(r); return staleBuild(t, t); };
  assert.equal(check('7.4.0-rc1-00012-gabc\n'), undefined);
  assert.match(check('6.15.0\n')!, /6\.15\.0.*7\.4\.0-rc1/);
  assert.ok(check('7.4.0-rc10\n'));
});

test('make arguments', () => {
  assert.deepEqual(makeArgs(cfg, ['a.o']), ['-j4', 'O=/obj', 'ARCH=arm64', 'CROSS_COMPILE=aarch64-linux-gnu-', 'W=1', 'a.o']);
  assert.deepEqual(makeArgs({ tree: '/s', objDir: '/s', jobs: 1, extraArgs: [] }), ['-j1']);
});

test('paths outside the tree are rejected', () => {
  assert.equal(relativeToTree('/src', '/src/mm/slub.c'), 'mm/slub.c');
  assert.equal(relativeToTree('/src', '/other/a.c'), undefined);
});

test('finds the module for single-file, composite, and nested sources', () => {
  const o = scratch({
    'drivers/net/dummy.mod': 'drivers/net/dummy.o\n',
    'fs/foo/foo-fs.mod': 'fs/foo/super.o\nfs/foo/sub/inode.o\n',
  });
  assert.equal(moduleTarget(o, 'drivers/net/dummy.c'), 'drivers/net/dummy.ko');
  assert.equal(moduleTarget(o, 'fs/foo/super.c'), 'fs/foo/foo-fs.ko');
  assert.equal(moduleTarget(o, 'fs/foo/sub/inode.c'), 'fs/foo/foo-fs.ko');
  assert.equal(moduleTarget(o, 'mm/slub.c'), undefined);
  assert.equal(moduleName('fs/foo/foo-fs.ko'), 'foo_fs');
});

test('checkpatch output', () => {
  assert.deepEqual(parseCheckpatch('/a/b.c:3: ERROR:OPEN_BRACE: open brace: bad\nnoise\n'),
    [{ line: 3, severity: 'ERROR', type: 'OPEN_BRACE', message: 'open brace: bad' }]);
});

test('vng arguments', () => {
  assert.deepEqual(vngArgs({ type: 'vng', name: 'v', memory: '4G', cpus: 2 }, '/obj', true),
    ['--run', '/obj', '--rwdir=/obj/.vskernel/vm', '--shell', '/obj/.vskernel/vm/shell', '--memory', '4G', '--cpus', '2', '--debug', '--append', 'nokaslr']);
});

test('ssh scripts are valid shell, and quoting survives', () => {
  const t = { type: 'ssh' as const, name: 'b', host: 'pi', kernelPath: "/boot/it's here", postDeploy: 'sudo reboot' };
  const deploy = sshDeployKernel(t, cfg, '7.4.0');
  for (const s of [deploy, sshReloadModule(t, '/obj/a b/foo-bar.ko')]) execFileSync('sh', ['-n', '-c', s]);
  assert.match(deploy, /'pi:\/lib\/modules\/7\.4\.0\/'/);
  assert.equal(execFileSync('sh', ['-c', `printf %s ${sq("a'b $x")}`]).toString(), "a'b $x");
  assert.throws(() => sshDeployKernel({ ...t, kernelPath: undefined }, cfg, '7.4.0'), /kernelPath/);
});

test('discovers trees at, above, and inside a folder', () => {
  const tree = (d: string) => ({ [`${d}/Kbuild`]: '', [`${d}/MAINTAINERS`]: '', [`${d}/scripts/checkpatch.pl`]: '', [`${d}/Makefile`]: '' });
  const root = scratch({ ...tree('a'), ...tree('b'), 'other/x': '' });
  const [a, b] = [path.join(root, 'a'), path.join(root, 'b')];
  assert.deepEqual(discoverTrees([root]).sort(), [a, b]);
  assert.deepEqual(discoverTrees([path.join(a, 'scripts'), a]), [a]);
  assert.deepEqual(discoverTrees([path.join(root, 'other'), '/nonexistent']), []);
});

test('a build directory belonging to another tree is detected', () => {
  const root = scratch({ 'a/x': '', 'b/x': '', 'obj/x': '' });
  const at = (d: string) => path.join(root, d);
  assert.equal(foreignObjDir(at('a'), at('obj')), undefined);
  fs.symlinkSync(at('a'), at('obj/source'));
  assert.equal(foreignObjDir(at('a'), at('obj')), undefined);
  assert.equal(foreignObjDir(at('b'), at('obj')), fs.realpathSync(at('a')));
});

test('compiler output', () => {
  const root = scratch({ 'src/mm/a.c': '', 'obj/x': '' });
  const dirs = [path.join(root, 'obj'), path.join(root, 'src')];
  const want = { file: path.join(root, 'src/mm/a.c'), line: 3, column: 9, severity: 'error', message: 'bad: thing' };
  assert.deepEqual(parseCompilerLine('mm/a.c:3:9: error: bad: thing', dirs), want);
  assert.deepEqual(parseCompilerLine('../src/mm/a.c:3:9: fatal error: bad: thing\r', dirs), want);
  assert.equal(parseCompilerLine('mm/a.c:3:9: note: here', dirs), undefined);
  assert.equal(parseCompilerLine('  CC      mm/a.o', dirs), undefined);
});

test('Pi scripts are valid shell and never write config.txt', () => {
  const deploy = piDeploy({ type: 'rpi4', name: 'p', host: "me@pi" }, cfg, '7.4.0-vskernel+');
  for (const s of [deploy, piPreflight('7.4.0'), piInstall('7.4.0'), piCleanup()]) execFileSync('sh', ['-n', '-c', s]);
  for (const l of piInstall('7.4.0').split('\n')) assert.doesNotMatch(l, /(tee|cp|mv|rm) .*\/config\.txt/);
  assert.throws(() => piDeploy({ type: 'rpi4', name: 'p', host: 'pi' }, cfg, '7.4; rm -rf /'), /Unexpected/);
  assert.deepEqual(piMissingOptions('CONFIG_ARM64=y\nCONFIG_EXT4_FS=m\nCONFIG_MMC_BLOCK=y\n'), ['MMC_SDHCI_IPROC', 'EXT4_FS']);
});

const ubuntu = {
  'boot/firmware/autoboot.txt': '[all]\ntryboot_a_b=1\n',
  'boot/firmware/config.txt': '[all]\nos_prefix=current/\n\n[tryboot]\nos_prefix=new/\n\n[all]\nkernel=vmlinuz\ninitramfs initrd.img followkernel\n',
  'boot/firmware/current/state': 'good\n',
  'boot/firmware/current/vmlinuz': 'ubuntu',
  'boot/firmware/current/cmdline.txt': 'console=tty1 root=LABEL=writable rootfstype=ext4 panic=10 rootwait\n',
  'boot/firmware/old/state': 'good\n',
};

test('Pi with two startup slots: uses the spare one and empties it', () => {
  const pi = fakeBoard(ubuntu);
  const kept = Object.keys(ubuntu).map(f => pi.read(f));
  for (let i = 0; i < 2; i++) {
    pi.upload();
    assert.equal(pi.run(piPreflight('7.4.0')), 'ok');
    assert.equal(pi.run(piInstall('7.4.0')), 'ok');
  }
  assert.deepEqual(fs.readdirSync(pi.at('boot/firmware/new')).sort(), ['bcm2711-rpi-4-b.dtb', 'cmdline.txt', 'vmlinuz', 'vskernel.txt']);
  assert.equal(pi.read('boot/firmware/new/vmlinuz'), 'test kernel');
  assert.equal(pi.read('boot/firmware/new/cmdline.txt'), 'console=tty1 root=PARTUUID=c1b80844-02 rootfstype=ext4 panic=10 rootwait panic=10\n');
  assert.equal(fs.existsSync(pi.at('boot/firmware/tryboot.txt')), false);
  assert.equal(pi.run(piCleanup()), 'ok');
  assert.equal(fs.existsSync(pi.at('boot/firmware/new')), false);
  assert.deepEqual(Object.keys(ubuntu).map(f => pi.read(f)), kept);
});

test('Pi with two startup slots: leaves Ubuntu updates alone', () => {
  const cases: [Record<string, string>, RegExp][] = [
    [{ 'boot/firmware/new/state': 'unknown\n' }, /update waiting/],
    [{ 'boot/firmware/new/state': 'trying\n', 'boot/firmware/new/vskernel.txt': '' }, /update waiting/],
    [{ 'boot/firmware/new/state': 'bad\n' }, /did not start/],
    [{ 'boot/firmware/new/other': '' }, /something else/],
    [{ 'boot/firmware/current/state': 'trying\n' }, /not finished/],
    [{ 'boot/firmware/config.txt': 'kernel=vmlinuz\n' }, /does not know/],
  ];
  for (const [files, error] of cases) {
    const pi = fakeBoard({ ...ubuntu, ...files });
    pi.upload();
    const before = fs.readdirSync(pi.at('boot'), { recursive: true });
    assert.match(pi.run(piPreflight('7.4.0')), error);
    assert.match(pi.run(piInstall('7.4.0')), error);
    pi.run(piCleanup());
    assert.deepEqual(fs.readdirSync(pi.at('boot'), { recursive: true }), before);
    assert.equal(fs.existsSync(pi.at('lib/modules/7.4.0')), false);
  }
  const pi = fakeBoard(ubuntu);
  fs.writeFileSync(pi.at('proc/locks'), `1: POSIX  ADVISORY  WRITE 9 b3:02:${fs.statSync(pi.at('var/lib/dpkg/lock-frontend')).ino} 0 EOF\n`);
  assert.match(pi.run(piPreflight('7.4.0')), /installing updates/);
  fs.writeFileSync(pi.at('bin/df'), '#!/bin/sh\nprintf "h\\nd 1 1 4096 1 /\\n"\n', { mode: 0o755 });
  fs.writeFileSync(pi.at('proc/locks'), '');
  pi.upload();
  assert.match(pi.run(piInstall('7.4.0')), /4 MB free/);
  assert.equal(fs.existsSync(pi.at('boot/firmware/new')), false);
});

test('Pi with Raspberry Pi OS: uses tryboot.txt', () => {
  const config = 'dtparam=audio=on\ndtoverlay=vc4-kms-v3d\nauto_initramfs=1\n[all]\nenable_uart=1\n';
  const pi = fakeBoard({ 'boot/firmware/config.txt': config, 'boot/firmware/cmdline.txt': 'root=PARTUUID=ab-02 rootwait\n' });
  pi.upload();
  assert.equal(pi.run(piPreflight('7.4.0')), 'ok');
  assert.equal(pi.run(piInstall('7.4.0')), 'ok');
  assert.equal(pi.read('boot/firmware/config.txt'), config);
  assert.equal(pi.read('boot/firmware/vskernel/kernel8.img'), 'test kernel');
  assert.equal(pi.read('boot/firmware/vskernel/cmdline.txt'), 'root=PARTUUID=ab-02 rootwait panic=10\n');
  const tryboot = pi.read('boot/firmware/tryboot.txt');
  assert.match(tryboot, /^# Written by VSKernel.*\n\[all\]\nenable_uart=1\n\n\[all\]\nos_prefix=vskernel\/\nkernel=kernel8\.img\n/);
  assert.equal(pi.run(piCleanup()), 'ok');
  assert.equal(pi.read('boot/firmware/tryboot.txt'), tryboot);
  fs.writeFileSync(pi.at('boot/firmware/tryboot.txt'), 'kernel=other\n');
  assert.match(pi.run(piPreflight('7.4.0')), /already used/);
});

test('Tinker Board: setup adds to the boot script once and keeps the original', () => {
  const b = fakeTinker();
  assert.match(b.run(tinkerPreflight('7.4.0')), /not set up/);
  assert.equal(b.run(tinkerSetUp()), 'ok');
  const once = b.read('boot/boot.cmd');
  assert.equal(b.run(tinkerSetUp()), 'ok');
  assert.equal(b.read('boot/boot.cmd'), once);
  assert.equal(b.read('boot/boot.scr').slice(72), once);
  const lines = once.split('\n');
  assert.equal([...lines.slice(0, 4), ...lines.slice(4 + BOOT_HOOK.split('\n').length)].join('\n'), armbianScript);
  assert.equal(b.read('boot/boot.cmd.before-vskernel'), armbianScript);
  assert.equal(b.read('boot/boot.scr.before-vskernel').slice(72), armbianScript);
  assert.deepEqual(fs.readdirSync(b.at('boot')).sort(),
    ['armbianEnv.txt', 'boot.cmd', 'boot.cmd.before-vskernel', 'boot.scr', 'boot.scr.before-vskernel', 'zImage']);
  // An Armbian update that replaces the script is noticed, and setup can be repeated.
  for (const [f, text] of [['boot.cmd', `${armbianScript}# new\n`], ['boot.scr', `${'\0'.repeat(72)}${armbianScript}# new\n`]]) fs.writeFileSync(b.at(`boot/${f}`), text);
  assert.match(b.run(tinkerPreflight('7.4.0')), /not set up/);
  assert.equal(b.run(tinkerSetUp()), 'ok');
  assert.equal(b.run(tinkerPreflight('7.4.0')), 'ok');
  assert.match(b.read('boot/boot.cmd.before-vskernel'), /# new/);
});

test('Tinker Board: a trial boot sets the flag and touches nothing else', () => {
  const b = fakeTinker();
  assert.equal(b.run(tinkerSetUp()), 'ok');
  const before = [b.card(), b.read('boot/boot.scr'), b.read('boot/zImage')];
  for (let i = 0; i < 2; i++) {
    b.upload();
    assert.equal(b.run(tinkerPreflight('7.4.0')), 'ok');
    assert.equal(b.run(tinkerInstall('7.4.0')), 'ok');
    assert.equal(b.flag(), 'VSKN');
  }
  assert.deepEqual(fs.readdirSync(b.at('boot/vskernel')).sort(), ['boot.cmd', 'boot.scr', 'rk3288-tinker-s.dtb', 'zImage']);
  const script = b.read('boot/vskernel/boot.cmd');
  assert.match(script, /root=PARTUUID=12271db7-01 rootwait rootfstype=ext4 .*panic=10"/);
  assert.match(script, /load \$\{devtype\} \$\{devnum\} \$\{kernel_addr_r\} \$\{prefix\}vskernel\/zImage && .*bootz \$\{kernel_addr_r\} - \$\{fdt_addr_r\}; fi\n/);
  assert.equal(b.run(tinkerCleanup()), 'ok');
  assert.equal(b.flag(), '');
  assert.equal(fs.existsSync(b.at('boot/vskernel')), false);
  assert.deepEqual([b.card(), b.read('boot/boot.scr'), b.read('boot/zImage')], before);
});

test('Tinker Board: refuses boards and cards it does not know', () => {
  const used = '\0'.repeat(8120 * 512) + 'data' + '\0'.repeat(71 * 512);
  const cases: [Record<string, string>, RegExp][] = [
    [{ 'proc/device-tree/model': 'Rockchip RK3288 Asus Tinker Board\0' }, /not an Asus Tinker Board S/],
    [{ 'dev/mmcblk0': used }, /is in use/],
    [{ 'sys/class/block/mmcblk0/mmcblk0p1/start': '2048\n' }, /starts too early/],
    [{ 'boot/boot.scr': '\0'.repeat(72) + 'other' }, /not made from/],
    [{ 'boot/boot.cmd': 'bootz\n', 'boot/boot.scr': `${'\0'.repeat(72)}bootz\n` }, /not one that VSKernel knows/],
  ];
  for (const [files, error] of cases) {
    const b = fakeTinker(files);
    const before = [b.read('boot/boot.cmd'), b.read('boot/boot.scr'), b.read('dev/mmcblk0')];
    assert.match(b.run(tinkerSetUp()), error);
    assert.deepEqual([b.read('boot/boot.cmd'), b.read('boot/boot.scr'), b.read('dev/mmcblk0')], before);
  }
});

test('Tinker Board: deploy script and config checks', () => {
  const arm: BuildConfig = { ...cfg, arch: 'arm', crossCompile: 'arm-linux-gnueabihf-' };
  const deploy = tinkerDeploy({ type: 'tinker-s', name: 't', host: 'me@tinker' }, arm, '7.4.0-vskernel+');
  for (const s of [deploy, tinkerSetUp(), tinkerPreflight('7.4.0'), tinkerInstall('7.4.0'), tinkerCleanup()]) execFileSync('sh', ['-n', '-c', s]);
  assert.match(deploy, /arch\/arm\/boot\/zImage/);
  assert.deepEqual(tinkerMissingOptions('CONFIG_ARM=y\nCONFIG_ARCH_ROCKCHIP=y\nCONFIG_MMC_BLOCK=y\nCONFIG_MMC_DW_ROCKCHIP=m\nCONFIG_REGULATOR_RK808=y\n'), ['MMC_DW_ROCKCHIP', 'EXT4_FS']);
  const dir = scratch({ a: 'CONFIG_ARM64=y\n', b: 'CONFIG_ARM=y\n', c: 'CONFIG_X86_64=y\n' });
  assert.deepEqual(['a', 'b', 'c', 'd'].map(f => configArch(path.join(dir, f))), ['arm64', 'arm', 'other', undefined]);
});

const { KERNEL_TREE: tree, KERNEL_OBJ: objDir = tree } = process.env;
test('Kconfig helper agrees with .config', { skip: !tree && 'set KERNEL_TREE to run' }, async () => {
  const dotConfig = fs.readFileSync(path.join(objDir!, '.config'), 'utf8');
  const s = await KconfigSession.start({ tree: tree!, objDir: objDir!, jobs: 1, extraArgs: [] }, path.resolve('helper/kconfig.c'));
  try {
    const value = (name: string) => s.states[s.nodes.findIndex(n => n.name === name)]?.[1];
    for (const [, name, want] of dotConfig.matchAll(/^CONFIG_(\w+)=([ymn]|\d+)$/gm)) assert.equal(value(name), want, name);
    const fresh = structuredClone(s.states);
    const id = s.nodes.findIndex((n, i) => n.type === 'tristate' && !n.radio && s.states[i][2] && s.states[i][3] === 7 && s.states[i][1] === 'n');
    await s.set(id, 'm');
    assert.equal(s.states[id][1], 'm');
    assert.equal(s.changed, true);
    const log = s.nodes.findIndex(n => n.name === 'LOG_BUF_SHIFT');
    await assert.rejects(s.set(log, '9999'), /not allowed/);
    await s.load();
    assert.deepEqual(s.states, fresh);
  } finally {
    s.dispose();
  }
  assert.equal(fs.readFileSync(path.join(objDir!, '.config'), 'utf8'), dotConfig);
});

test('compile commands from a dry run', () => {
  const dir = scratch({ 'tree/mm/a.c': '', 'obj/x': '' });
  const obj = path.join(dir, 'obj');
  const line = (o: string, c: string) => `set -e;  echo '  CC      ${o}';   trap 'rm -f ${o}; kill -s HUP $$' HUP; gcc -DX='"a\\#b"' -c -o ${o} ${c}; ./tools/objtool/objtool ${o}; ./scripts/basic/fixdep .d ${o} 'gcc -DX='\\''"a"'\\'' -c -o ${o} ${c}; objtool' > .cmd`;
  const got = parseDryRun([
    line('mm/a.o', '../tree/mm/a.c'), line('lib/gen.o', 'lib/gen.c'), line('scripts/mod/empty.o', '../tree/scripts/mod/empty.c'), 'echo done',
  ].join('\n'), obj);
  assert.deepEqual(got.map(c => c.file), [path.join(dir, 'tree/mm/a.c'), path.join(obj, 'lib/gen.c')]);
  assert.equal(got[0].command, `gcc -DX='"a#b"' -c -o mm/a.o ../tree/mm/a.c`);
  assert.deepEqual(sourceFiles(got), [path.join(dir, 'tree/mm/a.c')]);
});

test('what a config change does to files and options', () => {
  const tree = scratch({ 'a.c': '', 'b.c': '', 'c.S': '', 'both.c': '' });
  const c = { ...cfg, tree, objDir: tree };
  const cc = (file: string, module = false) => ({ directory: planDir(tree), file: path.resolve(tree, file), command: `gcc${module ? ' -DMODULE' : ''} -DMODULES_X -c -o x.o ${file}` });
  const before = fileKinds([cc('a.c'), cc('b.c', true), cc('both.c', true), cc('both.c')], c);
  const after = fileKinds([cc('b.c'), cc('c.S', true), cc('both.c'), cc('missing.c')], c);
  assert.deepEqual(changes(before, after), [
    { name: 'a.c', from: 'y', to: undefined }, { name: 'b.c', from: 'm', to: 'y' }, { name: 'c.S', from: undefined, to: 'm' }]);
  assert.deepEqual(changes(configValues('CONFIG_A=y\n# CONFIG_B is not set\nCONFIG_S="x=1"\n'), configValues('CONFIG_A=m\nCONFIG_S="x=1"\n')),
    [{ name: 'A', from: 'y', to: 'm' }]);
});

test('files that a config leaves out', () => {
  const out = leftOut(['mm/a.c', 'mm/b.c', 'fs/x/a.c', 'fs/x/y/b.c', 'fs/z.c', 'tools/t.c', 'kernel/bounds.c',
    'arch/x86/k.c', 'arch/x86/boot/m.c', 'arch/arm/boot/m.c', 'arch/arm/k.lds.S'], ['mm/a.c', 'fs/z.c', 'arch/x86/k.c']);
  assert.deepEqual([...out].sort(), ['arch/arm', 'arch/arm/boot', 'arch/arm/boot/m.c', 'arch/arm/k.lds.S', 'fs/x', 'fs/x/a.c', 'fs/x/y', 'fs/x/y/b.c', 'mm/b.c']);
});

test('files that depend on an option', async () => {
  const tree = scratch({
    'drv/Makefile': 'obj-$(CONFIG_A) += one.o big.o sub/ # note\nbig-y := b1.o \\\n\tb2.o\nbig-$(CONFIG_B) += b3.o\nbig-objs += $(more)\nmore = b4.o\n'
      + 'ifdef CONFIG_A\nobj-y += in.o\nelse\nobj-y += out.o\nendif\nifeq ($(CONFIG_A),y)\nCFLAGS_x.o := -DX\nendif\nobj-$(CONFIG_AB) += ab.o\nobj-$(CONFIG_A) += opts/\n',
    'drv/sub/Kbuild': 'obj-y += s.o\nobj-$(CONFIG_B) += no.o\n', 'drv/opts/Makefile': 'obj-$(CONFIG_C) += c.o\n',
    'arch/x86/Makefile': 'drivers-$(CONFIG_A) += arch/x86/pci/\n', 'arch/x86/pci/Makefile': 'obj-y := p.o\n', 'arch/x86/pci/p.S': '',
    'mm/u.c': '/* CONFIG_A\n * CONFIG_A */\n#ifdef CONFIG_A\n#endif /* CONFIG_A */\n#if IS_ENABLED(CONFIG_A)\n', 'mm/v.c': '#ifdef CONFIG_AB\n', 'mm/w.h': '#ifdef CONFIG_A_MODULE\n',
    'arch/arm/k.c': '#ifdef CONFIG_A\n', 'tools/t.c': '#ifdef CONFIG_A\n',
    ...Object.fromEntries(['one', 'b1', 'b2', 'b3', 'b4', 'in', 'out', 'ab', 'x', 'sub/s', 'sub/no', 'opts/c'].map(f => [`drv/${f}.c`, ''])),
  });
  const got = await optionFiles('A', { tree, objDir: tree, arch: 'x86_64', jobs: 1, extraArgs: [] }, new Set(), new AbortController().signal);
  assert.deepEqual(got.files, ['arch/x86/pci/p.S', 'drv/b1.c', 'drv/b2.c', 'drv/b4.c', 'drv/in.c', 'drv/one.c', 'drv/sub/s.c']);
  assert.deepEqual(got.folders, ['drv/opts/Makefile']);
  assert.equal(got.partial, false);
  fs.appendFileSync(path.join(tree, 'drv/Makefile'), 'include $(X)/Makefile\n');
  assert.equal(controlledFiles('A', ['drv/Makefile'], tree).partial, true);
  assert.deepEqual(got.uses, [{ file: 'mm/u.c', line: 3, count: 2 }, { file: 'mm/w.h', line: 1, count: 1 }]);
  assert.deepEqual(controlledFiles('B', ['drv/Makefile', 'drv/sub/Kbuild'], tree).files, ['drv/b3.c', 'drv/sub/no.c']);
  assert.ok(controlledFiles('A', ['drv/Makefile'], tree, new Set(['B'])).files.includes('drv/b3.c'));
});

/** A stand-in for the kernel's Makefile that compiles x.c only if X is set, and counts its runs. */
const FAKE = 'olddefconfig: ;\nprepare:\n\t@echo run >> $(CURDIR)/../runs\nall:\n\t@: $(if $(findstring X=y,$(file <.vskernel/files/.config)),; gcc -c -o x.o $(CURDIR)/x.c); gcc -c -o y.o $(CURDIR)/y.c\n';
test('file lists are remembered until a Makefile changes, and can be stopped', async () => {
  const dir = scratch({ 'tree/Makefile': FAKE, 'tree/x.c': '', 'tree/y.c': '# include "inc/i.c"\n', 'tree/inc/i.c': '#include <inc/j.c>\n', 'tree/inc/j.c': '', 'obj/.config': '' });
  const c: BuildConfig = { tree: path.join(dir, 'tree'), objDir: path.join(dir, 'obj'), jobs: 1, extraArgs: [] };
  // The fake Makefile reads the plan's config relative to the tree.
  fs.symlinkSync(path.join(c.objDir, '.vskernel'), path.join(c.tree, '.vskernel'));
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(path.join(c.tree, 'Makefile'), old, old);
  const runs = () => fs.readFileSync(path.join(dir, 'runs'), 'utf8').split('\n').length - 1;
  const lists = new FileLists(c), on = new AbortController().signal;
  const [a, b] = await Promise.all([lists.get('CONFIG_X=y\n', on), lists.get('', on)]);
  assert.deepEqual([[...a.kinds.keys()], [...b.kinds.keys()]], [['x.c', 'y.c'], ['y.c']]);
  await lists.get('CONFIG_X=y\n', on);
  assert.equal(runs(), 2);
  assert.deepEqual([...b.used].sort(), ['inc/i.c', 'inc/j.c', 'y.c']);
  fs.writeFileSync(path.join(c.tree, 'Makefile'), FAKE);
  await lists.get('CONFIG_X=y\n', on);
  assert.equal(runs(), 3);
  const stop = new AbortController();
  const stopped = lists.get('CONFIG_NEW=y\n', stop.signal);
  stop.abort();
  await assert.rejects(stopped, /Stopped/);
  assert.equal((await lists.get('', on)).kinds.size, 1);
});

test('compile commands for editors mean the same to a compiler', () => {
  const tree = scratch({ 'a.c': '__typeof_unqual__(int) x;\n' });
  const c = { ...cfg, tree, objDir: tree };
  const [got] = JSON.parse(compileCommandsText([{ directory: tree, file: path.join(tree, 'a.c'), command: 'gcc -E -P -c -o a.i a.c' }], c));
  const output = (define: string) => {
    execFileSync('sh', ['-c', got.command.replace('gcc', `gcc ${define}`)], { cwd: got.directory });
    return fs.readFileSync(path.join(tree, 'a.i'), 'utf8').trim();
  };
  assert.equal(output(''), '__typeof_unqual__(int) x;');
  assert.equal(output('-D__INTELLISENSE__'), '__typeof__(int) x;');
});

test('code navigation follows the saved config', async () => {
  const dir = scratch({ 'tree/Makefile': FAKE, 'tree/x.c': '', 'tree/y.c': '', 'obj/.config': '' });
  const c: BuildConfig = { tree: path.join(dir, 'tree'), objDir: path.join(dir, 'obj'), jobs: 1, extraArgs: [] };
  fs.symlinkSync(path.join(c.objDir, '.vskernel'), path.join(c.tree, '.vskernel'));
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(path.join(c.tree, 'Makefile'), old, old);
  const json = path.join(c.tree, 'compile_commands.json');
  const files = () => JSON.parse(fs.readFileSync(json, 'utf8')).map((x: { file: string }) => path.basename(x.file));
  const runs = () => fs.readFileSync(path.join(dir, 'runs'), 'utf8').split('\n').length - 1;
  const lists = new FileLists(c), on = new AbortController().signal, X = 'CONFIG_X=y\n';
  fs.writeFileSync(json, '[]');
  assert.equal(navigates(c), false); // Another tool's.
  assert.equal(await updateNavigation(c, '', lists, on), true);
  assert.equal(navigates(c), true);
  assert.deepEqual([files(), runs()], [['y.c'], 1]);
  assert.equal(await updateNavigation(c, '', lists, on), false);
  assert.equal(runs(), 1);
  // Looking at unsaved edits must not leave their headers behind.
  await lists.get(X, on);
  assert.equal(await updateNavigation(c, '', lists, on), false);
  assert.deepEqual([files(), runs(), fs.readFileSync(path.join(planDir(c.objDir), '.config'), 'utf8')], [['y.c'], 3, '']);
  assert.equal(await updateNavigation(c, X, lists, on), true);
  assert.deepEqual(files(), ['x.c', 'y.c']);
  // A list from an earlier session has no commands, but they are needed to go back.
  const later = new FileLists(c), { kinds, used } = await lists.get('', on);
  later.restore('', Date.now(), { kinds, used });
  assert.equal(await updateNavigation(c, '', later, on), true);
  assert.deepEqual(files(), ['y.c']);
});

test('view of a source tree that is also built in', () => {
  const dir = scratch({
    '.config': 'X', 'Makefile': '', 'mm/a.c': '', 'include/linux/a.h': '', 'include/config/auto.conf': '', 'include/generated/b.h': '',
    'arch/x86/include/generated/c.h': '', 'arch/x86/include/asm/d.h': '', 'arch/x86/Makefile': '', 'arch/arm/Makefile': '',
  });
  const c = { ...cfg, tree: dir, objDir: dir };
  setUpPlan(c);
  setUpPlan(c); // Refreshing must leave the tree itself alone.
  const view = (f: string) => fs.existsSync(path.join(planSource(c), f));
  for (const f of ['Makefile', 'mm/a.c', 'include/linux/a.h', 'arch/x86/include/asm/d.h', 'arch/x86/Makefile', 'arch/arm/Makefile']) assert.ok(view(f), f);
  for (const f of ['.config', 'include/config', 'include/generated', 'arch/x86/include/generated']) assert.ok(!view(f), f);
  for (const f of ['.config', 'mm/a.c', 'include/generated/b.h', 'arch/x86/include/generated/c.h']) assert.ok(fs.existsSync(path.join(dir, f)), f);
  assert.equal(planSource(cfg), cfg.tree);
});
