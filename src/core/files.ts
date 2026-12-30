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

/** Make arguments that bring the plan directory up to date with its .config. */
export function prepareArgs(c: BuildConfig): string[] {
  return makeArgs({ ...c, objDir: planDir(c.objDir) }, ['olddefconfig', 'prepare']);
}

/**
 * Make arguments that print the build's commands without running them. Make then
 * fails on files that only a real build creates, so its exit status means nothing.
 */
export function dryRunArgs(c: BuildConfig): string[] {
  // -Oline keeps the output of parallel jobs from mixing within a line.
  return ['-n', '-k', '-Oline', ...makeArgs({ ...c, objDir: planDir(c.objDir) }, ['all'])];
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
