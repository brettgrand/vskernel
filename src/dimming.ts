import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { configId, FileKind, FileLists, leftOut } from './core/files';
import { BuildConfig } from './core/make';
import { navigates, updateNavigation } from './core/navigation';

const DIMMED: vscode.FileDecoration = {
  color: new vscode.ThemeColor('vskernel.unusedFileForeground'),
  tooltip: 'Not used by the current kernel config',
};

/** What is kept between sessions, because working it out takes a while. */
interface Saved { config: string; at: number; kinds: [string, FileKind][]; used: string[] }

/**
 * Dims source files, and folders of them, that the current config leaves out.
 * Also keeps code navigation up to date, once it has been set up.
 */
export class Dimming implements vscode.FileDecorationProvider, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<undefined>();
  readonly onDidChangeFileDecorations = this.changed.event;
  private build?: BuildConfig;
  private key = '';
  private dim = true;
  private out = new Set<string>();
  private running?: AbortController;
  private timer?: NodeJS.Timeout;
  private watched: string[] = [];

  constructor(private readonly log: vscode.LogOutputChannel) {}

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (!this.out.size || !this.build || uri.scheme !== 'file' || !uri.fsPath.startsWith(this.build.tree + path.sep)) return undefined;
    return this.out.has(uri.fsPath.slice(this.build.tree.length + 1)) ? DIMMED : undefined;
  }

  /** Follow this build from now on, or none. */
  use(build: BuildConfig | undefined, dim: boolean) {
    const key = build ? JSON.stringify([build, dim]) : '';
    if (key === this.key) return;
    this.key = key;
    this.build = build;
    this.dim = dim;
    this.unwatch();
    this.show(new Set());
    if (!build) {
      this.running?.abort();
      return;
    }
    this.watch(path.join(build.objDir, '.config'));
    // Git rewrites its index whenever it changes files, such as when switching branches.
    execFile('git', ['rev-parse', '--git-path', 'index'], { cwd: build.tree }, (e, stdout) => {
      if (!e && key === this.key) this.watch(path.resolve(build.tree, stdout.trim()));
    });
    this.refresh();
  }

  /** Check again soon. Cheap if nothing has changed. */
  refresh = () => {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.update(), 1500);
  };

  private async update() {
    const c = this.build;
    if (!c) return;
    this.running?.abort();
    const { signal } = this.running = new AbortController();
    const config = await fs.promises.readFile(path.join(c.objDir, '.config'), 'utf8').catch(() => undefined);
    if (signal.aborted) return;
    if (config === undefined) {
      this.show(new Set());
      return;
    }
    const lists = FileLists.for(c);
    try {
      if (this.dim) await this.updateDimming(c, config, lists, signal);
    } catch (e) {
      if (signal.aborted) return;
      // An outdated answer would mislead.
      this.show(new Set());
      this.log.warn(`Could not work out which files the config leaves out: ${(e as Error).message}`);
    }
    try {
      if (navigates(c) && !signal.aborted && await updateNavigation(c, config, lists, signal)) this.log.info('Updated compile_commands.json');
    } catch (e) {
      if (!signal.aborted) this.log.warn(`Could not update compile_commands.json: ${(e as Error).message}`);
    }
  }

  private async updateDimming(c: BuildConfig, config: string, lists: FileLists, signal: AbortSignal) {
    const file = path.join(c.objDir, '.vskernel', 'used.json');
    const id = configId(c, config);
    const saved = await this.load(file);
    if (saved?.config === id) lists.restore(config, saved.at, { kinds: new Map(saved.kinds), used: new Set(saved.used) });
    const work = () => lists.get(config, signal, false);
    const { kinds, used } = await (lists.time(config) !== undefined ? work()
      : vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Finding files the kernel config leaves out' }, work));
    const sources = await lists.sources(signal);
    if (signal.aborted) return;
    const at = lists.time(config);
    if (at !== undefined && (saved?.config !== id || saved.at !== at)) {
      await fs.promises.writeFile(file, JSON.stringify({ config: id, at, kinds: [...kinds], used: [...used] } satisfies Saved));
    }
    if (signal.aborted) return;
    this.show(leftOut(sources, used));
    this.log.info(`Dimmed what ${c.objDir}/.config leaves out (${this.out.size} files and folders)`);
  }

  private async load(file: string): Promise<Saved | undefined> {
    try {
      return JSON.parse(await fs.promises.readFile(file, 'utf8'));
    } catch {
      return undefined;
    }
  }

  private show(out: Set<string>) {
    if (out.size === this.out.size && [...out].every(f => this.out.has(f))) return;
    this.out = out;
    this.changed.fire(undefined);
  }

  private watch(file: string) {
    // Polling also works outside the workspace and when the file is replaced.
    fs.watchFile(file, { interval: 2000 }, this.refresh);
    this.watched.push(file);
  }

  private unwatch() { this.watched.splice(0).forEach(f => fs.unwatchFile(f, this.refresh)); }

  dispose() {
    clearTimeout(this.timer);
    this.running?.abort();
    this.unwatch();
    this.changed.dispose();
  }
}
