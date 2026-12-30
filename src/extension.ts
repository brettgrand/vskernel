import { execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { checkpatchArgs, parseCheckpatch } from './core/checkpatch';
import { gdbConfig } from './core/debug';
import { CompilerMessage, parseCompilerLine } from './core/gcc';
import { findOption } from './core/options';
import { BuildConfig, makeArgs, moduleTarget, objectTarget, relativeToTree } from './core/make';
import { SshTarget, Target, VNG_GDB, VngTarget, sshDeployKernel, sshReloadModule, vngArgs, vngReloadModule } from './core/target';
import { builtRelease, discoverTrees, findTree, foreignObjDir, isKernelTree, staleBuild, treeVersion } from './core/tree';
import { KconfigEditor, VIEW_TYPE } from './kconfigEditor';

const DEFAULT_TARGET: Target = { type: 'vng', name: 'Local VM' };

let state: vscode.Memento;
let diagnostics: vscode.DiagnosticCollection;
let log: vscode.LogOutputChannel;
let compilerDiagnostics: vscode.DiagnosticCollection;
let kconfigEditor: KconfigEditor;
let treeStatus: vscode.StatusBarItem;
let targetStatus: vscode.StatusBarItem;
/** The running VM. There is only one, because vng's debug port is fixed. */
let vm: { terminal: vscode.Terminal; target: string; objDir: string } | undefined;

/** A problem to show the user, as opposed to a bug. */
class UserError extends Error {}

/** Settings for the current tree, so each folder of a workspace can have its own. */
const settings = (tree = currentTree()) => {
  return vscode.workspace.getConfiguration('vskernel', tree ? vscode.Uri.file(tree) : null);
};

function workspaceTrees(): string[] {
  return discoverTrees((vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath));
}

/** The tree the user selected, else the only one in the workspace, else the open file's. */
function currentTree(): string | undefined {
  const selected = state.get<string>('tree');
  if (selected && isKernelTree(selected)) return selected;
  const trees = workspaceTrees();
  if (trees.length) return trees.length === 1 ? trees[0] : undefined;
  const doc = vscode.window.activeTextEditor?.document;
  return doc?.uri.scheme === 'file' ? findTree(path.dirname(doc.uri.fsPath)) : undefined;
}

/** Ask for a tree. Returns undefined if the user cancels. */
async function selectTree(): Promise<string | undefined> {
  const items: (vscode.QuickPickItem & { tree?: string })[] = workspaceTrees().map(tree => (
    { label: path.basename(tree), description: `${treeVersion(tree) ?? ''}  ${tree}`, tree }));
  let tree: string | undefined;
  if (items.length) {
    const pick = await vscode.window.showQuickPick([...items, { label: '$(folder-opened) Browse...' }],
      { placeHolder: 'Which kernel tree?', ignoreFocusOut: true });
    if (!pick) return undefined;
    tree = pick.tree;
  }
  if (!tree) {
    const folder = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, openLabel: 'Use Kernel Tree' });
    if (!folder) return undefined;
    tree = findTree(folder[0].fsPath);
    if (!tree) throw new UserError(`${folder[0].fsPath} is not a Linux kernel source tree.`);
  }
  await useTree(tree);
  return tree;
}

async function useTree(tree: string) {
  await state.update('tree', tree);
  log.info(`Using kernel tree ${tree}`);
  refreshStatus();
  if (!vscode.workspace.getWorkspaceFolder(vscode.Uri.file(tree))) {
    // Not awaited: the tree is usable without opening it.
    void vscode.window.showInformationMessage(`Using ${tree}. Open it to browse its files?`, 'Open Folder')
      .then(pick => pick && vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(tree)));
  }
}

/** Thrown when the user dismisses a prompt that a command depends on. */
class Cancelled extends Error {}

async function buildConfig(): Promise<BuildConfig> {
  const tree = currentTree() ?? await selectTree();
  if (!tree) throw new Cancelled();
  return configFor(tree);
}

/** Settings for building `tree`, into `buildDir` if given. */
function configFor(tree: string, buildDir?: string): BuildConfig {
  const s = settings(tree);
  const objDir = buildDir ?? s.get<string>('buildDir', '').replace(/^~(?=\/)/, os.homedir());
  if (objDir && !path.isAbsolute(objDir)) throw new UserError('vskernel.buildDir must be an absolute path.');
  const foreign = objDir && foreignObjDir(tree, objDir);
  if (foreign) throw new UserError(`${objDir} holds a build of ${foreign}. Set a different vskernel.buildDir for ${tree}.`);
  return {
    tree,
    objDir: objDir || tree,
    arch: s.get<string>('arch') || undefined,
    crossCompile: s.get<string>('crossCompile') || undefined,
    llvm: s.get<boolean>('llvm'),
    jobs: s.get<number>('jobs') || os.cpus().length,
    extraArgs: s.get<string[]>('makeArgs', []),
  };
}

function targets(): Target[] {
  const list = settings().get<Target[]>('targets', []);
  return list.length ? list : [DEFAULT_TARGET];
}

function currentTarget(): Target {
  const all = targets();
  return all.find(t => t.name === state.get('target')) ?? all[0];
}

function refreshStatus() {
  const tree = currentTree();
  const several = !tree && workspaceTrees().length > 1;
  if (!tree && !several) {
    treeStatus.hide();
    targetStatus.hide();
    return;
  }
  treeStatus.text = tree ? `$(repo) ${path.basename(tree)} ${treeVersion(tree) ?? ''}` : '$(repo) Select Kernel Tree';
  treeStatus.tooltip = tree ? `Kernel tree: ${tree}` : 'Several kernel trees are open';
  treeStatus.show();
  targetStatus.show();
  const t = currentTarget();
  targetStatus.text = `$(${t.type === 'vng' ? 'vm' : 'circuit-board'}) ${t.name}`;
}

/** Run a program as a task, resolving to whether it succeeded. */
async function runTask(c: BuildConfig, name: string, cmd: string, args: string[]): Promise<boolean> {
  const task = new vscode.Task({ type: 'vskernel', name }, vscode.TaskScope.Workspace, name, 'vskernel',
    new vscode.ProcessExecution(cmd, args, { cwd: c.tree }));
  task.presentationOptions = { clear: true, panel: vscode.TaskPanelKind.Dedicated };
  return new Promise((resolve, reject) => {
    let execution: vscode.TaskExecution | undefined;
    const subs = [
      vscode.tasks.onDidEndTaskProcess(e => { if (e.execution === execution) done(e.exitCode === 0); }),
      // Covers tasks that never start a process, such as a missing program.
      vscode.tasks.onDidEndTask(e => { if (e.execution === execution) setTimeout(() => done(false), 500); }),
    ];
    const done = (ok: boolean) => { subs.forEach(s => s.dispose()); resolve(ok); };
    vscode.tasks.executeTask(task).then(e => { execution = e; }, reject);
  });
}

/** Run make in a task terminal, turning compiler messages into diagnostics. */
async function runMake(c: BuildConfig, name: string, targets: string[]): Promise<boolean> {
  const found = new Map<string, CompilerMessage>();
  const publish = () => {
    const byFile = new Map<string, vscode.Diagnostic[]>();
    for (const m of found.values()) {
      const start = new vscode.Position(Math.max(0, m.line - 1), Math.max(0, m.column - 1));
      const d = new vscode.Diagnostic(new vscode.Range(start, start), m.message,
        m.severity === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning);
      d.source = 'gcc';
      byFile.set(m.file, [...(byFile.get(m.file) ?? []), d]);
    }
    compilerDiagnostics.clear();
    byFile.forEach((ds, file) => compilerDiagnostics.set(vscode.Uri.file(file), ds));
  };
  return new Promise((resolve, reject) => {
    const execution = new vscode.CustomExecution(async () => {
      const write = new vscode.EventEmitter<string>();
      const close = new vscode.EventEmitter<number>();
      let child: ReturnType<typeof spawn> | undefined;
      return {
        onDidWrite: write.event,
        onDidClose: close.event,
        open() {
          const args = makeArgs(c, targets);
          write.fire(`make ${args.join(' ')}\r\n`);
          // Its own process group, so that cancelling also stops the compilers.
          child = spawn('make', args, { cwd: c.tree, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
          for (const stream of [child.stdout!, child.stderr!]) {
            let partial = '';
            stream.setEncoding('utf8').on('data', (text: string) => {
              write.fire(text.replace(/\r?\n/g, '\r\n'));
              const lines = (partial + text).split('\n');
              partial = lines.pop()!;
              for (const line of lines) {
                const m = parseCompilerLine(line, [c.objDir, c.tree]);
                if (m) found.set(line, m);
              }
            });
          }
          const finish = (code: number) => { child = undefined; publish(); close.fire(code); resolve(code === 0); };
          child.once('error', e => { write.fire(`${e.message}\r\n`); finish(127); });
          child.once('close', code => finish(code ?? 1));
        },
        close() {
          if (child?.pid) process.kill(-child.pid, 'SIGTERM');
        },
      };
    });
    const task = new vscode.Task({ type: 'vskernel', name }, vscode.TaskScope.Workspace, name, 'vskernel', execution);
    task.presentationOptions = { clear: true, panel: vscode.TaskPanelKind.Dedicated };
    vscode.tasks.executeTask(task).then(undefined, reject);
  });
}

/** Make sure a fresh tree has a .config, asking how to create one. */
async function ensureConfig(c: BuildConfig) {
  if (fs.existsSync(path.join(c.objDir, '.config'))) return;
  const vmConfig = 'Small VM Config';
  const pick = await vscode.window.showInformationMessage(`${c.objDir} has no .config yet. Create one?`,
    ...(c.arch ? [] : [vmConfig]), 'Default Config', 'menuconfig');
  if (!pick) throw new Cancelled();
  if (pick === 'menuconfig') {
    await menuconfig();
    throw new Cancelled();
  }
  if (pick === vmConfig) await createVmConfig(c);
  else if (!await runMake(c, 'Create config', ['defconfig'])) throw new UserError('Could not create .config.');
}

async function createVmConfig(c: BuildConfig) {
  fs.mkdirSync(c.objDir, { recursive: true });
  const items = ['CONFIG_DEBUG_INFO_DWARF_TOOLCHAIN_DEFAULT=y', 'CONFIG_GDB_SCRIPTS=y'];
  const ok = await runTask(c, 'Create VM config', 'vng', ['--kconfig', ...items.flatMap(i => ['--configitem', i]),
    ...(c.objDir !== c.tree ? [`O=${c.objDir}`] : []), ...(c.llvm ? ['LLVM=1'] : [])]);
  if (!ok) throw new UserError('Could not create .config.');
}

async function make(c: BuildConfig, name: string, targets: string[]) {
  await vscode.workspace.saveAll(false);
  await ensureConfig(c);
  if (!await runMake(c, name, targets)) throw new UserError(`${name} failed.`);
}

function activeSource(c: BuildConfig): string {
  const file = vscode.window.activeTextEditor?.document.uri.fsPath;
  const rel = file && relativeToTree(c.tree, file);
  if (!rel || !objectTarget(rel)) throw new UserError('Open a .c or .S file from the kernel tree first.');
  return rel;
}

async function build() {
  await make(await buildConfig(), 'Build kernel', []);
}

async function buildFile() {
  const c = await buildConfig();
  const rel = activeSource(c);
  await make(c, `Build ${path.basename(rel)}`, [objectTarget(rel)!]);
}

async function compileCommands() {
  const c = await buildConfig();
  const out = path.join(c.tree, 'compile_commands.json');
  const ok = await runTask(c, 'Generate compile_commands.json', 'python3',
    ['scripts/clang-tools/gen_compile_commands.py', '-d', c.objDir, '-o', out]);
  if (!ok) throw new UserError('Could not generate compile_commands.json. Build the kernel first.');
  const cpp = vscode.workspace.getConfiguration('C_Cpp');
  if (vscode.extensions.getExtension('ms-vscode.cpptools') && !cpp.get<string>('default.compileCommands')) {
    const pick = await vscode.window.showInformationMessage(
      'Use compile_commands.json for C/C++ IntelliSense in this workspace?', 'Use It');
    if (pick) await cpp.update('default.compileCommands', out, vscode.ConfigurationTarget.Workspace);
  }
}

async function checkpatch(doc: vscode.TextDocument) {
  const c = await buildConfig();
  const output = await new Promise<string>((resolve, reject) =>
    execFile('perl', checkpatchArgs(c.tree, doc.uri.fsPath, settings().get<string[]>('checkpatch.args', [])),
      { cwd: c.tree, maxBuffer: 32 << 20 },
      // checkpatch exits 1 when it has findings.
      (err, stdout, stderr) => err && err.code !== 1 ? reject(new UserError(`checkpatch failed: ${stderr || err.message}`)) : resolve(stdout)));
  diagnostics.set(doc.uri, parseCheckpatch(output).map(f => {
    const line = doc.lineAt(Math.min(f.line, doc.lineCount) - 1);
    const range = new vscode.Range(line.lineNumber, line.firstNonWhitespaceCharacterIndex, line.lineNumber, line.text.length);
    const d = new vscode.Diagnostic(range, f.message, f.severity === 'ERROR' ? vscode.DiagnosticSeverity.Error
      : f.severity === 'WARNING' ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Information);
    d.source = 'checkpatch';
    d.code = f.type;
    return d;
  }));
}

async function checkpatchActive() {
  const doc = vscode.window.activeTextEditor?.document;
  if (!doc) throw new UserError('Open a file first.');
  await doc.save();
  await checkpatch(doc);
}

async function selectTarget() {
  const pick = await vscode.window.showQuickPick(
    targets().map(t => ({ label: t.name, description: t.type === 'vng' ? 'virtme-ng VM' : t.host })),
    { placeHolder: 'Where should kernels and modules run?' });
  if (pick) {
    await state.update('target', pick.label);
    refreshStatus();
  }
}

/** Warn about a build that does not match the source. Returns false to stop. */
async function checkFresh(c: BuildConfig): Promise<boolean> {
  if (!builtRelease(c.objDir)) throw new UserError(`No built kernel in ${c.objDir}. Build it first.`);
  const stale = staleBuild(c.tree, c.objDir);
  return !stale || await vscode.window.showWarningMessage(stale, 'Continue Anyway') !== undefined;
}

async function bootVm(c: BuildConfig, t: VngTarget) {
  vm?.terminal.dispose();
  vm = undefined;
  for (let i = 0; await portOpen(VNG_GDB); i++) {
    if (i > 20) throw new UserError('Port 1234 is already in use, probably by a VM started elsewhere.');
    await sleep(250);
  }
  const terminal = vscode.window.createTerminal({
    name: `VM: ${t.name}`, shellPath: 'vng', shellArgs: vngArgs(t, c.objDir, true), cwd: c.objDir,
    iconPath: new vscode.ThemeIcon('vm'),
  });
  vm = { terminal, target: t.name, objDir: c.objDir };
  terminal.show();
}

/** The running VM's terminal, if it runs this build on this target. */
function runningVm(c: BuildConfig, t: Target): vscode.Terminal | undefined {
  return vm?.target === t.name && vm.objDir === c.objDir ? vm.terminal : undefined;
}

async function run() {
  const c = await buildConfig();
  const t = currentTarget();
  if (!await checkFresh(c)) return;
  if (t.type === 'vng') return bootVm(c, t);
  await deployKernel(c, t);
}

async function deployKernel(c: BuildConfig, t: SshTarget) {
  const script = sshDeployKernel(t, c, builtRelease(c.objDir)!);
  const ok = await vscode.window.showWarningMessage(`Install this kernel on ${t.host}?`, {
    modal: true,
    detail: `This overwrites ${t.kernelPath} and adds modules under /lib/modules.` +
      (t.postDeploy ? ` It then runs: ${t.postDeploy}` : ''),
  }, 'Deploy');
  if (ok && !await runTask(c, `Deploy to ${t.name}`, 'sh', ['-exc', script])) throw new UserError('Deploy failed.');
}

/** Rebuild the module containing the active file, then reload it on the target. */
async function reloadModule() {
  const c = await buildConfig();
  const t = currentTarget();
  const rel = activeSource(c);
  const ko = moduleTarget(c.objDir, rel);
  if (!ko) throw new UserError(`${rel} is not part of a built module. Set it to =m and build the kernel once.`);
  if (t.type === 'vng' && !runningVm(c, t)) throw new UserError('Boot the VM first.');
  await make(c, `Build ${path.basename(ko)}`, [ko]);
  const file = path.join(c.objDir, ko);
  if (t.type === 'vng') {
    const terminal = runningVm(c, t);
    if (!terminal) throw new UserError('The VM stopped during the build.');
    terminal.show();
    terminal.sendText(vngReloadModule(file));
  } else if (!await runTask(c, `Load ${path.basename(ko)}`, 'sh', ['-ec', sshReloadModule(t, file)])) {
    throw new UserError(`Loading ${path.basename(ko)} failed.`);
  }
}

function portOpen(address: string): Promise<boolean> {
  const [host, port] = address.split(':');
  return new Promise(resolve => {
    const socket = net.connect(+port, host);
    const done = (ok: boolean) => { socket.destroy(); resolve(ok); };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.setTimeout(500, () => done(false));
  });
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function debug() {
  const c = await buildConfig();
  const t = currentTarget();
  if (!vscode.extensions.getExtension('ms-vscode.cpptools')) throw new UserError('Debugging needs the C/C++ extension (ms-vscode.cpptools).');
  const remote = t.type === 'vng' ? VNG_GDB : t.gdbRemote;
  if (!remote) throw new UserError(`Set gdbRemote for target "${t.name}" to debug it.`);
  if (!await checkFresh(c)) return;
  if (t.type === 'vng' && !runningVm(c, t)) {
    await bootVm(c, t);
    for (let i = 0; !await portOpen(VNG_GDB); i++) {
      if (i > 60) throw new UserError('The VM did not start. See its terminal.');
      await sleep(250);
    }
    // Software breakpoints only work once the kernel has set up its page tables.
    await sleep(settings().get<number>('bootDelay', 4) * 1000);
  }
  await vscode.debug.startDebugging(vscode.workspace.workspaceFolders?.[0],
    gdbConfig(`Kernel: ${t.name}`, c.tree, c.objDir, remote, settings().get<string>('gdbPath') || 'gdb'));
}

/** The build that a .config file belongs to. */
function configForFile(dotConfig: string): BuildConfig {
  const dir = path.dirname(dotConfig);
  if (isKernelTree(dir)) return configFor(dir, dir);
  const source = path.join(dir, 'source'); // Made by O= builds.
  const tree = fs.existsSync(source) ? fs.realpathSync(source) : currentTree();
  if (!tree || !isKernelTree(tree)) throw new UserError(`${dir} is not a kernel build directory.`);
  return configFor(tree, dir);
}

async function configure(option?: string) {
  const c = await buildConfig();
  await ensureConfig(c);
  await kconfigEditor.open(c, option);
}

const OPTION = /\bCONFIG_[A-Za-z0-9_]+/;

async function configureOption() {
  const editor = vscode.window.activeTextEditor;
  const range = editor?.document.getWordRangeAtPosition(editor.selection.active, OPTION);
  if (!editor || !range) throw new UserError('Put the cursor on a CONFIG_ name first.');
  await configure(editor.document.getText(range).replace(/^CONFIG_/, '').replace(/_MODULE$/, ''));
}

/** Go to Definition on CONFIG_ names, leading to the Kconfig file. */
const optionDefinitions: vscode.DefinitionProvider = {
  async provideDefinition(doc, position) {
    const range = doc.getWordRangeAtPosition(position, OPTION);
    const tree = range && findTree(path.dirname(doc.uri.fsPath));
    if (!tree) return undefined;
    const name = doc.getText(range).replace(/^CONFIG_/, '').replace(/_MODULE$/, '');
    return (await findOption(tree, name)).map(d => new vscode.Location(vscode.Uri.file(d.file), new vscode.Position(d.line - 1, 0)));
  },
};

async function menuconfig() {
  const c = await buildConfig();
  const terminal = vscode.window.createTerminal({
    name: 'menuconfig', shellPath: 'make', shellArgs: makeArgs(c, ['menuconfig']), cwd: c.tree,
    location: vscode.TerminalLocation.Editor,
  });
  terminal.show();
}

/** The kernel's own Qt config editor, which opens in a separate window. */
async function xconfig() {
  const c = await buildConfig();
  if (!await runTask(c, 'Graphical config', 'make', makeArgs(c, ['xconfig']))) {
    throw new UserError('Could not run the graphical config editor. It needs the Qt 6 or Qt 5 development packages, such as qt6-base-dev.');
  }
}

export function activate(context: vscode.ExtensionContext) {
  state = context.workspaceState;
  log = vscode.window.createOutputChannel('VSKernel', { log: true });
  diagnostics = vscode.languages.createDiagnosticCollection('checkpatch');
  compilerDiagnostics = vscode.languages.createDiagnosticCollection('vskernel-gcc');
  treeStatus = vscode.window.createStatusBarItem('vskernel.tree', vscode.StatusBarAlignment.Left, 11);
  treeStatus.name = 'Kernel Tree';
  treeStatus.command = 'vskernel.selectTree';
  targetStatus = vscode.window.createStatusBarItem('vskernel.target', vscode.StatusBarAlignment.Left, 10);
  targetStatus.name = 'Kernel Target';
  targetStatus.tooltip = 'Select kernel target';
  targetStatus.command = 'vskernel.selectTarget';
  refreshStatus();

  const commands: Record<string, () => unknown> = {
    build, buildFile, compileCommands, checkpatch: checkpatchActive, selectTree, selectTarget, run, reloadModule, debug, menuconfig, xconfig,
    configure: () => configure(), configureOption,
  };
  for (const [name, fn] of Object.entries(commands)) {
    context.subscriptions.push(vscode.commands.registerCommand(`vskernel.${name}`, async () => {
      try {
        await fn();
      } catch (e) {
        if (e instanceof Cancelled) {
          log.info(`${name}: cancelled`);
          return;
        }
        log.error(`${name}:`, e instanceof UserError ? e.message : e as Error);
        // Not awaited, so the command finishes even if the message stays open.
        void vscode.window.showErrorMessage(e instanceof Error ? e.message : String(e));
      }
    }));
  }

  kconfigEditor = new KconfigEditor(context.extensionUri, configForFile);
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(VIEW_TYPE, kconfigEditor, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.languages.registerDefinitionProvider({ scheme: 'file' }, optionDefinitions),
    log, diagnostics, compilerDiagnostics, treeStatus, targetStatus,
    vscode.workspace.onDidChangeWorkspaceFolders(refreshStatus),
    vscode.window.onDidChangeActiveTextEditor(refreshStatus),
    vscode.window.onDidCloseTerminal(t => { if (vm?.terminal === t) vm = undefined; }),
    vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('vskernel')) refreshStatus(); }),
    vscode.workspace.onDidCloseTextDocument(d => diagnostics.delete(d.uri)),
    vscode.workspace.onDidSaveTextDocument(d => {
      const tree = currentTree();
      if (tree && relativeToTree(tree, d.fileName) && settings().get('checkpatch.onSave') && /\.[chS]$/.test(d.fileName)) checkpatch(d).catch(e => log.error(e));
    }),
  );
}
