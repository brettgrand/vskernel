import * as fs from 'node:fs';
import * as path from 'node:path';
import { configId, editorHeader, FileLists } from './files';
import { BuildConfig } from './make';

const output = (c: BuildConfig) => path.join(c.tree, 'compile_commands.json');
const stampFile = (c: BuildConfig) => path.join(c.objDir, '.vskernel', 'commands.json');

/** What compile_commands.json was last found to be right for. */
interface Stamp { config: string; at: number }

/** Write compile_commands.json, unless it is the same already. Returns whether it changed. */
export function writeCompileCommands(text: string, c: BuildConfig, config: string, at: number): boolean {
  const out = output(c);
  const same = fs.existsSync(out) && fs.readFileSync(out, 'utf8') === text;
  if (!same) {
    // Replaced in one step, so that nothing reads half of it.
    fs.writeFileSync(`${out}.tmp`, text);
    fs.renameSync(`${out}.tmp`, out);
  }
  fs.writeFileSync(stampFile(c), JSON.stringify({ config: configId(c, config), at } satisfies Stamp));
  return !same;
}

/** Whether compile_commands.json was made here for this build, as opposed to by another tool or not at all. */
export function navigates(c: BuildConfig): boolean {
  try {
    const file = fs.openSync(output(c), 'r');
    try {
      const start = Buffer.alloc(1 << 16);
      return start.toString('utf8', 0, fs.readSync(file, start)).includes(` -include ${editorHeader(c)} `);
    } finally {
      fs.closeSync(file);
    }
  } catch {
    return false;
  }
}

/**
 * Bring compile_commands.json and the generated headers it refers to in line
 * with the saved `config`. Returns whether compile_commands.json changed.
 */
export async function updateNavigation(c: BuildConfig, config: string, lists: FileLists, signal: AbortSignal): Promise<boolean> {
  let stamp: Stamp | undefined;
  try {
    stamp = JSON.parse(fs.readFileSync(stampFile(c), 'utf8'));
  } catch { /* Not checked yet. */ }
  let changed = false;
  if (stamp?.config !== configId(c, config) || stamp.at < (lists.time(config) ?? 0)) {
    const { commands } = await lists.get(config, signal, false, true);
    changed = writeCompileCommands(commands!, c, config, lists.time(config) ?? 0);
  }
  await lists.prepare(config, signal);
  return changed;
}
