import * as fs from 'node:fs';
import * as path from 'node:path';
import { CHECK_TOOLS, CHECK_UPDATES, checkSpace, claimModules, FAIL, FIND_ROOT, trialBoot, UPLOAD } from './board';
import { BuildConfig } from './make';
import { sq, TinkerTarget } from './target';

const DTB = 'rk3288-tinker-s.dtb';
const DIR = '/boot/vskernel';

/**
 * The flag that asks for one trial boot. U-Boot can clear a sector of the SD card,
 * but not a file on ext4. This sector is in the gap before the first partition,
 * after U-Boot itself and just before the place where it can save its settings.
 */
const SECTOR = 8120;
const FLAG = 'VSKN';
const HEX = { sector: `0x${SECTOR.toString(16)}`, flag: `0x${Buffer.from(FLAG).readUInt32LE().toString(16)}` };

export const TINKER_CROSS_COMPILE = 'arm-linux-gnueabihf-';
export const TINKER_DEFCONFIG = 'multi_v7_defconfig';

/** scripts/config arguments for a kernel that boots from SD without an initramfs. */
export function tinkerConfigArgs(dotConfig: string): string[] {
  return ['--file', dotConfig, '-e', 'MMC_DW_ROCKCHIP', '-e', 'EXT4_FS', '--set-str', 'LOCALVERSION', '-vskernel'];
}

/** Options that must be built in, because there is no initramfs to load modules from. */
export function tinkerMissingOptions(dotConfig: string): string[] {
  return ['ARM', 'ARCH_ROCKCHIP', 'MMC_DW_ROCKCHIP', 'MMC_BLOCK', 'REGULATOR_RK808', 'EXT4_FS']
    .filter(o => !new RegExp(`^CONFIG_${o}=y$`, 'm').test(dotConfig));
}

/**
 * Added once to Armbian's boot script. It clears the flag before it does anything
 * else, so whatever happens next, the following boot is a normal one. If the
 * trial cannot start, the rest of Armbian's script runs as usual.
 */
export const BOOT_HOOK = `# BEGIN VSKernel: boots ${DIR} once if a flag is set in the gap before the first partition
if test "\${devtype}" = "mmc"; then
	mmc dev \${devnum}
	if mmc read \${load_addr} ${HEX.sector} 1; then
		if itest.l *\${load_addr} == ${HEX.flag}; then
			mw.l \${load_addr} 0 0x80
			if mmc write \${load_addr} ${HEX.sector} 1; then
				if load \${devtype} \${devnum} \${load_addr} \${prefix}vskernel/boot.scr; then source \${load_addr}; fi
			fi
		fi
	fi
fi
# END VSKernel`;

const CHECK_BOARD = `model=$(tr -d '\\000' < /proc/device-tree/model)
case "$model" in *"Asus Tinker Board S") ;; *) fail "this is a $model, not an Asus Tinker Board S" ;; esac
${CHECK_TOOLS}
command -v mkimage >/dev/null || fail "mkimage is not installed on the board; run: sudo apt install u-boot-tools"
[ -f /boot/boot.cmd ] && [ -f /boot/boot.scr ] && [ -f /boot/armbianEnv.txt ] || fail "no Armbian boot script in /boot"
# A compiled script is the text after a header of 72 bytes.
tail -c +73 /boot/boot.scr | cmp -s - /boot/boot.cmd || fail "/boot/boot.scr was not made from /boot/boot.cmd"`;

/** Sets $disk, and makes sure that the flag's sector belongs to nobody else. */
const FIND_FLAG = `part=$(findmnt -n -o SOURCE --target /boot)
disk=$(lsblk -no PKNAME "$part")
case "$disk" in mmcblk[0-9]) ;; *) fail "/boot is not on an SD card or eMMC" ;; esac
for start in /sys/class/block/$disk/"$disk"p*/start; do
  [ "$(cat "$start")" -gt ${SECTOR} ] || fail "the first partition of $disk starts too early to leave room for a flag"
done
disk=/dev/$disk
read_flag() { sudo dd if=$disk bs=512 skip=${SECTOR} count=1 2>/dev/null | tr -d '\\000'; }
write_flag() { { printf "$1"; head -c 512 /dev/zero; } | head -c 512 | sudo dd of=$disk bs=512 seek=${SECTOR} conv=notrunc,fsync 2>/dev/null; }
case "$(read_flag)" in ''|${FLAG}) ;; *) fail "sector ${SECTOR} of $disk is in use" ;; esac`;

/** Adds the hook to Armbian's boot script, keeping the originals. Safe to repeat. */
export function tinkerSetUp(): string {
  return `set -e
${FAIL}
${CHECK_UPDATES}
${CHECK_BOARD}
check_updates
${FIND_FLAG}
if ! grep -q '^# BEGIN VSKernel' /boot/boot.cmd; then
  sudo cp -p /boot/boot.cmd /boot/boot.cmd.before-vskernel
  sudo cp -p /boot/boot.scr /boot/boot.scr.before-vskernel
fi
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cat > "$tmp/hook" <<'HOOK'
${BOOT_HOOK}
HOOK
sed '/^# BEGIN VSKernel/,/^# END VSKernel/d' /boot/boot.cmd > "$tmp/old"
# The hook needs load_addr, which the lines above this one set.
[ "$(grep -c '^echo "Boot script loaded from' "$tmp/old")" = 1 ] && grep -q '^setenv load_addr ' "$tmp/old" ||
  fail "this version of Armbian's boot script is not one that VSKernel knows"
sed "/^echo \\"Boot script loaded from/r $tmp/hook" "$tmp/old" > "$tmp/boot.cmd"
mkimage -C none -A arm -T script -d "$tmp/boot.cmd" "$tmp/boot.scr" >/dev/null
tail -c +73 "$tmp/boot.scr" | cmp -s - "$tmp/boot.cmd" || fail "mkimage made an unexpected file"
write_flag ''
for f in boot.cmd boot.scr; do sudo install -m 644 "$tmp/$f" /boot/$f.new; done
sync
sudo mv /boot/boot.cmd.new /boot/boot.cmd
sudo mv /boot/boot.scr.new /boot/boot.scr
sync
echo "The board can now try kernels. Its original boot script is in /boot/boot.cmd.before-vskernel and /boot/boot.scr.before-vskernel."`;
}

/** Checks everything that could go wrong before anything is changed. */
export function tinkerPreflight(release: string): string {
  return `set -e
${FAIL}
${CHECK_UPDATES}
${CHECK_BOARD}
check_updates
hook=$(sed -n '/^# BEGIN VSKernel/,/^# END VSKernel/p' /boot/boot.cmd)
[ "$hook" = ${sq(BOOT_HOOK)} ] || fail "the board is not set up to try kernels; run Kernel: Set Up Board for Trial Boots"
${FIND_FLAG}
${claimModules(release)}`;
}

/** Puts the kernel in its own directory and sets the flag. The normal kernel is not touched. */
export function tinkerInstall(release: string): string {
  return `set -e
${FAIL}
${CHECK_UPDATES}
check_updates
${FIND_FLAG}
${FIND_ROOT}
fstype=$(findmnt -n -o FSTYPE /)
write_flag ''
sudo rm -rf ${DIR}
${checkSpace('/boot')}
sudo mkdir ${DIR}
sudo cp -r ${UPLOAD}/. ${DIR}/
# panic= makes a crash reboot into the normal kernel.
sudo tee ${DIR}/boot.cmd >/dev/null <<BOOT
echo "VSKernel: trying ${release} once"
setenv bootargs "root=$cmdline_root rootwait rootfstype=$fstype console=tty1 console=ttyS2,115200n8 panic=10"
if load \\\${devtype} \\\${devnum} \\\${kernel_addr_r} \\\${prefix}vskernel/zImage && load \\\${devtype} \\\${devnum} \\\${fdt_addr_r} \\\${prefix}vskernel/${DTB}; then bootz \\\${kernel_addr_r} - \\\${fdt_addr_r}; fi
echo "VSKernel: could not start it, so starting the normal kernel"
BOOT
sudo mkimage -C none -A arm -T script -d ${DIR}/boot.cmd ${DIR}/boot.scr >/dev/null
sudo depmod ${sq(release)}
rm -rf ${UPLOAD}
sync
write_flag ${FLAG}
[ "$(read_flag)" = ${FLAG} ] || fail "could not set the flag for a trial boot"`;
}

/** Removes the startup files after the trial boot, and the flag if it was never read. */
export function tinkerCleanup(): string {
  return `set -e
${FAIL}
${FIND_FLAG}
if [ "$(read_flag)" ]; then
  write_flag ''
  echo "U-Boot did not read the flag for a trial boot."
fi
sudo rm -rf ${DIR}
sync`;
}

/** Host shell script that installs a kernel on a Tinker Board S and boots it once. */
export function tinkerDeploy(t: TinkerTarget, c: BuildConfig, release: string, attempts?: number): string {
  const boot = path.join(c.objDir, 'arch/arm/boot');
  // Kernels before 6.5 keep all 32-bit boards in one directory.
  const dts = fs.existsSync(path.join(c.tree, 'arch/arm/boot/dts/rockchip')) ? 'dts/rockchip' : 'dts';
  return trialBoot({
    board: 'board',
    host: t.host,
    preflight: tinkerPreflight(release),
    collect: dir => `cp ${sq(`${boot}/zImage`)} ${sq(`${boot}/${dts}/${DTB}`)} ${sq(`${dir}/`)}`,
    install: tinkerInstall(release),
    reboot: 'sudo reboot',
    cleanup: tinkerCleanup(),
  }, c, release, attempts);
}
