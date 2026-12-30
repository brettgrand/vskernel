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

/** Create or refresh the plan directory and, if needed, its view of the source. */
export function setUpPlan(c: BuildConfig) {
  const dir = planDir(c.objDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(c.objDir, '.config'), path.join(dir, '.config'));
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

/** Make arguments, for use in planSource(), that prepare the plan directory. */
export function prepareArgs(c: BuildConfig): string[] {
  return makeArgs({ ...c, objDir: planDir(c.objDir) }, ['olddefconfig', 'prepare']);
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
