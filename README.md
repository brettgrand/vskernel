# VSKernel

Edit, build, boot, and debug the Linux kernel from VS Code, on a VM or a target board.

## Status

This is an early version. Building single files, booting VMs, reloading modules,
debugging, and the configuration editor have been tested on x86-64 Ubuntu, with
VS Code 1.151 and Linux 7.4. The configuration editor and single-file builds
have also been tested with Linux 6.8.

**Deploying to boards has not been tested on real hardware.** For the Raspberry Pi 4,
the deploy steps have been rehearsed only against a simulated Pi. For `ssh`
targets, deploying overwrites the kernel image at `kernelPath`, so keep another
way to boot the board.

## Requirements

- `make`, a compiler, `python3`, and `perl`
- [virtme-ng](https://github.com/arighi/virtme-ng) and QEMU for VMs
- `ssh`, `scp`, and `rsync` for boards, plus passwordless `sudo` on the board
- The C/C++ extension (`ms-vscode.cpptools`) and `gdb` for debugging

## Install

    npm install
    npm run package
    code --install-extension vskernel.vsix

Run the last two commands again to update after changing the code, then run
**Developer: Reload Window**. To try changes without installing, press F5.

Open a kernel tree to start. Click the **Kernel** icon in the Activity Bar for a
panel of actions, or **Kernel** in the status bar for the same list as a menu.
All commands are in the Command Palette under **Kernel**.

| Command | What it does |
|---|---|
| Configure | Opens the configuration editor. See below. |
| Configure This Option | Opens the editor at the `CONFIG_` name under the cursor. Also in the right-click menu. |
| Build | Builds the kernel. Compiler errors appear in Problems. |
| Build Current File (`Ctrl+Alt+O`) | Compiles only the open file. |
| Rebuild and Reload Current Module (`Ctrl+Alt+M`) | Finds the module the open file belongs to, builds it, and reloads it on the target. |
| Boot VM or Deploy to Board | Boots the kernel in a VM, or installs it on a board after confirmation. |
| Debug on Target | Attaches GDB, booting the VM first if needed. |
| Select Kernel Tree | Chooses which source tree to use. Also in the status bar. |
| Select Target | Switches between VMs and boards. Also in the status bar. |
| Generate compile_commands.json | Sets up code navigation and tools such as `clangd`. Needs a config, but no build. With Microsoft's C/C++ extension, choose **Use It** when asked, then allow a few minutes. Until then it shows false errors, marked `C/C++` in the Problems panel. Once set up, it follows changes to `.config`, Makefiles and the git branch by itself. To stop that, delete `compile_commands.json`. |
| List Files in This Config | Lists the source files that the current config compiles, without building. The list is saved as `.vskernel/files.txt` in the build directory, ready for `cscope -i`. |
| Run checkpatch on Current File | Shows style problems in the editor. |
| Open Graphical Config Editor | Edits the kernel configuration in a separate window (`make xconfig`). Needs the Qt development packages, such as `qt6-base-dev`. |
| Open menuconfig | Edits the kernel configuration in an editor tab, as text. |

## Kernel trees

Open a kernel tree, or any folder inside one, and VSKernel uses it. If you open
a folder that contains several trees, it asks which to use. To use a tree that
is not open, run **Kernel: Select Kernel Tree** and browse to it. The choice is
remembered for that workspace.

If a tree has no `.config`, building offers to create one.

`vskernel.buildDir` (`make O=`) must be different for each tree, so set it in
the workspace or folder settings, not in your user settings.

## Targets

With no configuration, the target is a local virtme-ng VM. To add others:

```json
"vskernel.targets": [
  { "type": "vng", "name": "Big VM", "memory": "8G", "cpus": 8 },
  {
    "type": "ssh", "name": "My board", "host": "root@board",
    "kernelPath": "/boot/vmlinuz-dev",
    "postDeploy": "sudo reboot",
    "gdbRemote": "/dev/ttyUSB0"
  }
]
```

## Raspberry Pi 4

This target runs your kernel **once**. The Pi's normal kernel and `config.txt`
are never changed, and its next reboot returns to them.

```json
"vskernel.targets": [
  { "type": "rpi4", "name": "Pi 4", "host": "me@raspi4.local", "buildDir": "/home/me/build/pi4" }
]
```

On the Pi, you need Ubuntu Server 26.04 or a 64-bit Raspberry Pi OS on an SD card,
SSH login with a key, `sudo` without a password, and `rsync`. On your computer, install
`gcc-aarch64-linux-gnu`. Architecture and compiler settings are automatic.

1. Click the target in the status bar and choose the Pi.
2. Run **Kernel: Build**. If there is no `.config`, choose **Raspberry Pi 4 Config**.
3. Run **Kernel: Boot VM or Deploy to Board**.

The kernel goes on the boot partition, where the firmware uses it for one boot only:

- **Ubuntu 26.04** has a spare startup slot, `new/`, for trying its own kernel
  updates. VSKernel borrows it and empties it afterwards. It stops without changing
  anything if Ubuntu is using the slot or installing updates.
- **Raspberry Pi OS** gets a `vskernel/` directory, selected by a `tryboot.txt`.

VSKernel then waits for the Pi and
reports which kernel it is running. If the new kernel panics, the Pi restarts
into its normal kernel by itself. If it hangs, unplug the power and plug it in again.

Both mainline and [Raspberry Pi's kernel](https://github.com/raspberrypi/linux)
can be used. The overlays in `config.txt` are made for Raspberry Pi's kernel, so they
are left out with mainline, and the screen may stay blank. Use wired Ethernet for
the first boot. Early Pi 4 boards (revisions 1.0 and 1.1) only support
this if their EEPROM is not write-protected.

## Asus Tinker Board S

This target also runs your kernel **once**. The board's normal kernel is never
changed, and its next reboot returns to it.

```json
"vskernel.targets": [
  { "type": "tinker-s", "name": "Tinker Board", "host": "me@tinker.local", "buildDir": "/home/me/build/tinker" }
]
```

On the board, you need Armbian on an SD card, SSH login with a key, `sudo` without a
password, and `rsync`. On your computer, install `gcc-arm-linux-gnueabihf`.

Armbian cannot try a kernel once by itself, so run **Kernel: Set Up Board for Trial
Boots** first. It adds a few lines to `/boot/boot.cmd` and keeps the original as
`/boot/boot.cmd.before-vskernel`. If an Armbian update replaces the script, VSKernel
tells you to run it again. After that, build and deploy as for the Pi, choosing
**Tinker Board S Config** if there is no `.config`.

A deploy puts the kernel in `/boot/vskernel/` and sets a flag in an unused sector
before the first partition. U-Boot clears the flag before it starts the kernel, so
if the kernel panics or you cut the power, the board starts its normal kernel.
A serial console on UART2 (115200 baud) shows what U-Boot and the kernel are doing.

To undo the setup, run this on the board:

```sh
cd /boot && sudo mv boot.cmd.before-vskernel boot.cmd && sudo mv boot.scr.before-vskernel boot.scr
```

## Other boards

For cross builds, set `vskernel.arch` and `vskernel.crossCompile`, and usually
`vskernel.gdbPath` to `gdb-multiarch`.

## Kernel configuration

**Kernel: Configure** edits `.config` in an editor tab. Browse the menus or
search by name or description, and select an option to see its help and
dependencies. If an option is unavailable, the details show what it is missing.
The details also list the source files that the option adds to the build, and the
files with code that checks it. This is read from the Makefiles and the source, so it
also works for options that are off. A few drivers, such as amdgpu, have Makefiles too
complex to read in full, and the list says so.
Save with `Ctrl+S`, then build.

After an edit, a bar at the top says how many options changed, including those
switched by other options, and how many source files are added, removed, or
changed between built-in and module. **Show Changes** lists them. Finding the
files takes a while, about as long as **List Files in This Config** and twice
that for the first edit, but you can go on editing or save without waiting. Files
in which only some of the code depends on an option are not listed.

In the Explorer, source files that the saved config does not use are dimmed, as
are folders in which it uses none. The first time takes about as long as **List
Files in This Config**. It then follows changes to `.config`, Makefiles and the
git branch by itself. Headers, and folders that no config option decides about, such as
`tools`, are never dimmed. Turn this off with `vskernel.dimUnusedFiles`.

In source files, Go to Definition (`F12`) on a `CONFIG_` name opens its Kconfig
definition.

The editor uses the kernel's own Kconfig code, through a small helper compiled
for each tree into `.vskernel` in the build directory. It has been tested with
Linux 6.8 and 7.4.

The **Small VM Config** option boots quickly in a VM and is ready for debugging.
To debug with your own config, enable
`CONFIG_DEBUG_INFO_DWARF_TOOLCHAIN_DEFAULT`, `CONFIG_GDB_SCRIPTS` and
`CONFIG_KALLSYMS`.

Breakpoints in modules work without extra steps. Set them before or after the
module is loaded, including in its `__init` function, and they keep working when
the module is reloaded.

`CONFIG_GDB_SCRIPTS` also adds GDB commands such as `lx-ps` and `lx-dmesg`. Type
them in the Debug Console as `-exec lx-ps`.

## Limitations

- Only one VM can run with debugging at a time, because `vng` always uses port 1234.
- The debugger attaches after boot, so early boot code cannot be debugged yet.
- Reloading uses `insmod`, so load a module's dependencies first.
- The file list leaves out headers, files made by the build, and x86 boot code.
- Device trees are deployed only to the Raspberry Pi 4.
- Kernel modules on the Pi are kept until you delete them from `/lib/modules`.

## Troubleshooting

Errors are recorded in the **VSKernel** channel of the Output panel.

## Development

`src/core` has no VS Code imports, so other editors or a CLI can reuse it. Run `npm test` to test it.

To also test the Kconfig helper, name a kernel tree and a build directory that
has a `.config`. The test does not change the `.config`.

    KERNEL_TREE=~/linux KERNEL_OBJ=~/build npm test

To also test the Tinker Board's boot script in a real U-Boot, install `qemu-system-arm`
and `u-boot-tools`, and build a U-Boot for QEMU once. With `TINKER_OBJ`, a build for the
board, this also starts that kernel, lets it crash, and checks that the next boot is normal.

    test/build-uboot.sh ~/build/uboot
    UBOOT=~/build/uboot/obj/u-boot.bin TINKER_OBJ=~/build/tinker npm test

## License

GPL-2.0-only, the same license as the Linux kernel. See the LICENSE file.
