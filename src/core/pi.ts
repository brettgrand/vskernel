import * as fs from 'node:fs';
import * as path from 'node:path';
import { CHECK_TOOLS, CHECK_UPDATES, checkSpace, claimModules, FAIL, FIND_ROOT, trialBoot, UPLOAD } from './board';
import { BuildConfig } from './make';
import { Rpi4Target, sq } from './target';

const DTB = 'bcm2711-rpi-4-b.dtb';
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

/** Marks the spare startup slot as filled by VSKernel rather than by Ubuntu. */
const SLOT_MARK = 'vskernel.txt';

/**
 * Sets $boot, and $slots on systems with two startup slots (Ubuntu 26.04).
 * There the firmware ignores tryboot.txt, and a trial boot uses new/ instead.
 */
const FIND_BOOT = `if [ -f /boot/firmware/config.txt ]; then boot=/boot/firmware; else boot=/boot; fi
slots=
if grep -qs '^tryboot_a_b=1' $boot/autoboot.txt; then
  [ -f $boot/current/state ] && grep -q '^os_prefix=new/' $boot/config.txt || fail "the startup files in $boot are laid out in a way VSKernel does not know"
  slots=1
fi`;

/** Fails unless the spare slot is free. Ubuntu's own updates put a state file in it. */
const CHECK_SLOT = `${CHECK_UPDATES}
check_slot() {
  [ "$(cat $boot/current/state)" = good ] || fail "Ubuntu has not finished switching kernels; reboot the Pi and try again"
  case "$(cat $boot/new/state 2>/dev/null)" in
    '') [ ! -e $boot/new ] || [ -e $boot/new/${SLOT_MARK} ] || fail "$boot/new is already used by something else" ;;
    bad) fail "an Ubuntu kernel update did not start and is still in $boot/new; to try it again, run: sudo piboot-try --reset-new --reboot" ;;
    *) fail "Ubuntu has a kernel update waiting for a restart; reboot the Pi and try again" ;;
  esac
  check_updates
}`;

/** Checks everything that could go wrong before anything is changed. */
export function piPreflight(release: string): string {
  return `set -e
${FAIL}
model=$(tr -d '\\000' < /proc/device-tree/model)
case "$model" in "Raspberry Pi 4 Model B"*) ;; *) fail "this is a $model, not a Raspberry Pi 4 Model B" ;; esac
${CHECK_TOOLS}
${FIND_BOOT}
${CHECK_SLOT}
[ -f $boot/config.txt ] || fail "no config.txt in $boot"
if [ "$slots" ]; then
  check_slot
elif [ -e $boot/tryboot.txt ] && ! grep -q '^${MARK}' $boot/tryboot.txt; then
  fail "$boot/tryboot.txt is already used by something else, such as the system updater"
fi
${claimModules(release)}`;
}

/**
 * Puts the kernel in its own directory on the boot partition, for one trial boot.
 * With two startup slots that is new/, without the state file that would make
 * Ubuntu keep it. Otherwise it is vskernel/, selected by a tryboot.txt.
 * config.txt and the normal kernel are not touched.
 */
export function piInstall(release: string): string {
  return `set -e
${FAIL}
${FIND_BOOT}
${CHECK_SLOT}
if [ "$slots" ]; then
  check_slot
  dest=$boot/new
  prefix=current/
else
  dest=$boot/vskernel
  prefix=$(sed -n 's/^os_prefix=//p' $boot/config.txt | tail -n 1)
fi
[ -f "$boot/\${prefix}cmdline.txt" ] || fail "no cmdline.txt in $boot"
cmdline=$(head -n 1 "$boot/\${prefix}cmdline.txt")
case " $cmdline " in *' root=LABEL='*|*' root=UUID='*)
  ${FIND_ROOT}
  cmdline=$(echo " $cmdline" | sed "s/ root=[^ ]*/ root=$cmdline_root/; s/^ //") ;;
esac
[ "$slots" ] || sudo rm -f $boot/tryboot.txt
sudo rm -rf $dest
${checkSpace('$boot')}
sudo mkdir $dest
[ -z "$slots" ] || echo '${MARK}. Used for one boot, then deleted.' | sudo tee $dest/${SLOT_MARK} >/dev/null
sudo cp -r ${UPLOAD}/. $dest/
# panic= makes a crash reboot into the normal kernel.
echo "$cmdline panic=10" | sudo tee $dest/cmdline.txt >/dev/null
sudo depmod ${sq(release)}
if [ "$slots" ]; then
  # The name that Ubuntu's config.txt gives for both slots.
  sudo mv $dest/kernel8.img $dest/vmlinuz
else
  drop='os_prefix|overlay_prefix|kernel|cmdline|initramfs|ramfsfile|ramfsaddr|auto_initramfs|arm_64bit|device_tree|upstream_kernel'
  # Overlays only fit the kernel they were built with.
  [ -f $dest/overlays/README ] || drop="$drop|dtoverlay|dtparam|camera_auto_detect|display_auto_detect"
  {
    echo '${MARK}. Used for one boot after: sudo reboot "0 tryboot"'
    sed -E "/^[[:space:]]*($drop)([=[:space:]]|$)/d" $boot/config.txt
    printf '\\n[all]\\nos_prefix=vskernel/\\nkernel=kernel8.img\\narm_64bit=1\\nauto_initramfs=0\\n'
  } | sudo tee $boot/tryboot.txt.new >/dev/null
  sudo mv $boot/tryboot.txt.new $boot/tryboot.txt
fi
rm -rf ${UPLOAD}
sync`;
}

/** Empties the spare slot after the trial boot, unless Ubuntu has used it since. */
export function piCleanup(): string {
  return `set -e
${FAIL}
${FIND_BOOT}
if [ "$slots" ] && [ -e $boot/new/${SLOT_MARK} ] && [ ! -e $boot/new/state ]; then
  sudo rm -rf $boot/new
  sync
fi`;
}

/** Host shell script that installs a kernel on a Pi 4 and boots it once. */
export function piDeploy(t: Rpi4Target, c: BuildConfig, release: string, attempts?: number): string {
  const boot = path.join(c.objDir, 'arch/arm64/boot');
  const readme = `${c.tree}/arch/arm64/boot/dts/overlays/README`;
  return trialBoot({
    board: 'Pi',
    host: t.host,
    preflight: piPreflight(release),
    collect: dir => `cp ${sq(`${boot}/Image`)} ${sq(`${dir}/kernel8.img`)}
cp ${sq(`${boot}/dts/broadcom/${DTB}`)} ${sq(`${dir}/`)}
if [ -f ${sq(`${boot}/dts/overlays/README`)} ] || [ -f ${sq(readme)} ]; then
  mkdir ${sq(`${dir}/overlays`)}
  cp ${sq(`${boot}/dts/overlays/`)}*.dtb* ${sq(readme)} ${sq(`${dir}/overlays/`)}
fi`,
    install: piInstall(release),
    reboot: "sudo reboot '0 tryboot'",
    cleanup: piCleanup(),
  }, c, release, attempts);
}
