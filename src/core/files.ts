import { spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { BuildConfig, makeArgs } from './make';

/** An entry of compile_commands.json. */
export interface CompileCommand {
  directory: string;
  file: string;
  command: string;
}

/**
 * A private build directory in which only `make prepare` is ever run. A dry run
 * there lists every compile command, however much of the real build is done.
 */
export function planDir(objDir: string): string {
  return path.join(objDir, '.vskernel', 'files');
}

/**
 * The directory to run make in. The kernel refuses a second build directory for
 * a source tree that is also built in, so such a tree is replaced by a directory
 * of links to it that leaves out its config and generated headers.
 */
export function planSource(c: BuildConfig): string {
  return c.objDir === c.tree ? path.join(c.tree, '.vskernel', 'source') : c.tree;
}

/** Identifies a config, together with the settings it is built with. */
export function configId(c: BuildConfig, config: string): string {
  return crypto.createHash('sha256').update(JSON.stringify({ ...c, jobs: 0 })).update(config).digest('hex');
}

/** Holds the configId that the generated headers in the plan directory belong to. */
const preparedFile = (c: BuildConfig) => path.join(planDir(c.objDir), '.prepared');

/** Record that the plan directory was prepared for `config`. */
export function setPrepared(c: BuildConfig, config: string) { fs.writeFileSync(preparedFile(c), configId(c, config)); }

/** Create or refresh the plan directory, by default for the build's own config, and, if needed, its view of the source. */
export function setUpPlan(c: BuildConfig, config?: string) {
  const dir = planDir(c.objDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.rmSync(preparedFile(c), { force: true });
  if (config === undefined) fs.copyFileSync(path.join(c.objDir, '.config'), path.join(dir, '.config'));
  else fs.writeFileSync(path.join(dir, '.config'), config);
  const view = planSource(c);
  if (view === c.tree) return;
  fs.rmSync(view, { recursive: true, force: true }); // Removes links, not what they point to.
  linkAll(c.tree, view, name => name.startsWith('.') || name === 'include' || name === 'arch');
  linkAll(path.join(c.tree, 'include'), path.join(view, 'include'), name => name === 'config' || name === 'generated');
  linkAll(path.join(c.tree, 'arch'), path.join(view, 'arch'), name => {
    const arch = path.join(c.tree, 'arch', name);
    const target = path.join(view, 'arch', name);
    if (!fs.existsSync(path.join(arch, 'include', 'generated'))) return false;
    linkAll(arch, target, n => n === 'include');
    linkAll(path.join(arch, 'include'), path.join(target, 'include'), n => n === 'generated');
    return true;
  });
}

function linkAll(from: string, to: string, skip: (name: string) => boolean) {
  fs.mkdirSync(to, { recursive: true });
  for (const name of fs.readdirSync(from)) {
    if (!skip(name)) fs.symlinkSync(path.join(from, name), path.join(to, name));
  }
}

/**
 * Make arguments, for use in planSource(), that prepare the plan directory.
 * A config that Kconfig itself wrote for this tree is `complete` and is used as it is.
 */
export function prepareArgs(c: BuildConfig, complete = false): string[] {
  return makeArgs({ ...c, objDir: planDir(c.objDir) }, [...(complete ? [] : ['olddefconfig']), 'prepare']);
}

/**
 * Make arguments that print the build's commands without running them. Make then
 * fails on files that only a real build creates, so its exit status means nothing.
 */
export function dryRunArgs(c: BuildConfig): string[] {
  // One job, because parallel ones overwrite parts of each other's output.
  return ['-n', '-k', ...makeArgs({ ...c, objDir: planDir(c.objDir), jobs: 1 }, ['all'])];
}

/** The kernel's compile commands, from the output of a dry run. */
export function planCommands(output: string, c: BuildConfig): CompileCommand[] {
  return parseDryRun(planOutput(output, c), planDir(c.objDir));
}

/** The output of a dry run with the paths of the real tree. */
function planOutput(output: string, c: BuildConfig): string {
  const view = planSource(c);
  return view === c.tree ? output : output.replaceAll(view, c.tree);
}

/** Find the kernel's compile commands in the output of a dry run in `directory`. */
export function parseDryRun(output: string, directory: string): CompileCommand[] {
  const found = new Map<string, CompileCommand>();
  for (const line of output.split('\n')) {
    if (!line.includes(' -c -o ')) continue;
    for (const part of line.split(';')) {
      const m = /^\s*(\S.* -c -o (\S+) (\S+\.[cS]))\s*$/.exec(part);
      // Each command is printed again as an argument to fixdep, which is not usable.
      if (!m || found.has(m[2]) || /^(scripts|tools)\//.test(m[2]) || /^\S*fixdep /.test(m[1])) continue;
      // Make's escape for a number sign, which the shell would also remove.
      found.set(m[2], { directory, file: path.resolve(directory, m[3]), command: m[1].replace(/\\#/g, '#') });
    }
  }
  return [...found.values()];
}

/**
 * Stand-ins for GCC features that Microsoft's C/C++ extension does not know,
 * although it claims to be a GCC that has them. Compilers skip all of it.
 */
const EDITOR_HEADER = `/* Made by VSKernel for the C/C++ extension. Not used in builds. */
#ifdef __INTELLISENSE__
#define __typeof_unqual__(x) __typeof__(x)
#define __seg_fs
#define __seg_gs
#endif
`;

/** Where that header goes. */
export function editorHeader(c: BuildConfig): string { return path.join(c.objDir, '.vskernel', 'editor.h'); }

/** The text of a compile_commands.json for use in editors. Also writes the header it refers to. */
export function compileCommandsText(commands: CompileCommand[], c: BuildConfig): string {
  const header = editorHeader(c);
  fs.mkdirSync(path.dirname(header), { recursive: true });
  // Left alone if possible, because editors check every file again when it changes.
  if (!fs.existsSync(header) || fs.readFileSync(header, 'utf8') !== EDITOR_HEADER) fs.writeFileSync(header, EDITOR_HEADER);
  return JSON.stringify(commands.map(x => ({ ...x, command: x.command.replace(' -c -o ', () => ` -include ${header} -c -o `) })), null, 1);
}

/** The existing source files among `commands`, sorted. Others are made by the build. */
export function sourceFiles(commands: CompileCommand[]): string[] {
  return [...new Set(commands.map(c => path.resolve(c.directory, c.file)))].filter(f => fs.existsSync(f)).sort();
}

const queues = new Map<string, Promise<unknown>>();

/** Run `work` once nothing else is using the plan directory. */
export function withPlan<T>(c: BuildConfig, work: () => Promise<T>): Promise<T> {
  const dir = planDir(c.objDir);
  const result = (queues.get(dir) ?? Promise.resolve()).then(work);
  queues.set(dir, result.catch(() => { /* Reported to the caller. */ }));
  return result;
}

/** How a source file is compiled: into the kernel, or only as part of modules. */
export type FileKind = 'y' | 'm';

/** Source files, relative to the tree, that `commands` compile. Leaves out files made by the build. */
export function fileKinds(commands: CompileCommand[], c: BuildConfig): Map<string, FileKind> {
  const kinds = new Map<string, FileKind>();
  const nameOf = treeNames(c);
  const existing = new Set(sourceFiles(commands));
  for (const x of commands) {
    const file = path.resolve(x.directory, x.file);
    const name = nameOf(file);
    if (!name || !existing.has(file)) continue;
    if (!/\s-DMODULE\s/.test(x.command)) kinds.set(name, 'y');
    else if (!kinds.has(name)) kinds.set(name, 'm');
  }
  return kinds;
}

/** Returns a function that gives a path relative to the tree, or undefined if it is outside or made by the build. */
function treeNames(c: BuildConfig): (file: string) => string | undefined {
  const generated = planDir(c.objDir) + path.sep;
  // Make resolves links in the tree's own path.
  const roots = [c.tree, fs.existsSync(c.tree) ? fs.realpathSync(c.tree) : c.tree].map(r => r + path.sep);
  return file => {
    const root = roots.find(r => file.startsWith(r));
    return root && !file.startsWith(generated) ? file.slice(root.length) : undefined;
  };
}

/** Source files that a dry run mentions in any way, such as those of programs that the build itself runs. */
function mentioned(output: string, c: BuildConfig): Set<string> {
  const nameOf = treeNames(c);
  const words = new Set(planOutput(output, c).match(/[^\s'"=;()]+\.[cS](?![\w.])/g));
  const names = [...words].map(w => nameOf(path.resolve(planDir(c.objDir), w)));
  return new Set(names.filter((n): n is string => !!n && fs.existsSync(path.join(c.tree, n))));
}

/** Add the source files that those in `names` include, such as most of kernel/sched. */
async function addIncluded(names: Set<string>, tree: string) {
  const queue = [...names];
  const worker = async () => {
    for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
      const text = await fs.promises.readFile(path.join(tree, name), 'latin1').catch(() => '');
      for (const [, file] of text.matchAll(/^[ \t]*#[ \t]*include[ \t]+["<]([^">\n]+\.[cS])[">]/gm)) {
        // Include paths are not looked up, but are nearly always one of the folders above.
        const folders = [path.dirname(name)];
        while (folders[0] !== '.') folders.unshift(path.dirname(folders[0]));
        const found = folders.reverse().map(d => path.join(d, file)).find(f => !f.startsWith('..') && fs.existsSync(path.join(tree, f)));
        if (found && !names.has(found)) {
          names.add(found);
          queue.push(found);
        }
      }
    }
  };
  await Promise.all(Array.from({ length: 16 }, worker));
}

/** Sources that no config option decides about, or that a dry run cannot see. */
function undecided(name: string, arches: Set<string>): boolean {
  const arch = /^arch\/([^/]+)\/(boot\/|tools\/)?/.exec(name);
  if (arch && !arches.has(arch[1])) return false;
  return !!arch?.[2] || /^(tools|scripts|Documentation|include|usr)\//.test(name) || /(\.lds\.S|offsets(_\d+)?\.c)$/.test(name)
    || ['kernel/bounds.c', 'init/version-timestamp.c'].includes(name);
}

/**
 * The files among `sources` that a config leaves out, given those it uses, and
 * the folders whose sources are all left out. Paths are relative to the tree.
 */
export function leftOut(sources: string[], used: Iterable<string>): Set<string> {
  const inUse = new Set(used);
  const arches = new Set([...inUse].map(f => /^arch\/([^/]+)\//.exec(f)?.[1]).filter((a): a is string => !!a));
  const out = new Set<string>(), kept = new Set<string>();
  for (const f of sources) {
    const keep = inUse.has(f) || undecided(f, arches);
    if (!keep) out.add(f);
    for (let d = path.dirname(f); d !== '.'; d = path.dirname(d)) (keep ? kept : out).add(d);
  }
  kept.forEach(d => out.delete(d));
  return out;
}

export interface Change {
  name: string;
  /** Undefined when absent. */
  from?: string;
  to?: string;
}

/** Differences between two maps, sorted by name. */
export function changes(before: Map<string, string>, after: Map<string, string>): Change[] {
  return [...new Set([...before.keys(), ...after.keys()])].sort()
    .map(name => ({ name, from: before.get(name), to: after.get(name) })).filter(x => x.from !== x.to);
}

/** The options set in a .config. Those that are off are left out, like those that are unavailable. */
export function configValues(config: string): Map<string, string> {
  return new Map([...config.matchAll(/^CONFIG_(\w+)=(.*)$/gm)].map(m => [m[1], m[2]]));
}

/** Run a program to its end, even when aborted, so that nothing still writes files afterwards. */
function run(cmd: string, args: string[], cwd: string, signal: AbortSignal): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    child.stdout.on('data', d => stdout.push(d));
    child.stderr.on('data', d => stderr.push(d));
    const stop = () => child.kill();
    signal.addEventListener('abort', stop);
    if (signal.aborted) stop();
    child.on('error', reject);
    child.on('close', code => {
      signal.removeEventListener('abort', stop);
      if (signal.aborted) reject(new Error('Stopped.'));
      else resolve({ code, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() });
    });
  });
}

/** The source files a config uses. Paths are relative to the tree. */
export interface FileList {
  /** Those compiled on their own, which are the ones an option adds or removes. */
  kinds: Map<string, FileKind>;
  /** Those and any others the build needs. */
  used: Set<string>;
  /** The text of compile_commands.json. Large, so only recent lists have it. */
  commands?: string;
}

const shared = new Map<string, FileLists>();

/** Works out which files configs compile, remembering recent answers. */
export class FileLists {
  private readonly known = new Map<string, { at: number; files: FileList }>();

  constructor(private readonly c: BuildConfig) {}

  /** The lists for a build, shared so that nothing is worked out twice. */
  static for(c: BuildConfig): FileLists {
    const key = JSON.stringify({ ...c, jobs: 0 });
    const lists = shared.get(key) ?? new FileLists(c);
    shared.set(key, lists);
    return lists;
  }

  /** The files used by `config`. See prepareArgs for `complete`. */
  get(config: string, signal: AbortSignal, complete = true, withCommands = false): Promise<FileList> {
    return withPlan(this.c, async () => {
      if (signal.aborted) throw new Error('Stopped.');
      const old = this.known.get(config);
      this.known.delete(config);
      const files = old && (old.files.commands || !withCommands) && !await this.changedSince(old.at, signal) ? old : { at: Date.now(), files: await this.compute(config, signal, complete) };
      this.known.set(config, files); // Last, as the most recently used.
      [...this.known.values()].slice(0, -2).forEach(k => delete k.files.commands);
      if (this.known.size > 6) this.known.delete(this.known.keys().next().value!);
      return files.files;
    });
  }

  /** Make sure that the generated headers in the plan directory are those of `config`, not of edits that were looked at since. */
  prepare(config: string, signal: AbortSignal): Promise<void> {
    return withPlan(this.c, async () => {
      if (signal.aborted) throw new Error('Stopped.');
      const file = preparedFile(this.c);
      if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== configId(this.c, config)) await this.setUp(config, signal, false);
    });
  }

  /** Take over an answer from an earlier session. */
  restore(config: string, at: number, files: FileList) {
    if (!this.known.has(config)) this.known.set(config, { at, files });
  }

  /** When the answer for `config` was worked out. */
  time(config: string): number | undefined { return this.known.get(config)?.at; }

  /** Every source file in the tree, relative to it. */
  async sources(signal: AbortSignal): Promise<string[]> {
    const r = await run('find', ['.', ...this.skip('.'), '-name', '*.[cS]', '-print'], this.c.tree, signal);
    return r.stdout.split('\n').filter(Boolean).map(f => f.slice(2));
  }

  /** Arguments for find, run on `root`, that leave out what is not source. */
  private skip(root: string): string[] {
    const { tree, objDir } = this.c;
    const inside = path.relative(tree, objDir);
    return ['(', '-name', '.git', '-o', '-name', '.vskernel',
      ...(inside && !inside.startsWith('..') ? ['-o', '-path', `${root}/${inside}`] : []), ')', '-prune', '-o'];
  }

  /** Whether anything that decides which files are compiled was edited, or replaced by git. */
  private async changedSince(time: number, signal: AbortSignal): Promise<boolean> {
    const { tree } = this.c;
    const names = ['Makefile*', 'Kbuild*', 'Kconfig*'].flatMap((n, i) => [...(i ? ['-o'] : []), '-name', n]);
    const r = await run('find', [tree, ...this.skip(tree), '(', ...names, ')', '-newermt', `@${time / 1000}`, '-print', '-quit'], tree, signal);
    return r.code !== 0 || r.stdout !== '';
  }

  private async setUp(config: string, signal: AbortSignal, complete: boolean) {
    const { c } = this;
    setUpPlan(c, config);
    const prepared = await run('make', prepareArgs(c, complete), planSource(c), signal);
    if (prepared.code !== 0) throw new Error(prepared.stderr.trim().split('\n').slice(0, 3).join(' ') || 'make prepare failed.');
    setPrepared(c, config);
  }

  private async compute(config: string, signal: AbortSignal, complete: boolean): Promise<FileList> {
    const { c } = this;
    await this.setUp(config, signal, complete);
    const { stdout } = await run('make', dryRunArgs(c), planSource(c), signal);
    const commands = planCommands(stdout, c);
    const kinds = fileKinds(commands, c);
    if (!kinds.size) throw new Error('Make did not list any files.');
    const used = new Set([...kinds.keys(), ...mentioned(stdout, c)]);
    await addIncluded(used, c.tree);
    return { kinds, used, commands: compileCommandsText(commands, c) };
  }
}
