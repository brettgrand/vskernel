import * as fs from 'node:fs';
import * as path from 'node:path';

export interface CompilerMessage {
  file: string; // absolute
  line: number; // 1-based
  column: number; // 1-based
  severity: 'error' | 'warning';
  message: string;
}

/** Parse one line of GCC or Clang output. Relative paths are looked up in `dirs`, in order. */
export function parseCompilerLine(line: string, dirs: string[]): CompilerMessage | undefined {
  const m = /^([^\s:][^:]*):(\d+):(\d+): (?:fatal )?(error|warning): (.*)$/.exec(line.trimEnd());
  if (!m) return undefined;
  const candidates = dirs.map(d => path.resolve(d, m[1]));
  return {
    file: candidates.find(f => fs.existsSync(f)) ?? candidates[0],
    line: +m[2], column: +m[3], severity: m[4] as CompilerMessage['severity'], message: m[5],
  };
}
