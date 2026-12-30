import { execFile } from 'node:child_process';
import * as path from 'node:path';

/** Where a Kconfig option is defined. `name` has no CONFIG_ prefix. */
export function findOption(tree: string, name: string): Promise<{ file: string; line: number }[]> {
  if (!/^\w+$/.test(name)) return Promise.resolve([]);
  return new Promise(resolve => execFile('grep',
    ['-rnE', '--include=Kconfig*', `^[[:space:]]*(menu)?config[[:space:]]+${name}[[:space:]]*(#.*)?$`, '.'],
    { cwd: tree, maxBuffer: 4 << 20 },
    // grep exits 1 when nothing matches, and 2 for unreadable files; use what it found.
    (_, stdout) => resolve(stdout.split('\n').flatMap(l => {
      const m = /^(.*?):(\d+):/.exec(l);
      // The parser's own test cases define options too.
      return m && !m[1].startsWith('./scripts/kconfig/tests/') ? [{ file: path.join(tree, m[1]), line: +m[2] }] : [];
    }))));
}
