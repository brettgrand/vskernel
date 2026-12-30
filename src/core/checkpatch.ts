export interface Finding {
  line: number; // 1-based
  severity: 'ERROR' | 'WARNING' | 'CHECK';
  type: string;
  message: string;
}

export function checkpatchArgs(tree: string, file: string, extra: string[] = []): string[] {
  return [`${tree}/scripts/checkpatch.pl`, `--root=${tree}`, '--terse', '--show-types',
    '--no-summary', '--color=never', ...extra, '--file', file];
}

/** Parse `--terse --show-types` output: "path:12: WARNING:TYPE: message". */
export function parseCheckpatch(output: string): Finding[] {
  const findings: Finding[] = [];
  for (const l of output.split('\n')) {
    const m = /^.*?:(\d+): (ERROR|WARNING|CHECK):([A-Z0-9_]+): (.*)$/.exec(l);
    if (m) {
      findings.push({ line: Math.max(1, +m[1]), severity: m[2] as Finding['severity'], type: m[3], message: m[4] });
    }
  }
  return findings;
}
