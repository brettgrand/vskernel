import * as path from 'node:path';
import { BuildConfig, makeArgs } from './make';
import { sq } from './target';

/** Where a kernel waits on a board before it is installed. */
export const UPLOAD = '/tmp/vskernel-boot';

export const FAIL = `fail() { echo "error: $*" >&2; exit 1; }`;

/** Fails while apt or dpkg runs, because updates can replace the startup files. */
export const CHECK_UPDATES = `check_updates() {
  lock=$(stat -c %i /var/lib/dpkg/lock-frontend 2>/dev/null) || return 0
  ! grep -q ":$lock " /proc/locks || fail "the board is installing updates; try again when it has finished"
}`;

/** Sets $cmdline_root. Only an initramfs can look up a label or file system ID, and there is none here. */
export const FIND_ROOT = `cmdline_root=PARTUUID=$(lsblk -no PARTUUID "$(findmnt -n -o SOURCE /)")
[ "$cmdline_root" != PARTUUID= ] || fail "cannot find the partition ID of the board's root file system"`;

/** Fails if the kernel waiting in UPLOAD does not fit in `dir`. */
export function checkSpace(dir: string): string {
  return `need=$(du -sk ${UPLOAD} | cut -f 1)
free=$(df -Pk ${dir} | awk 'NR == 2 { print $4 }')
[ "$free" -gt $((need + 8192)) ] || fail "${dir} has $((free / 1024)) MB free, and this kernel needs $((need / 1024 + 8)) MB"`;
}

/** Checks the tools and access that every board needs. */
export const CHECK_TOOLS = `sudo -n true 2>/dev/null || fail "sudo asks for a password on the board"
command -v rsync >/dev/null || fail "rsync is not installed on the board"`;

/** Reserves the module directory, unless it belongs to an installed kernel. */
export function claimModules(release: string): string {
  const modules = `/lib/modules/${release}`;
  return `if [ -d ${modules} ] && [ ! -e ${modules}/.vskernel ]; then
  fail "${modules} belongs to an installed kernel; set a different LOCALVERSION and rebuild"
fi
sudo mkdir -p ${modules}
sudo touch ${modules}/.vskernel`;
}

export interface TrialBoot {
  /** How to refer to the board in messages, e.g. "Pi". */
  board: string;
  host: string;
  /** Run on the board before anything is changed. */
  preflight: string;
  /** Run on this computer, to put the startup files in `dir`. */
  collect: (dir: string) => string;
  /** Run on the board once the files are in UPLOAD. */
  install: string;
  reboot: string;
  /** Run on the board after it has rebooted, whichever kernel it runs. */
  cleanup: string;
}

/** Host shell script that installs a kernel on a board and boots it once. */
export function trialBoot(b: TrialBoot, c: BuildConfig, release: string, attempts = 60): string {
  if (!/^[\w.+~-]+$/.test(release)) throw new Error(`Unexpected kernel release "${release}".`);
  const staging = path.join(c.objDir, '.vskernel-staging');
  const host = sq(b.host);
  const ssh = 'ssh -o BatchMode=yes -o ConnectTimeout=5';
  const make = ['make', ...makeArgs(c, [`INSTALL_MOD_PATH=${staging}`, 'INSTALL_MOD_STRIP=1', 'modules_install']).map(sq)].join(' ');
  return `set -e
echo "Checking the ${b.board}"
${ssh} ${host} ${sq(b.preflight)}
before=$(${ssh} ${host} cat /proc/sys/kernel/random/boot_id)
echo "Collecting files"
rm -rf ${sq(staging)}
${make} >/dev/null
mkdir -p ${sq(`${staging}/boot`)}
${b.collect(`${staging}/boot`)}
echo "Copying to the ${b.board}"
rsync -rlt --exclude=/build --exclude=/source --rsync-path='sudo -n rsync' ${sq(`${staging}/lib/modules/${release}/`)} ${sq(`${b.host}:/lib/modules/${release}/`)}
rsync -rt --delete ${sq(`${staging}/boot/`)} ${sq(`${b.host}:${UPLOAD}/`)}
echo "Installing"
${ssh} ${host} ${sq(b.install)}
echo "Rebooting into ${release}"
${ssh} ${host} ${sq(b.reboot)} || true
for i in $(seq ${attempts}); do
  sleep 3
  now=$(${ssh} ${host} 'cat /proc/sys/kernel/random/boot_id; uname -r' 2>/dev/null) || continue
  [ "$(echo "$now" | head -n 1)" != "$before" ] || continue
  running=$(echo "$now" | tail -n 1)
  # The kernel is in memory by now, so its startup files are no longer needed.
  ${ssh} ${host} ${sq(b.cleanup)} || echo "Could not remove the startup files. The next deploy will replace them."
  if [ "$running" = ${sq(release)} ]; then
    echo "The ${b.board} is running $running. Its next reboot returns to the normal kernel."
    exit 0
  fi
  echo "The ${b.board} came back with its normal kernel, $running. The new kernel crashed, or could not be loaded."
  exit 1
done
echo "The ${b.board} has not come back. Unplug its power and plug it in again to return to the normal kernel."
exit 1`;
}
