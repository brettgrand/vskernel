import * as fs from 'node:fs';
import * as path from 'node:path';
import { BuildConfig, makeArgs } from './make';
import { Rpi4Target, sq } from './target';

const DTB = 'bcm2711-rpi-4-b.dtb';
const UPLOAD = '/tmp/vskernel-boot';
/** First line of the tryboot.txt files written here, so that others are left alone. */
const MARK = '# Written by VSKernel';

export const PI_CROSS_COMPILE = 'aarch64-linux-gnu-';

/** Raspberry Pi's own kernel tree has a config for the board; mainline does not. */
export function piDefconfig(tree: string): string {
  return fs.existsSync(path.join(tree, 'arch/arm64/configs/bcm2711_defconfig')) ? 'bcm2711_defconfig' : 'defconfig';
}

/** scripts/config arguments for a kernel that boots from SD without an initramfs. */
export function piConfigArgs(tree: string, dotConfig: string): string[] {
  // A distinct name keeps the modules apart from those of the Pi's own kernel.
  const suffix = piDefconfig(tree) === 'defconfig' ? '-vskernel' : '-v8-vskernel';
  return ['--file', dotConfig, '-e', 'MMC_SDHCI_IPROC', '-e', 'EXT4_FS', '--set-str', 'LOCALVERSION', suffix];
}

/** Options that must be built in, because there is no initramfs to load modules from. */
export function piMissingOptions(dotConfig: string): string[] {
  return ['ARM64', 'MMC_SDHCI_IPROC', 'MMC_BLOCK', 'EXT4_FS'].filter(o => !new RegExp(`^CONFIG_${o}=y$`, 'm').test(dotConfig));
}

const FAIL = `fail() { echo "error: $*" >&2; exit 1; }`;
const FIND_BOOT = 'if [ -f /boot/firmware/config.txt ]; then boot=/boot/firmware; else boot=/boot; fi';

/** Checks everything that could go wrong before anything is changed. */
export function piPreflight(release: string): string {
  const modules = `/lib/modules/${release}`;
  return `set -e
${FAIL}
${FIND_BOOT}
model=$(tr -d '\\000' < /proc/device-tree/model)
case "$model" in "Raspberry Pi 4 Model B"*) ;; *) fail "this is a $model, not a Raspberry Pi 4 Model B" ;; esac
sudo -n true 2>/dev/null || fail "sudo asks for a password on the Pi"
command -v rsync >/dev/null || fail "rsync is not installed on the Pi"
[ -f $boot/config.txt ] || fail "no config.txt in $boot"
if [ -e $boot/tryboot.txt ] && ! grep -q '^${MARK}' $boot/tryboot.txt; then
  fail "$boot/tryboot.txt is already used by something else, such as the system updater"
fi
if [ -d ${modules} ] && [ ! -e ${modules}/.vskernel ]; then
  fail "${modules} belongs to an installed kernel; set a different LOCALVERSION and rebuild"
fi
sudo mkdir -p ${modules}
sudo touch ${modules}/.vskernel`;
}

/**
 * Puts the kernel in its own directory on the boot partition and writes
 * tryboot.txt to select it. config.txt and the normal kernel are not touched.
 */
export function piInstall(release: string): string {
  return `set -e
${FAIL}
${FIND_BOOT}
sudo rm -f $boot/tryboot.txt
sudo rm -rf $boot/vskernel
sudo mkdir $boot/vskernel
sudo cp -r ${UPLOAD}/. $boot/vskernel/
prefix=$(sed -n 's/^os_prefix=//p' $boot/config.txt | tail -n 1)
[ -f "$boot/\${prefix}cmdline.txt" ] || fail "no cmdline.txt in $boot"
# panic= makes a crash reboot into the normal kernel.
echo "$(head -n 1 "$boot/\${prefix}cmdline.txt") panic=10" | sudo tee $boot/vskernel/cmdline.txt >/dev/null
drop='os_prefix|overlay_prefix|kernel|cmdline|initramfs|ramfsfile|ramfsaddr|auto_initramfs|arm_64bit|device_tree|upstream_kernel'
# Overlays only fit the kernel they were built with.
[ -f $boot/vskernel/overlays/README ] || drop="$drop|dtoverlay|dtparam|camera_auto_detect|display_auto_detect"
{
  echo '${MARK}. Used for one boot after: sudo reboot "0 tryboot"'
  sed -E "/^[[:space:]]*($drop)([=[:space:]]|$)/d" $boot/config.txt
  printf '\\n[all]\\nos_prefix=vskernel/\\nkernel=kernel8.img\\narm_64bit=1\\nauto_initramfs=0\\n'
} | sudo tee $boot/tryboot.txt.new >/dev/null
sudo depmod ${sq(release)}
sudo mv $boot/tryboot.txt.new $boot/tryboot.txt
rm -rf ${UPLOAD}
sync`;
}

/** Host shell script that installs a kernel on a Pi 4 and boots it once. */
export function piDeploy(t: Rpi4Target, c: BuildConfig, release: string, attempts = 60): string {
  if (!/^[\w.+~-]+$/.test(release)) throw new Error(`Unexpected kernel release "${release}".`);
  const staging = path.join(c.objDir, '.vskernel-staging');
  const boot = path.join(c.objDir, 'arch/arm64/boot');
  const host = sq(t.host);
  const ssh = 'ssh -o BatchMode=yes -o ConnectTimeout=5';
  const make = ['make', ...makeArgs(c, [`INSTALL_MOD_PATH=${staging}`, 'INSTALL_MOD_STRIP=1', 'modules_install']).map(sq)].join(' ');
  return `set -e
echo "Checking the Pi"
${ssh} ${host} ${sq(piPreflight(release))}
before=$(${ssh} ${host} cat /proc/sys/kernel/random/boot_id)
echo "Collecting files"
rm -rf ${sq(staging)}
${make} >/dev/null
mkdir -p ${sq(`${staging}/boot`)}
cp ${sq(`${boot}/Image`)} ${sq(`${staging}/boot/kernel8.img`)}
cp ${sq(`${boot}/dts/broadcom/${DTB}`)} ${sq(`${staging}/boot/`)}
if [ -f ${sq(`${boot}/dts/overlays/README`)} ] || [ -f ${sq(`${c.tree}/arch/arm64/boot/dts/overlays/README`)} ]; then
  mkdir ${sq(`${staging}/boot/overlays`)}
  cp ${sq(`${boot}/dts/overlays/`)}*.dtb* ${sq(`${c.tree}/arch/arm64/boot/dts/overlays/README`)} ${sq(`${staging}/boot/overlays/`)}
fi
echo "Copying to the Pi"
rsync -rlt --exclude=/build --exclude=/source --rsync-path='sudo -n rsync' ${sq(`${staging}/lib/modules/${release}/`)} ${sq(`${t.host}:/lib/modules/${release}/`)}
rsync -rt --delete ${sq(`${staging}/boot/`)} ${sq(`${t.host}:${UPLOAD}/`)}
echo "Installing"
${ssh} ${host} ${sq(piInstall(release))}
echo "Rebooting into ${release}"
${ssh} ${host} "sudo reboot '0 tryboot'" || true
for i in $(seq ${attempts}); do
  sleep 3
  now=$(${ssh} ${host} 'cat /proc/sys/kernel/random/boot_id; uname -r' 2>/dev/null) || continue
  [ "$(echo "$now" | head -n 1)" != "$before" ] || continue
  running=$(echo "$now" | tail -n 1)
  if [ "$running" = ${sq(release)} ]; then
    echo "The Pi is running $running. Its next reboot returns to the normal kernel."
    exit 0
  fi
  echo "The Pi came back with its normal kernel, $running. The new kernel crashed, or the firmware could not load it."
  exit 1
done
echo "The Pi has not come back. Unplug its power and plug it in again to return to the normal kernel."
exit 1`;
}
