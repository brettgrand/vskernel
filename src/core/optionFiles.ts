import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { BuildConfig } from './make';

/** What an option controls. Paths are relative to the tree. */
export interface OptionFiles {
  /** Source files compiled only with the option. */
  files: string[];
  /** Makefiles of folders that the build enters only with the option, whose files have options of their own. */
  folders: string[];
  /** Whether files may be missing, because a Makefile reads its lists from others. */
  partial: boolean;
  /** Places in the code that check the option: the first in each file. */
  uses: { file: string; line: number; count: number }[];
}

interface Assignment {
  name: string;
  values: string[];
  /** Options that must be on, from surrounding conditions. Those that must be off have a "!". */
  when: string[];
}

/** The assignments in a kernel Makefile, with the options that decide whether each applies. */
export function parseMakefile(text: string): Assignment[] {
  const found: Assignment[] = [];
  const blocks: string[][] = [];
  for (const raw of text.replace(/\\\n/g, ' ').split('\n')) {
    if (raw.startsWith('\t') && /^\t\s*(\$|@|echo|if )/.test(raw)) continue; // Commands
    const line = raw.replace(/(^|\s)#.*/, '').trim();
    const start = /^(else\s+)?(ifdef|ifndef|ifeq|ifneq)\b\s*(.*)$/.exec(line);
    if (start) {
      if (start[1]) blocks.pop();
      blocks.push(condition(start[2], start[3]));
    } else if (/^else\b/.test(line)) {
      blocks.push((blocks.pop() ?? []).map(o => o.startsWith('!') ? o.slice(1) : `!${o}`));
    } else if (/^endif\b/.test(line)) {
      blocks.pop();
    } else {
      const m = /^([^\s:=]+(?:\([^)]*\)+[^\s:=]*)*)\s*(?:[:+?]|::)?=\s*(.*)$/.exec(line.replace(/\$\(CONFIG_(\w+):m=y\)/g, '$(CONFIG_$1)'));
      if (m) found.push({ name: m[1], values: m[2].split(/\s+/).filter(Boolean), when: blocks.flat() });
    }
  }
  return found;
}

function condition(kind: string, rest: string): string[] {
  const option = kind.endsWith('def') ? /^CONFIG_(\w+)$/.exec(rest) : /^\(\s*\$\(CONFIG_(\w+)\)\s*,\s*([ym]?)\s*\)$/.exec(rest);
  if (!option) return []; // Not about one option.
  const on = kind === 'ifdef' || (kind === 'ifeq' && !!option[2]) || (kind === 'ifneq' && !option[2]);
  return [on ? option[1] : `!${option[1]}`];
}

/** Lists that hold neither parts of the kernel nor folders with them. */
const OTHER_LISTS = /^(targets|extra|always|hostprogs|userprogs|clean|header|generated|generic|dtb|dtbo|subdir|no-clean|OBJECT_|KASAN_|CFLAGS|AFLAGS)/;

/**
 * Finds the files that Makefiles tie to `option`, starting from those that
 * mention it. Files that also need another option count if that one is `enabled`.
 */
export function controlledFiles(option: string, makefiles: string[], tree: string, enabled: ReadonlySet<string> = new Set()): Omit<OptionFiles, 'uses'> {
  const files = new Set<string>(), folders = new Set<string>(), seen = new Set<string>();
  const parsed = new Map<string, Assignment[]>();
  const including = new Set<string>();
  let partial = false;
  const read = (file: string) => {
    let known = parsed.get(file);
    if (!known) {
      const text = fs.readFileSync(path.join(tree, file), 'utf8');
      if (/^\s*-?include\s/m.test(text)) including.add(file);
      parsed.set(file, known = parseMakefile(text));
    }
    return known;
  };
  const exists = (f: string) => fs.existsSync(path.join(tree, f));
  /** Whether the option decides about an assignment: true if so, false if something else does, undefined if nothing does. */
  const decides = (a: Assignment): boolean | undefined => {
    const options = [...[...a.name.matchAll(/CONFIG_(\w+)/g)].map(m => m[1]), ...a.when];
    if (options.some(o => o !== option && (o.startsWith('!') ? o === `!${option}` || enabled.has(o.slice(1)) : !enabled.has(o)))) return false;
    return options.includes(option) ? true : undefined;
  };

  /** Follow the values of an assignment in `makefile`. */
  const follow = (values: string[], makefile: string, base: string, entering: boolean) => {
    for (const value of values) {
      const v = value.replace('$(BITS)', enabled.has('64BIT') ? '64' : '32');
      const inner = /^\$\(([\w.-]+)\)$/.exec(v);
      const key = `${makefile} ${v}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (inner) {
        follow(read(makefile).filter(a => a.name === inner[1] && decides(a) !== false).flatMap(a => a.values), makefile, base, entering);
        continue;
      }
      const name = path.normalize(path.join(base, v.replace(/^\$\((obj|src)\)\//, '')));
      if (/\$/.test(name) || name.startsWith('..')) continue;
      if (v.endsWith('/')) {
        if (entering) enter(name.replace(/\/$/, ''));
      } else if (v.endsWith('.o')) {
        object(name.slice(0, -2), v.slice(0, -2), makefile, base);
      }
    }
  };

  /** Add an object's source, or those of its parts. */
  const object = (name: string, stem: string, makefile: string, base: string) => {
    const parts = read(makefile).filter(a => a.name.startsWith(`${stem}-`) && /^-(y|m|objs|objs-y|\$\(.*)$/.test(a.name.slice(stem.length)));
    if (parts.length && including.has(makefile)) partial = true;
    if (parts.length) follow(parts.filter(a => decides(a) !== false).flatMap(a => a.values), makefile, base, false);
    const source = ['.c', '.S', '.rs'].map(e => name + e).find(exists);
    if (source && !parts.length) files.add(source);
  };

  /** Everything in a folder that is built whenever the build enters it. */
  const enter = (dir: string) => {
    const makefile = ['Kbuild', 'Makefile'].map(f => path.join(dir, f)).find(exists);
    if (!makefile || seen.has(makefile)) return;
    seen.add(makefile);
    const before = files.size;
    const lists = read(makefile).filter(a => /^(obj|lib)-/.test(a.name));
    if (including.has(makefile)) partial = true;
    follow(lists.filter(a => decides(a) !== false).flatMap(a => a.values), makefile, dir, true);
    if (files.size === before && lists.some(a => decides(a) === false)) folders.add(makefile);
  };

  for (const makefile of makefiles) {
    // An architecture's Makefile names folders from the top of the tree.
    const top = /^arch\/[^/]+\/Makefile$/.test(makefile);
    for (const a of read(makefile)) {
      if (!decides(a) || OTHER_LISTS.test(a.name)) continue;
      follow(a.values, makefile, top ? '.' : path.dirname(makefile), /^(obj|core|drivers|libs?|net|virt)-/.test(a.name));
    }
  }
  return { files: [...files].sort(), folders: [...folders].sort(), partial };
}

/** The name of a build's folder under arch/. */
export function archFolder(c: BuildConfig): string {
  const arch = c.arch ?? process.arch;
  return { x64: 'x86', x86_64: 'x86', i386: 'x86', ia32: 'x86', arm64: 'arm64', ppc64: 'powerpc', riscv64: 'riscv', s390x: 's390', loong64: 'loongarch', sparc64: 'sparc' }[arch] ?? arch;
}

const NOT_KERNEL = ['.git', '.vskernel', 'tools', 'scripts', 'Documentation', 'generated'];

/** Everything in the tree that depends directly on an option such as "USB". */
export async function optionFiles(option: string, c: BuildConfig, enabled: ReadonlySet<string>, signal: AbortSignal): Promise<OptionFiles> {
  const args = ['-rnIF', ...NOT_KERNEL.map(d => `--exclude-dir=${d}`), ...['*.[chS]', '*.rs', 'Makefile*', 'Kbuild*'].map(f => `--include=${f}`),
    `CONFIG_${option}`, '.'];
  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn('grep', args, { cwd: c.tree, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, LC_ALL: 'C' }, signal });
    const chunks: Buffer[] = [];
    child.stdout.on('data', d => chunks.push(d));
    child.on('error', reject);
    child.on('close', () => resolve(Buffer.concat(chunks).toString()));
  });
  const exact = new RegExp(`\\bCONFIG_${option}(_MODULE)?\\b`);
  const arch = archFolder(c);
  const makefiles = new Set<string>(), uses = new Map<string, { file: string; line: number; count: number }>();
  for (const l of output.split('\n')) {
    const m = /^\.\/([^:]+):(\d+):(.*)$/.exec(l);
    if (!m || !exact.test(m[3])) continue;
    const file = m[1];
    if (file.startsWith('arch/') && !file.startsWith(`arch/${arch}/`)) continue;
    if (/^(Makefile|Kbuild)/.test(path.basename(file))) makefiles.add(file);
    else if (/^\s*(\/?\*|\/\/)/.test(m[3]) || /^\s*#\s*(endif|else)\b/.test(m[3])) continue; // Only comments.
    else if (uses.has(file)) uses.get(file)!.count++;
    else uses.set(file, { file, line: +m[2], count: 1 });
  }
  return { ...controlledFiles(option, [...makefiles], c.tree, enabled), uses: [...uses.values()].sort((a, b) => a.file < b.file ? -1 : 1) };
}
