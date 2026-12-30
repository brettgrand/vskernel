# SPDX-License-Identifier: GPL-2.0-only
"""Fixes to the kernel's lx-symbols GDB command, applied before running it.

As shipped, lx-symbols:
- changes symbols while GDB is stopped at a breakpoint. GDB then loses track of
  that breakpoint and leaves its trap instruction behind, which crashes the guest.
- gives GDB the addresses of only some sections, so breakpoints in others, such
  as __init functions, go to wrong addresses.
- keeps the symbols of unloaded modules.
"""
import contextlib
import os
import struct
import tempfile

import gdb
import linux.symbols as symbols

# Not a valid address on any 64-bit machine. GDB skips breakpoints that it cannot
# write in files added by add-symbol-file, so this parks those in freed code.
NOWHERE = 0x8000000000000000


def sections(module):
    """Map each section of a loaded module to its address."""
    attrs = module['sect_attrs'].dereference()
    found = {}
    if any(f.name == 'nsections' for f in attrs.type.fields()):  # Before Linux 6.14
        for i in range(int(attrs['nsections'])):
            a = attrs['attrs'][i]
            found[a['battr']['attr']['name'].string()] = int(a['address'])
    else:
        i = 0
        while attrs['grp']['bin_attrs'][i] != 0:
            a = attrs['grp']['bin_attrs'][i].dereference()
            found[a['attr']['name'].string()] = int(a['private'])
            i += 1
    return found


copies = tempfile.TemporaryDirectory(prefix='vskernel-')


def loadable(path):
    """Return a module file whose debug info GDB will place correctly.

    Some kernels' linker scripts give a module section an address. GDB then takes
    the file as already laid out and puts all code relative to .text, so give it a
    copy with those addresses cleared.
    """
    with open(path, 'rb') as f:
        data = bytearray(f.read())
    wide = data[4] == 2
    order = '<' if data[5] == 1 else '>'
    word, size = ('Q', 8) if wide else ('I', 4)
    table, = struct.unpack_from(order + word, data, 0x28 if wide else 0x20)
    entry, count = struct.unpack_from(order + 'HH', data, 0x3a if wide else 0x2e)
    if count == 0:  # Too many sections for the header; the first one has the count.
        count, = struct.unpack_from(order + word, data, table + (0x20 if wide else 0x14))
    changed = False
    for i in range(count):
        address = table + i * entry + 8 + size  # After name, type and flags
        if any(data[address:address + size]):
            data[address:address + size] = bytes(size)
            changed = True
    if not changed:
        return path
    handle, copy = tempfile.mkstemp(prefix=os.path.basename(path) + '.', dir=copies.name)
    with os.fdopen(handle, 'wb') as f:
        f.write(data)
    return copy


hooks = []
instance = None  # The LxSymbols object, once it has run.


@contextlib.contextmanager
def off(breakpoints):
    active = [b for b in breakpoints if b.is_valid() and b.enabled]
    for b in active:
        b.enabled = False
    try:
        yield
    finally:
        for b in active:
            if b.is_valid():
                b.enabled = True


def hidden():
    """GDB must not be tracking a stop at any of these while symbols change."""
    return hooks + ([instance.breakpoint] if instance and instance.breakpoint else [])


def inside(path):
    """The user's breakpoints in one module."""
    space = gdb.current_progspace()

    def within(b):
        for location in b.locations:
            objfile = location.address is not None and space.objfile_for_address(location.address)
            if objfile and objfile.filename == path:
                return True
        return False
    try:
        return [b for b in gdb.breakpoints() if not b.pending and within(b)]
    except AttributeError:  # Before GDB 14
        return list(gdb.breakpoints())


class Module:
    def __init__(self, path, places):
        self.path = os.path.realpath(loadable(path))
        self.places = places

    def add(self):
        others = ' '.join('-s {} {:#x}'.format(n, a) for n, a in self.places.items() if n != '.text')
        # Leave the user's breakpoints on here: VS Code's debugger ignores hits on
        # those that were off when their address became known.
        with off(hidden()):
            gdb.execute('add-symbol-file {} {:#x} {}'.format(self.path, self.places['.text'], others), to_string=True)

    def remove(self):
        # GDB forgets breakpoints in removed files without taking their trap
        # instructions out of memory, so take them out first.
        with off(hidden() + inside(self.path)):
            gdb.execute('remove-symbol-file -a {:#x}'.format(self.places['.text']), to_string=True)


class Hook(gdb.Breakpoint):
    """Runs a function whenever the kernel reaches `where`, without stopping."""

    def __init__(self, where, action):
        super().__init__(where, internal=True)
        self.silent = True
        self.action = action

    def stop(self):
        try:
            self.action()
        except gdb.error as e:
            gdb.write('VSKernel: {}\n'.format(e))
        return False


loaded = {}
initializing = set()
command = symbols.LxSymbols
original_load = command.load_module_symbols
original_all = command.load_all_symbols
original_scan = command._update_module_files


def scan(self):
    original_scan(self)
    # Skip copies, which may be stripped or out of date.
    self.module_files = [f for f in self.module_files if '/.vskernel' not in f and '/.virtme_mods/' not in f]


def load(self, module):
    name = module['name'].string()
    try:
        places = sections(module)
    except gdb.error:
        places = {}
    if '.text' not in places:
        # No section addresses, which needs CONFIG_KALLSYMS.
        original_load(self, module)
        return
    if not self.module_files_updated:
        self._update_module_files()
    path = self._get_module_file(name)
    if not path:
        return
    if int(module['state']) == int(gdb.parse_and_eval('MODULE_STATE_LIVE')):
        places = {n: NOWHERE if n.startswith('.init') else a for n, a in places.items()}
    else:
        initializing.add(name)
    loaded[name] = Module(path, places)
    loaded[name].add()
    if name not in self.loaded_modules:
        self.loaded_modules.append(name)
    gdb.write('Loaded symbols for {}\n'.format(name))


def load_all(self):
    global instance
    instance = self
    loaded.clear()
    initializing.clear()
    original_all(self)


def init_freed():
    """The init code of modules that have started is gone, and its memory may be reused."""
    for name in list(initializing):
        m = loaded.get(name)
        if m:
            m.remove()
            m.places = {n: NOWHERE if n.startswith('.init') else a for n, a in m.places.items()}
            m.add()
    initializing.clear()


def unloaded():
    name = gdb.parse_and_eval('mod')['name'].string()
    initializing.discard(name)
    m = loaded.pop(name, None)
    if m:
        m.remove()
    if instance and name in instance.loaded_modules:
        instance.loaded_modules.remove(name)


command._update_module_files = scan
command.load_module_symbols = load
command.load_all_symbols = load_all
hooks += [Hook('do_free_init', init_freed), Hook('free_module', unloaded)]
