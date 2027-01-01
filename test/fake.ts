import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { after } from 'node:test';

const made: string[] = [];
after(() => made.forEach(d => fs.rmSync(d, { recursive: true, force: true })));

export function scratch(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vskernel-'));
  made.push(dir);
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text);
  }
  return dir;
}

/** Runs a board's scripts against a directory that stands in for the board, a Pi by default. */
export function fakeBoard(files: Record<string, string>) {
  const root = scratch({
    'proc/device-tree/model': 'Raspberry Pi 4 Model B Rev 1.4\0', 'proc/locks': '', 'lib/modules/x': '', 'var/lib/dpkg/lock-frontend': '',
    'bin/sudo': '#!/bin/sh\n[ "$1" != -n ] || shift\nexec "$@"\n', 'bin/depmod': '#!/bin/sh\n', 'bin/rsync': '#!/bin/sh\n', 'bin/sync': '#!/bin/sh\n',
    'bin/findmnt': '#!/bin/sh\necho /dev/mmcblk0p2\n', 'bin/lsblk': '#!/bin/sh\necho c1b80844-02\n', ...files,
  });
  for (const f of fs.readdirSync(path.join(root, 'bin'))) fs.chmodSync(path.join(root, 'bin', f), 0o755);
  const at = (f: string) => path.join(root, f);
  return {
    at,
    read: (f: string) => fs.readFileSync(at(f), 'utf8'),
    upload: () => {
      fs.mkdirSync(at('tmp/vskernel-boot'), { recursive: true });
      fs.writeFileSync(at('tmp/vskernel-boot/kernel8.img'), 'test kernel');
      fs.writeFileSync(at('tmp/vskernel-boot/bcm2711-rpi-4-b.dtb'), 'dtb');
    },
    run: (script: string): string => {
      const local = script.replace(/(?<![\w/$}.])\/(boot|proc|lib|var|tmp|sys|dev\/\$disk)(?=\/|;|\s|$)/g, `${root}/$1`);
      const r = spawnSync('sh', ['-c', local], { encoding: 'utf8', env: { ...process.env, PATH: `${at('bin')}:${process.env.PATH}` } });
      return r.status === 0 ? 'ok' : r.stderr.replaceAll(root, '');
    },
  };
}

export const armbianScript = 'setenv load_addr "0x39000000"\nsetenv overlay_error "false"\n\necho "Boot script loaded from ${devtype} ${devnum}"\n\nbootz\n';

/** A Tinker Board S whose SD card is a file with room for the flag. */
export function fakeTinker(files: Record<string, string> = {}) {
  const board = fakeBoard({
    'proc/device-tree/model': 'Rockchip RK3288 Asus Tinker Board S\0', 'dev/mmcblk0': '\0'.repeat(8192 * 512), 'sys/class/block/mmcblk0/mmcblk0p1/start': '8192\n',
    'boot/armbianEnv.txt': '', 'boot/boot.cmd': armbianScript, 'boot/boot.scr': '\0'.repeat(72) + armbianScript, 'boot/zImage': 'armbian',
    'bin/mkimage': '#!/bin/sh\n{ head -c 72 /dev/zero; cat "$8"; } > "$9"\n',
    'bin/findmnt': '#!/bin/sh\ncase "$*" in *FSTYPE*) echo ext4 ;; *) echo /dev/mmcblk0p1 ;; esac\n',
    'bin/lsblk': '#!/bin/sh\ncase "$*" in *PKNAME*) echo mmcblk0 ;; *) echo 12271db7-01 ;; esac\n', ...files,
  });
  return {
    ...board,
    flag: () => board.read('dev/mmcblk0').slice(8120 * 512, 8121 * 512).replaceAll('\0', ''),
    /** Everything on the card except the flag's sector. */
    card: () => { const c = board.read('dev/mmcblk0'); return c.slice(0, 8120 * 512) + c.slice(8121 * 512); },
    upload: () => {
      fs.mkdirSync(board.at('tmp/vskernel-boot'), { recursive: true });
      fs.writeFileSync(board.at('tmp/vskernel-boot/zImage'), 'test kernel');
      fs.writeFileSync(board.at('tmp/vskernel-boot/rk3288-tinker-s.dtb'), 'dtb');
    },
  };
}
