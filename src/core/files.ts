import { spawn } from 'node:child_process';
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

/** Create or refresh the plan directory, by default for the build's own config, and, if needed, its view of the source. */
export function setUpPlan(c: BuildConfig, config?: string) {
  const dir = planDir(c.objDir);
  fs.mkdirSync(dir, { recursive: true });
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
  const view = planSource(c);
  return parseDryRun(view === c.tree ? output : output.replaceAll(view, c.tree), planDir(c.objDir));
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
  const generated = planDir(c.objDir) + path.sep;
  const existing = new Set(sourceFiles(commands));
  for (const x of commands) {
    const file = path.resolve(x.directory, x.file);
    if (!existing.has(file) || file.startsWith(generated)) continue;
    const name = path.relative(c.tree, file);
    if (!/\s-DMODULE\s/.test(x.command)) kinds.set(name, 'y');
    else if (!kinds.has(name)) kinds.set(name, 'm');
  }
  return kinds;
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

/** Works out which files configs compile, remembering recent answers. */
export class FileLists {
  private readonly known = new Map<string, { at: number; files: Map<string, FileKind> }>();

  constructor(private readonly c: BuildConfig) {}

  /** The files compiled by `config`, which must be complete (see prepareArgs). */
  get(config: string, signal: AbortSignal): Promise<Map<string, FileKind>> {
    return withPlan(this.c, async () => {
      if (signal.aborted) throw new Error('Stopped.');
      const old = this.known.get(config);
      this.known.delete(config);
      const files = old && !await this.changedSince(old.at, signal) ? old : { at: Date.now(), files: await this.compute(config, signal) };
      this.known.set(config, files); // Last, as the most recently used.
      if (this.known.size > 6) this.known.delete(this.known.keys().next().value!);
      return files.files;
    });
  }

  /** Whether anything that decides which files are compiled was edited, or replaced by git. */
  private async changedSince(time: number, signal: AbortSignal): Promise<boolean> {
    const { tree, objDir } = this.c;
    const skip = ['(', '-name', '.git', '-o', '-name', '.vskernel', ...(objDir === tree ? [] : ['-o', '-path', objDir]), ')', '-prune', '-o'];
    const names = ['Makefile*', 'Kbuild*', 'Kconfig*'].flatMap((n, i) => [...(i ? ['-o'] : []), '-name', n]);
    const r = await run('find', [tree, ...skip, '(', ...names, ')', '-newermt', `@${time / 1000}`, '-print', '-quit'], tree, signal);
    return r.code !== 0 || r.stdout !== '';
  }

  private async compute(config: string, signal: AbortSignal): Promise<Map<string, FileKind>> {
    const { c } = this;
    setUpPlan(c, config);
    const cwd = planSource(c);
    const prepared = await run('make', prepareArgs(c, true), cwd, signal);
    if (prepared.code !== 0) throw new Error(prepared.stderr.trim().split('\n').slice(0, 3).join(' ') || 'make prepare failed.');
    const files = fileKinds(planCommands((await run('make', dryRunArgs(c), cwd, signal)).stdout, c), c);
    if (!files.size) throw new Error('Make did not list any files.');
    return files;
  }
}
