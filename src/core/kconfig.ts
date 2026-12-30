import { ChildProcess, execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { BuildConfig, makeArgs } from './make';

const run = promisify(execFile);

export interface KconfigNode {
  parent: number;
  kind: 'menu' | 'choice' | 'comment' | 'config' | 'if';
  prompt: string;
  name?: string;
  type?: string;
  /** Member of a choice, of which one is picked. */
  radio?: boolean;
  submenu?: boolean;
}

/** [node id, value, visible, allowed values as bits: 1 = n, 2 = m, 4 = y] */
export type KconfigState = [number, string, number, number];

export interface KconfigUpdate {
  /** Whether there are unsaved changes. Not meaningful after `load`: Kconfig sets it needlessly on a second read. */
  changed: boolean;
  states: KconfigState[];
}

export interface KconfigInfo {
  help: string;
  file: string;
  line: number;
  /** Conditions that must all hold for the option to be available. */
  depends: [text: string, value: string][];
  selectedBy: [text: string, value: string][];
  selects: string[];
  implies: string[];
  range?: [string, string];
}

/** Objects every Kconfig front end links with; see scripts/kconfig/Makefile. */
const OBJECTS = ['confdata', 'expr', 'lexer.lex', 'menu', 'parser.tab', 'preprocess', 'symbol', 'util'];

/** Build the helper for one tree. Everything is written under objDir. */
async function buildHelper(c: BuildConfig, source: string) {
  const serial = makeArgs({ ...c, jobs: 1 });
  await run('make', [...serial, 'build_config'], { cwd: c.tree, maxBuffer: 16 << 20 });
  const dir = path.join(c.objDir, '.vskernel');
  fs.mkdirSync(dir, { recursive: true });
  const src = path.join(c.tree, 'scripts/kconfig');
  const obj = path.join(c.objDir, 'scripts/kconfig');
  const hasFilename = /struct menu \{[^}]*const char \*filename;/.test(fs.readFileSync(path.join(src, 'expr.h'), 'utf8'));
  await run(c.llvm ? 'clang' : 'cc', ['-O2', '-D_GNU_SOURCE', ...(hasFilename ? ['-DHAVE_FILENAME'] : []),
    '-I', src, '-I', path.join(c.tree, 'scripts/include'), source,
    ...OBJECTS.map(o => path.join(obj, `${o}.o`)).filter(o => fs.existsSync(o)), '-o', path.join(dir, 'kconfig')]);
}

/** A running helper: one configuration being edited. */
export class KconfigSession {
  readonly nodes: KconfigNode[] = [];
  readonly states: KconfigState[] = [];
  changed = false;
  private waiting: { resolve(reply: any): void; reject(e: Error): void }[] = [];
  private failure?: Error;

  private constructor(private readonly child: ChildProcess) {}

  static async start(c: BuildConfig, helperSource: string): Promise<KconfigSession> {
    await buildHelper(c, helperSource);
    // Running under the kernel's Makefile supplies the environment that Kconfig
    // files read. "config" runs scripts/kconfig/$(config-prog), so point that here.
    const child = spawn('make', [...makeArgs({ ...c, jobs: 1 }), '--no-print-directory',
      'config-prog=../../.vskernel/kconfig', 'config'], { cwd: c.tree, stdio: ['pipe', 'pipe', 'pipe'] });
    const s = new KconfigSession(child);
    let errors = '';
    child.stderr!.setEncoding('utf8').on('data', (t: string) => { errors = (errors + t).slice(-4000); });
    child.stdin!.on('error', () => { /* Reported by 'close'. */ });
    createInterface({ input: child.stdout! }).on('line', l => {
      if (l.startsWith('@')) s.waiting.shift()?.resolve(JSON.parse(l.slice(1)));
    });
    const stop = (e: Error) => {
      s.failure = e;
      s.waiting.splice(0).forEach(w => w.reject(e));
    };
    child.on('error', stop);
    child.on('close', () => stop(new Error(`The Kconfig helper stopped. ${errors.trim()}`)));
    const first = await s.reply();
    s.nodes.push(...first.nodes);
    s.apply(first);
    return s;
  }

  private reply(): Promise<any> {
    return this.failure ? Promise.reject(this.failure)
      : new Promise((resolve, reject) => this.waiting.push({ resolve, reject }));
  }

  private async request(line: string): Promise<any> {
    if (/[\r\n]/.test(line)) throw new Error('Values cannot contain line breaks.');
    const reply = this.reply();
    this.child.stdin!.write(`${line}\n`);
    const r = await reply;
    if (r.error) throw new Error(r.error);
    return r;
  }

  private apply(u: KconfigUpdate): KconfigUpdate {
    this.changed = u.changed;
    for (const st of u.states) this.states[st[0]] = st;
    return u;
  }

  async set(id: number, value: string): Promise<KconfigUpdate> { return this.apply(await this.request(`set ${id} ${value}`)); }
  async save(): Promise<KconfigUpdate> { return this.apply(await this.request('save')); }
  async load(file?: string): Promise<KconfigUpdate> { return this.apply(await this.request(file ? `load ${file}` : 'load')); }
  async backup(file: string): Promise<void> { await this.request(`backup ${file}`); }
  info(id: number): Promise<KconfigInfo> { return this.request(`info ${id}`); }

  dispose() { this.child.stdin!.end(); }
}
