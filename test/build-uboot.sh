#!/bin/sh
# Builds the U-Boot that uboot.test.ts runs in QEMU. Ubuntu's u-boot-qemu has no SD card commands.
# Usage: test/build-uboot.sh DIR    Then: UBOOT=DIR/obj/u-boot.bin npm test
# Needs gcc-arm-linux-gnueabihf, bison, flex, and libssl-dev.
set -e
version=v2026.04 # As in Armbian 26.11 for the Tinker Board.
sha256=fcf947fe716e77b698208adb5c2fd7240fc629ca46df8e1ed35d64cbbe42219d
[ "$1" ] || { sed -n 2,4p "$0" >&2; exit 2; }
mkdir -p "$1/src"
cd "$1"
curl -sSfL -o u-boot.tar.gz "https://github.com/u-boot/u-boot/archive/refs/tags/$version.tar.gz"
echo "$sha256  u-boot.tar.gz" | sha256sum -c -
tar xzf u-boot.tar.gz --strip-components=1 -C src
cd src
export CROSS_COMPILE=arm-linux-gnueabihf-
make -s O=../obj qemu_arm_defconfig
scripts/config --file ../obj/.config -e MMC -e DM_MMC -e CMD_MMC -e MMC_WRITE -e MMC_SDHCI -e MMC_PCI \
  -e CMD_EXT4 -e CMD_ITEST -e CMD_BOOTZ -e LEGACY_IMAGE_FORMAT -e HUSH_OLD_PARSER -d HUSH_MODERN_PARSER \
  -d EFI_LOADER -d TOOLS_MKEFICAPSULE -d TOOLS_LIBCRYPTO -d FIT_SIGNATURE
make -s O=../obj olddefconfig
make -s -j"$(nproc)" O=../obj u-boot.bin
