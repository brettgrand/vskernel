import * as fs from 'node:fs';
import * as path from 'node:path';

export interface BuildConfig {
  tree: string;
  /** O= directory; equal to `tree` for an in-tree build. */
  objDir: string;
  arch?: string;
  crossCompile?: string;
  llvm?: boolean;
  jobs: number;
  extraArgs: string[];
}

/** Arguments for `make`, to be run with cwd = tree. */
export function makeArgs(c: BuildConfig, targets: string[] = []): string[] {
  return [
    `-j${c.jobs}`,
    ...(c.objDir !== c.tree ? [`O=${c.objDir}`] : []),
    ...(c.arch ? [`ARCH=${c.arch}`] : []),
    ...(c.crossCompile ? [`CROSS_COMPILE=${c.crossCompile}`] : []),
    ...(c.llvm ? ['LLVM=1'] : []),
    ...c.extraArgs,
    ...targets,
  ];
}

/** Whether a .config is for arm64, or undefined if there is no such file. */
export function isArm64Config(dotConfig: string): boolean | undefined {
  try {
    return /^CONFIG_ARM64=y$/m.test(fs.readFileSync(dotConfig, 'utf8'));
  } catch {
    return undefined;
  }
}

/** Tree-relative path of `file`, or undefined when it is outside the tree. */
export function relativeToTree(tree: string, file: string): string | undefined {
  const rel = path.relative(tree, file);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : undefined;
}

/** Make target that compiles a single source file. */
export function objectTarget(rel: string): string | undefined {
  return /\.[cS]$/.test(rel) ? rel.replace(/\.[cS]$/, '.o') : undefined;
}

/**
 * The .ko a source file is linked into. Kbuild writes foo.mod beside each
 * module, listing its objects, which also covers multi-file modules.
 */
export function moduleTarget(objDir: string, rel: string): string | undefined {
  const obj = objectTarget(rel);
  if (!obj) return undefined;
  // A composite module's Makefile may sit above the file's own directory.
  for (let dir = path.dirname(obj); dir !== '.'; dir = path.dirname(dir)) {
    let names: string[];
    try {
      names = fs.readdirSync(path.join(objDir, dir)).filter(n => n.endsWith('.mod'));
    } catch {
      continue;
    }
    for (const n of names) {
      const objects = fs.readFileSync(path.join(objDir, dir, n), 'utf8').split(/\s+/);
      if (objects.includes(obj)) return path.join(dir, n.replace(/\.mod$/, '.ko'));
    }
  }
  return undefined;
}

/** Kernel module name as used by rmmod and /sys/module. */
export function moduleName(ko: string): string {
  return path.basename(ko, '.ko').replace(/-/g, '_');
}
