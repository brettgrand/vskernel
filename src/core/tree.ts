import * as fs from 'node:fs';
import * as path from 'node:path';

export function isKernelTree(dir: string): boolean {
  return ['Kbuild', 'MAINTAINERS', 'scripts/checkpatch.pl', 'Makefile']
    .every(f => fs.existsSync(path.join(dir, f)));
}

/** Walk up from `start` to the enclosing kernel tree, if any. */
export function findTree(start: string): string | undefined {
  for (let dir = path.resolve(start); ; dir = path.dirname(dir)) {
    if (isKernelTree(dir)) return dir;
    if (dir === path.dirname(dir)) return undefined;
  }
}

/** Version from the top-level Makefile, e.g. "7.4.0" or "7.4.0-rc1". */
export function sourceVersion(makefile: string): string | undefined {
  const get = (k: string) => new RegExp(`^${k} *= *(.*)$`, 'm').exec(makefile)?.[1].trim();
  const v = get('VERSION');
  if (!v) return undefined;
  return `${v}.${get('PATCHLEVEL') ?? 0}.${get('SUBLEVEL') || 0}${get('EXTRAVERSION') ?? ''}`;
}

export function builtRelease(objDir: string): string | undefined {
  try {
    return fs.readFileSync(path.join(objDir, 'include/config/kernel.release'), 'utf8').trim();
  } catch {
    return undefined;
  }
}

/** Describes a build made from a different kernel version than the source, else undefined. */
export function staleBuild(tree: string, objDir: string): string | undefined {
  const src = treeVersion(tree);
  const built = builtRelease(objDir);
  if (!src || !built) return undefined;
  const matches = built.startsWith(src) && !/^\d/.test(built.slice(src.length));
  return matches ? undefined : `The built kernel is ${built}, but the source is ${src}. Rebuild first.`;
}

/** Trees at, above, or directly inside each of `dirs`. */
export function discoverTrees(dirs: string[]): string[] {
  const found = new Set<string>();
  for (const dir of dirs) {
    const tree = findTree(dir);
    if (tree) {
      found.add(tree);
      continue;
    }
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch { /* Unreadable folders have no trees to offer. */ }
    for (const e of entries) {
      const child = path.join(dir, e.name);
      if (!e.isFile() && isKernelTree(child)) found.add(child);
    }
  }
  return [...found];
}

export function treeVersion(tree: string): string | undefined {
  return sourceVersion(fs.readFileSync(path.join(tree, 'Makefile'), 'utf8'));
}

/** The other tree that `objDir` was built from, if it is not `tree`. */
export function foreignObjDir(tree: string, objDir: string): string | undefined {
  try {
    const source = fs.realpathSync(path.join(objDir, 'source')); // Symlink made by O= builds.
    return source === fs.realpathSync(tree) ? undefined : source;
  } catch {
    return undefined;
  }
}
