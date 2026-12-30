import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { KconfigSession, KconfigUpdate } from './core/kconfig';
import { BuildConfig } from './core/make';

export const VIEW_TYPE = 'vskernel.kconfig';

class ConfigDocument implements vscode.CustomDocument {
  /** Modification time of .config when last read or written, to notice outside changes. */
  mtime = 0;
  dirty = false;
  /** Text being typed that has not been applied yet. */
  draft?: { id: number; value: string };
  readonly panels = new Set<vscode.WebviewPanel>();
  /** Option to show once the page has loaded. */
  reveal?: string;

  constructor(readonly uri: vscode.Uri, readonly config: BuildConfig, readonly session: KconfigSession) {
    this.touch();
    // Polling also works outside the workspace and when the file is replaced.
    fs.watchFile(uri.fsPath, { interval: 1000 }, this.onDiskChange);
  }

  /** Follow changes made by builds or other tools, unless that would lose edits. */
  private readonly onDiskChange = () => {
    if (!this.dirty && this.diskTime() && this.diskTime() !== this.mtime) this.reload().catch(() => { /* Retried on the next change. */ });
  };

  async reload() {
    this.touch();
    const { states } = await this.session.load();
    this.dirty = false;
    this.draft = undefined;
    this.post({ type: 'update', states });
  }

  diskTime(): number {
    return fs.statSync(this.uri.fsPath, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  }

  touch() { this.mtime = this.diskTime(); }

  post(message: unknown) { this.panels.forEach(p => void p.webview.postMessage(message)); }

  dispose() {
    fs.unwatchFile(this.uri.fsPath, this.onDiskChange);
    this.session.dispose();
  }
}

/** Edits .config with the kernel's own rules. See helper/kconfig.c. */
export class KconfigEditor implements vscode.CustomEditorProvider<ConfigDocument> {
  private readonly changes = new vscode.EventEmitter<vscode.CustomDocumentContentChangeEvent<ConfigDocument>>();
  readonly onDidChangeCustomDocument = this.changes.event;
  private readonly documents = new Set<ConfigDocument>();
  private pendingReveal?: string;

  constructor(private readonly extension: vscode.Uri, private readonly configFor: (dotConfig: string) => BuildConfig) {}

  /** Open the editor for a build, optionally at an option such as "USB". */
  async open(c: BuildConfig, option?: string) {
    const uri = vscode.Uri.file(path.join(c.objDir, '.config'));
    const doc = [...this.documents].find(d => d.uri.fsPath === uri.fsPath);
    if (!doc) this.pendingReveal = option;
    await vscode.commands.executeCommand('vscode.openWith', uri, VIEW_TYPE);
    if (doc && option) doc.post({ type: 'reveal', name: option });
  }

  async openCustomDocument(uri: vscode.Uri, context: vscode.CustomDocumentOpenContext): Promise<ConfigDocument> {
    const config = this.configFor(uri.fsPath);
    const session = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: 'Reading kernel configuration' },
      () => KconfigSession.start(config, vscode.Uri.joinPath(this.extension, 'helper', 'kconfig.c').fsPath));
    const doc = new ConfigDocument(uri, config, session);
    if (context.backupId) {
      await session.load(vscode.Uri.parse(context.backupId).fsPath);
      doc.dirty = true;
    }
    doc.reveal = this.pendingReveal;
    this.pendingReveal = undefined;
    this.documents.add(doc);
    return doc;
  }

  resolveCustomEditor(doc: ConfigDocument, panel: vscode.WebviewPanel) {
    const media = vscode.Uri.joinPath(this.extension, 'media');
    doc.panels.add(panel);
    panel.onDidDispose(() => {
      doc.panels.delete(panel);
      if (!doc.panels.size) this.documents.delete(doc);
    });
    panel.webview.options = { enableScripts: true, localResourceRoots: [media] };
    panel.webview.onDidReceiveMessage(m => this.receive(doc, panel, m).catch(e =>
      panel.webview.postMessage({ type: 'error', message: e instanceof Error ? e.message : String(e) })));

    const nonce = crypto.randomBytes(16).toString('hex');
    const asset = (f: string) => panel.webview.asWebviewUri(vscode.Uri.joinPath(media, f));
    panel.webview.html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${panel.webview.cspSource}; script-src 'nonce-${nonce}'">
<link rel="stylesheet" href="${asset('kconfig.css')}"><title>Kernel Configuration</title></head>
<body>
<header>
  <input id="search" type="search" placeholder="Search options, such as e1000 or USB serial" aria-label="Search options">
  <label><input id="all" type="checkbox"> Show unavailable</label>
</header>
<main>
  <nav id="menus" role="tree" aria-label="Menus"></nav>
  <div id="right">
    <div id="crumbs"></div>
    <div id="options" role="list" aria-label="Options"></div>
    <div id="error" role="alert"></div>
    <section id="details" aria-label="Details"><p class="dim">Select an option to see its help and dependencies.</p></section>
  </div>
</main>
<script nonce="${nonce}" src="${asset('kconfig.js')}"></script>
</body></html>`;
  }

  private async receive(doc: ConfigDocument, panel: vscode.WebviewPanel, m: any) {
    switch (m.type) {
      case 'ready':
        await panel.webview.postMessage({ type: 'init', nodes: doc.session.nodes, states: doc.session.states, reveal: doc.reveal });
        doc.reveal = undefined;
        break;
      case 'set':
        doc.draft = undefined;
        await this.set(doc, m.id, m.value);
        break;
      case 'draft':
        // Counts as a change right away, so that saving is possible and applies it.
        doc.draft = { id: m.id, value: m.value };
        doc.dirty = true;
        this.changes.fire({ document: doc });
        break;
      case 'info':
        await panel.webview.postMessage({ type: 'info', id: m.id, info: await doc.session.info(m.id) });
        break;
      case 'source': {
        const file = path.resolve(doc.config.tree, m.file);
        const at = new vscode.Position(Math.max(0, m.line - 1), 0);
        await vscode.window.showTextDocument(vscode.Uri.file(file),
          { selection: new vscode.Range(at, at), viewColumn: vscode.ViewColumn.Beside });
        break;
      }
    }
  }

  private async set(doc: ConfigDocument, id: number, value: string) {
    try {
      this.changed(doc, await doc.session.set(id, value));
    } catch (e) {
      // Put the control back to the real value.
      doc.post({ type: 'update', states: [doc.session.states[id]] });
      const { range } = await doc.session.info(id);
      throw range ? new Error(`Enter a value from ${range.join(' to ')}.`) : e;
    }
  }

  private changed(doc: ConfigDocument, u: KconfigUpdate) {
    doc.post({ type: 'update', states: u.states });
    if (u.changed) {
      doc.dirty = true;
      this.changes.fire({ document: doc });
    }
  }

  async saveCustomDocument(doc: ConfigDocument) {
    if (doc.diskTime() !== doc.mtime) {
      const pick = await vscode.window.showWarningMessage('.config was changed by another program since it was opened here.',
        { modal: true, detail: 'Overwriting discards those changes. To keep them, cancel and run File: Revert File.' }, 'Overwrite');
      if (!pick) throw new vscode.CancellationError();
    }
    if (doc.draft) {
      const { id, value } = doc.draft;
      doc.draft = undefined;
      try {
        await this.set(doc, id, value);
      } catch (e) {
        doc.post({ type: 'error', message: `Not saved. ${(e as Error).message}` });
        throw e;
      }
    }
    const { states } = await doc.session.save();
    doc.touch();
    doc.dirty = false;
    doc.post({ type: 'update', states });
  }

  async saveCustomDocumentAs(doc: ConfigDocument, destination: vscode.Uri) {
    await doc.session.backup(destination.fsPath);
  }

  async revertCustomDocument(doc: ConfigDocument) {
    await doc.reload();
  }

  async backupCustomDocument(doc: ConfigDocument, context: vscode.CustomDocumentBackupContext) {
    fs.mkdirSync(path.dirname(context.destination.fsPath), { recursive: true });
    await doc.session.backup(context.destination.fsPath);
    return { id: context.destination.toString(), delete: () => fs.rmSync(context.destination.fsPath, { force: true }) };
  }
}
