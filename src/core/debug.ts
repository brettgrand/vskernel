import * as path from 'node:path';

/** Launch configuration for the C/C++ extension's `cppdbg` adapter. */
export function gdbConfig(name: string, tree: string, objDir: string, remote: string, gdb: string, moduleScript: string) {
  return {
    type: 'cppdbg',
    request: 'launch',
    name,
    program: path.join(objDir, 'vmlinux'),
    cwd: tree,
    MIMode: 'gdb',
    miDebuggerPath: gdb,
    miDebuggerServerAddress: remote,
    stopAtConnect: true,
    setupCommands: [
      // Lets GDB auto-load vmlinux-gdb.py, which provides the lx-* commands.
      // It is a symlink into the source tree for O= builds, so allow both.
      { text: `-interpreter-exec console "add-auto-load-safe-path ${objDir}"` },
      { text: `-interpreter-exec console "add-auto-load-safe-path ${tree}"` },
      { text: '-enable-pretty-printing', ignoreFailures: true },
    ],
    postRemoteConnectCommands: [
      // Loads symbols for modules, now and whenever one is loaded, so that
      // breakpoints in them work. Fails harmlessly without CONFIG_GDB_SCRIPTS.
      { text: `-interpreter-exec console "source ${moduleScript}"`, ignoreFailures: true },
      { text: `-interpreter-exec console "lx-symbols ${objDir}"`, ignoreFailures: true },
    ],
  };
}
