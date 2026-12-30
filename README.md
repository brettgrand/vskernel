# VSKernel

Edit, build, boot, and debug the Linux kernel from VS Code, on a VM or a target board.

## Status

This is an early version. Building single files, booting VMs, reloading modules,
debugging, and the configuration editor have been tested on x86-64 Ubuntu, with
VS Code 1.135 and Linux 7.4. The configuration editor and single-file builds
have also been tested with Linux 6.8.

**Deploying to boards and cross-compiling have not been tested.** Deploying
overwrites the kernel image at `kernelPath`, so keep another way to boot the board.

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

Open a kernel tree to start. All commands are in the Command Palette under **Kernel**.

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
| Generate compile_commands.json | Sets up code navigation. |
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

For cross builds, set `vskernel.arch` and `vskernel.crossCompile`, and usually
`vskernel.gdbPath` to `gdb-multiarch`.

## Kernel configuration

**Kernel: Configure** edits `.config` in an editor tab. Browse the menus or
search by name or description, and select an option to see its help and
dependencies. If an option is unavailable, the details show what it is missing.
Save with `Ctrl+S`, then build.

In source files, Go to Definition (`F12`) on a `CONFIG_` name opens its Kconfig
definition.

The editor uses the kernel's own Kconfig code, through a small helper compiled
for each tree into `.vskernel` in the build directory. It has been tested with
Linux 6.8 and 7.4.

The **Small VM Config** option boots quickly in a VM and is ready for debugging.
To debug with your own config, enable
`CONFIG_DEBUG_INFO_DWARF_TOOLCHAIN_DEFAULT` and `CONFIG_GDB_SCRIPTS`. The latter
adds GDB commands such as `lx-symbols`, which loads symbols for modules. Type
them in the Debug Console as `-exec lx-symbols`.

## Limitations

- Only one VM can run with debugging at a time, because `vng` always uses port 1234.
- The debugger attaches after boot, so early boot code cannot be debugged yet.
- Reloading uses `insmod`, so load a module's dependencies first.
- Device trees are not deployed to boards.

## Troubleshooting

Errors are recorded in the **VSKernel** channel of the Output panel.

## Development

`src/core` has no VS Code imports, so other editors or a CLI can reuse it. Run `npm test` to test it.

To also test the Kconfig helper, name a kernel tree and a build directory that
has a `.config`. The test does not change the `.config`.

    KERNEL_TREE=~/linux KERNEL_OBJ=~/build npm test

## License

GPL-2.0-only, the same license as the Linux kernel. See the LICENSE file.
