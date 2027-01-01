import { execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { checkpatchArgs, parseCheckpatch } from './core/checkpatch';
import { gdbConfig } from './core/debug';
import { CompileCommand, compileCommandsText, dryRunArgs, planCommands, planSource, prepareArgs, setPrepared, setUpPlan, sourceFiles, withPlan } from './core/files';
import { CompilerMessage, parseCompilerLine } from './core/gcc';
import { writeCompileCommands } from './core/navigation';
import { findOption } from './core/options';
import { BuildConfig, configArch, makeArgs, moduleTarget, objectTarget, relativeToTree } from './core/make';
import { PI_CROSS_COMPILE, piConfigArgs, piDefconfig, piDeploy, piMissingOptions } from './core/pi';
import { tinkerConfigArgs, TINKER_CROSS_COMPILE, TINKER_DEFCONFIG, tinkerDeploy, tinkerMissingOptions, tinkerSetUp } from './core/tinker';
import { Rpi4Target, SshTarget, Target, TinkerTarget, TrialTarget, VNG_GDB, VngTarget, sq, sshDeployKernel, sshReloadModule, vmFiles, vmShell, vngArgs, vngReloadModule } from './core/target';
import { builtRelease, discoverTrees, findTree, foreignObjDir, isKernelTree, staleBuild, treeVersion } from './core/tree';
import { Dimming } from './dimming';
import { KconfigEditor, VIEW_TYPE } from './kconfigEditor';
import { KernelView, showMenu } from './menu';

const DEFAULT_TARGET: Target = { type: 'vng', name: 'Local VM' };

const CROSS_COMPILE = { arm64: PI_CROSS_COMPILE, arm: TINKER_CROSS_COMPILE };

/** What differs between the boards that can try a kernel once. */
const BOARDS: Partial<Record<Target['type'], {
  /** Used in prompts, e.g. "Raspberry Pi 4 Config". */
  label: string;
  arch: 'arm64' | 'arm';
  defconfig: (tree: string) => string;
  configArgs: (tree: string, dotConfig: string) => string[];
  missingOptions: (dotConfig: string) => string[];
  deploy: (t: TrialTarget, c: BuildConfig, release: string) => string;
}>> = {
  rpi4: {
    label: 'Raspberry Pi 4', arch: 'arm64', defconfig: piDefconfig, configArgs: piConfigArgs, missingOptions: piMissingOptions,
    deploy: (t, c, release) => piDeploy(t as Rpi4Target, c, release),
  },
  'tinker-s': {
    label: 'Tinker Board S', arch: 'arm', defconfig: () => TINKER_DEFCONFIG, configArgs: (_, dotConfig) => tinkerConfigArgs(dotConfig),
    missingOptions: tinkerMissingOptions, deploy: (t, c, release) => tinkerDeploy(t as TinkerTarget, c, release),
  },
};

function isTrial(t: Target): t is TrialTarget {
  return t.type in BOARDS;
}

let state: vscode.Memento;
let extensionPath: string;
let diagnostics: vscode.DiagnosticCollection;
let log: vscode.LogOutputChannel;
let compilerDiagnostics: vscode.DiagnosticCollection;
let kconfigEditor: KconfigEditor;
let kernelView: KernelView;
let dimming: Dimming;
let menuStatus: vscode.StatusBarItem;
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
  const c = configFor(tree);
  if (otherProcessor(c)) {
    throw new UserError(`${c.objDir} is configured for a different processor than "${currentTarget().name}" has. Set a separate buildDir for that target.`);
  }
  return c;
}

/** Whether the existing .config is for a different processor than the build would be. */
function otherProcessor(c: BuildConfig): boolean {
  const have = configArch(path.join(c.objDir, '.config'));
  const arch = c.arch ?? process.arch;
  const known = ['arm64', 'arm', 'x86', 'x86_64', 'x64'].includes(arch);
  return have !== undefined && known && have !== (arch === 'arm64' || arch === 'arm' ? arch : 'other');
}

/** Settings for building `tree` for the current target, or for the existing build in `buildDir`. */
function configFor(tree: string, buildDir?: string): BuildConfig {
  const s = settings(tree);
  const t = currentTarget();
  const board = BOARDS[t.type];
  const arm = [buildDir ? configArch(path.join(buildDir, '.config')) : board?.arch].find(a => a === 'arm64' || a === 'arm');
  const cross = arm && arm !== process.arch ? CROSS_COMPILE[arm] : undefined;
  const objDir = (buildDir ?? ((isTrial(t) && t.buildDir) || s.get<string>('buildDir', ''))).replace(/^~(?=\/)/, os.homedir());
  if (objDir && !path.isAbsolute(objDir)) throw new UserError('buildDir must be an absolute path.');
  const foreign = objDir && foreignObjDir(tree, objDir);
  if (foreign) throw new UserError(`${objDir} holds a build of ${foreign}. Set a different vskernel.buildDir for ${tree}.`);
  return {
    tree,
    objDir: objDir || tree,
    arch: arm ?? (s.get<string>('arch') || undefined),
    crossCompile: s.get<string>('crossCompile') || cross,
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

/** The build that the Explorer and code navigation follow. */
function buildToFollow(tree: string): BuildConfig | undefined {
  try {
    const c = configFor(tree);
    return otherProcessor(c) ? undefined : c;
  } catch {
    return undefined; // Commands report wrong settings.
  }
}

function refreshStatus() {
  kernelView.refresh();
  const tree = currentTree();
  dimming.use(tree ? buildToFollow(tree) : undefined, settings(tree).get('dimUnusedFiles', true));
  const several = !tree && workspaceTrees().length > 1;
  if (!tree && !several) {
    menuStatus.hide();
    treeStatus.hide();
    targetStatus.hide();
    return;
  }
  treeStatus.text = tree ? `$(repo) ${path.basename(tree)} ${treeVersion(tree) ?? ''}` : '$(repo) Select Kernel Tree';
  treeStatus.tooltip = tree ? `Kernel tree: ${tree}` : 'Several kernel trees are open';
  menuStatus.show();
  treeStatus.show();
  targetStatus.show();
  const t = currentTarget();
  targetStatus.text = `$(${t.type === 'vng' ? 'vm' : 'circuit-board'}) ${t.name}`;
}

/** Run a program as a task, resolving to whether it succeeded. */
async function runTask(c: BuildConfig, name: string, cmd: string, args: string[], cwd = c.tree): Promise<boolean> {
  const task = new vscode.Task({ type: 'vskernel', name }, vscode.TaskScope.Workspace, name, 'vskernel',
    new vscode.ProcessExecution(cmd, args, { cwd }));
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
  if (c.crossCompile && !c.llvm && !await commandExists(`${c.crossCompile}gcc`)) {
    throw new UserError(`${c.crossCompile}gcc is not installed. On Ubuntu or Debian, run: sudo apt install gcc-${c.crossCompile.replace(/-$/, '')}`);
  }
  if (fs.existsSync(path.join(c.objDir, '.config'))) return;
  const vmConfig = 'Small VM Config';
  const board = BOARDS[currentTarget().type];
  const boardConfig = `${board?.label} Config`;
  const pick = await vscode.window.showInformationMessage(`${c.objDir} has no .config yet. Create one?`,
    ...(board ? [boardConfig] : c.arch ? [] : [vmConfig]), 'Default Config', 'menuconfig');
  if (!pick) throw new Cancelled();
  if (pick === 'menuconfig') {
    await menuconfig();
    throw new Cancelled();
  }
  if (pick === vmConfig) await createVmConfig(c);
  else if (board && pick === boardConfig) await createBoardConfig(c, board);
  else if (!await runMake(c, 'Create config', ['defconfig'])) throw new UserError('Could not create .config.');
}

async function createBoardConfig(c: BuildConfig, board: NonNullable<typeof BOARDS[Target['type']]>) {
  const ok = await runMake(c, `Create ${board.label} config`, [board.defconfig(c.tree)])
    && await runTask(c, `Adjust ${board.label} config`, 'scripts/config', board.configArgs(c.tree, path.join(c.objDir, '.config')))
    && await runMake(c, `Finish ${board.label} config`, ['olddefconfig']);
  if (!ok) throw new UserError('Could not create .config.');
}

function commandExists(command: string): Promise<boolean> {
  return new Promise(resolve => execFile(command, ['--version'], err => resolve(!err)));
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

/** The commands that compile the kernel with its current config, and that config. Needs no build. */
async function planBuild(c: BuildConfig): Promise<{ commands: CompileCommand[]; config: string; at: number }> {
  await ensureConfig(c);
  const at = Date.now();
  const config = fs.readFileSync(path.join(c.objDir, '.config'), 'utf8');
  const output = await withPlan(c, async () => {
    setUpPlan(c, config);
    const cwd = planSource(c);
    if (!await runTask(c, 'Prepare file list', 'make', prepareArgs(c), cwd)) {
      throw new UserError('Could not prepare the file list. See the terminal for the reason.');
    }
    setPrepared(c, config);
    return vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Listing kernel files' },
      () => new Promise<string>(resolve => execFile('make', dryRunArgs(c), { cwd, maxBuffer: 1 << 30 }, (_e, stdout) => resolve(stdout))));
  });
  const commands = planCommands(output, c);
  if (!commands.length) throw new UserError('Make did not list any files for this config.');
  return { commands, config, at };
}

async function listFiles() {
  const c = await buildConfig();
  const files = sourceFiles((await planBuild(c)).commands);
  const out = path.join(c.objDir, '.vskernel', 'files.txt');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, files.join('\n') + '\n');
  await vscode.window.showTextDocument(vscode.Uri.file(out));
  vscode.window.showInformationMessage(`This config compiles ${files.length} source files.`);
}

async function compileCommands() {
  const c = await buildConfig();
  const out = path.join(c.tree, 'compile_commands.json');
  const { commands, config, at } = await planBuild(c);
  writeCompileCommands(compileCommandsText(commands, c), c, config, at);
  dimming.refresh(); // Keeps it up to date from now on.
  const cpp = vscode.workspace.getConfiguration('C_Cpp');
  // Either one path or a list, which is [""] when nothing is set.
  const inUse = [cpp.get<string | string[]>('default.compileCommands') ?? ''].flat().some(Boolean);
  if (vscode.extensions.getExtension('ms-vscode.cpptools') && !inUse) {
    const pick = await vscode.window.showInformationMessage(
      'Use compile_commands.json for C/C++ IntelliSense in this workspace?', 'Use It');
    if (pick) {
      await cpp.update('default.compileCommands', out, vscode.ConfigurationTarget.Workspace);
      void vscode.window.showInformationMessage('The C/C++ extension now uses the kernel\'s compiler settings. It needs a few minutes to take them in, and may show false errors until then.');
    }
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
  const files = vmFiles(c.objDir);
  fs.rmSync(files.dir, { recursive: true, force: true });
  fs.mkdirSync(files.dir, { recursive: true });
  const { shell, rc } = vmShell(c.objDir, os.userInfo().shell || '/bin/bash');
  fs.writeFileSync(files.shell, shell, { mode: 0o755 });
  fs.writeFileSync(files.rc, rc);
  const terminal = vscode.window.createTerminal({
    name: `VM: ${t.name}`, shellPath: 'vng', shellArgs: vngArgs(t, c.objDir, true), cwd: c.objDir,
    iconPath: new vscode.ThemeIcon('vm'),
  });
  vm = { terminal, target: t.name, objDir: c.objDir };
  terminal.show();
}

/** Wait for the current VM to boot, and for its shell to take input if `stage` is "ready". */
async function waitForVm(stage: 'booted' | 'ready') {
  const booting = vm;
  if (!booting) throw new UserError('The VM is not running.');
  const file = vmFiles(booting.objDir)[stage];
  if (fs.existsSync(file)) return;
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Waiting for the VM' }, async () => {
    for (let i = 0; !fs.existsSync(file); i++) {
      if (vm !== booting) throw new UserError('The VM stopped while booting. See its terminal.');
      if (i > 600) throw new UserError('The VM did not finish booting within a minute. See its terminal.');
      await sleep(100);
    }
  });
  await sleep(200); // Let the prompt appear.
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
  if (isTrial(t)) return deployOnce(c, t);
  await deployKernel(c, t);
}

async function deployOnce(c: BuildConfig, t: TrialTarget) {
  const board = BOARDS[t.type]!;
  const missing = board.missingOptions(fs.readFileSync(path.join(c.objDir, '.config'), 'utf8'));
  if (missing.length && !await vscode.window.showWarningMessage(
    `This kernel probably cannot start from the board's SD card. These must be built in: ${missing.join(', ')}.`, 'Continue Anyway')) return;
  const ok = await vscode.window.showWarningMessage(`Boot this kernel on ${t.host}?`, {
    modal: true,
    detail: 'The board will reboot now and run this kernel once. Its normal kernel is not changed, and the next reboot returns to it.',
  }, 'Boot Once');
  if (ok && !await runTask(c, `Boot on ${t.name}`, 'sh', ['-c', board.deploy(t, c, builtRelease(c.objDir)!)])) {
    throw new UserError(`The kernel is not running on ${t.name}. See the terminal for the reason.`);
  }
}

/** Prepares a board whose own boot loader cannot try a kernel once. */
async function setUpBoard() {
  const t = currentTarget();
  if (t.type !== 'tinker-s') throw new UserError(`"${t.name}" needs no setup. This is only for the Tinker Board S.`);
  const c = await buildConfig();
  const ok = await vscode.window.showWarningMessage(`Change the boot script on ${t.host}?`, {
    modal: true,
    detail: 'This adds a few lines to /boot/boot.cmd, so that the board can try a kernel once and then return to its own. ' +
      'The original is kept as /boot/boot.cmd.before-vskernel. The board does not reboot.',
  }, 'Set Up');
  if (ok && !await runTask(c, `Set up ${t.name}`, 'ssh', ['-o', 'BatchMode=yes', t.host, tinkerSetUp()])) {
    throw new UserError(`${t.name} was not set up. See the terminal for the reason.`);
  }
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

async function reloadInVm(c: BuildConfig, terminal: vscode.Terminal, ko: string) {
  const name = path.basename(ko);
  const files = vmFiles(c.objDir);
  fs.rmSync(files.result, { force: true });
  fs.writeFileSync(files.reload, vngReloadModule(c.objDir, ko));
  terminal.sendText(`sh ${sq(files.reload)}`);
  for (let i = 0; !fs.existsSync(files.result); i++) {
    if (vm?.terminal !== terminal) throw new UserError(`The VM stopped while loading ${name}. See its terminal.`);
    if (i > 300) throw new UserError(`${name} has not finished loading after 30 seconds. The VM's terminal may be busy with another program, or the kernel may be stuck or paused in the debugger.`);
    await sleep(100);
  }
  const status = fs.readFileSync(files.result, 'utf8').trim();
  if (status !== '0') throw new UserError(`Loading ${name} failed. See the VM's terminal.`);
  await sleep(200); // Let the prompt return.
  vscode.window.setStatusBarMessage(`$(check) ${name} loaded`, 5000);
}

/** Rebuild the module containing the active file, then reload it on the target. */
async function reloadModule() {
  const c = await buildConfig();
  const t = currentTarget();
  const rel = activeSource(c);
  const ko = moduleTarget(c.objDir, rel);
  if (!ko) throw new UserError(`${rel} is not part of a built module. Set it to =m and build the kernel once.`);
  if (t.type === 'vng' && !runningVm(c, t)) throw new UserError('Boot the VM first.');
  // Building one module deletes modules.order, without which the next VM has no modules.
  const order = path.join(c.objDir, 'modules.order');
  const saved = fs.existsSync(order) ? fs.readFileSync(order) : undefined;
  try {
    await make(c, `Build ${path.basename(ko)}`, [ko]);
  } finally {
    if (saved) fs.writeFileSync(order, saved);
  }
  const file = path.join(c.objDir, ko);
  if (t.type === 'vng') {
    const terminal = runningVm(c, t);
    if (!terminal) throw new UserError('The VM stopped during the build.');
    await waitForVm('ready');
    terminal.show(true);
    await reloadInVm(c, terminal, file);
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
  }
  // Software breakpoints only work once the kernel has set up its page tables.
  if (t.type === 'vng') await waitForVm('booted');
  await vscode.debug.startDebugging(vscode.workspace.workspaceFolders?.[0],
    gdbConfig(`Kernel: ${t.name}`, c.tree, c.objDir, remote, settings().get<string>('gdbPath') || 'gdb',
      path.join(extensionPath, 'helper', 'modules.py')));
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
  extensionPath = context.extensionPath;
  log = vscode.window.createOutputChannel('VSKernel', { log: true });
  diagnostics = vscode.languages.createDiagnosticCollection('checkpatch');
  compilerDiagnostics = vscode.languages.createDiagnosticCollection('vskernel-gcc');
  kernelView = new KernelView(() => {
    const tree = currentTree();
    return { tree: tree && `${path.basename(tree)} ${treeVersion(tree) ?? ''}`, target: currentTarget().name };
  });
  dimming = new Dimming(log);
  menuStatus = vscode.window.createStatusBarItem('vskernel.menu', vscode.StatusBarAlignment.Left, 12);
  menuStatus.name = 'Kernel Menu';
  menuStatus.text = '$(chip) Kernel';
  menuStatus.tooltip = 'Kernel commands';
  menuStatus.command = 'vskernel.menu';
  treeStatus = vscode.window.createStatusBarItem('vskernel.tree', vscode.StatusBarAlignment.Left, 11);
  treeStatus.name = 'Kernel Tree';
  treeStatus.command = 'vskernel.selectTree';
  targetStatus = vscode.window.createStatusBarItem('vskernel.target', vscode.StatusBarAlignment.Left, 10);
  targetStatus.name = 'Kernel Target';
  targetStatus.tooltip = 'Select kernel target';
  targetStatus.command = 'vskernel.selectTarget';
  refreshStatus();

  const commands: Record<string, () => unknown> = {
    build, buildFile, compileCommands, listFiles, checkpatch: checkpatchActive, selectTree, selectTarget, run, setUpBoard, reloadModule, debug, menuconfig, xconfig,
    configure: () => configure(), configureOption, menu: showMenu,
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

  kconfigEditor = new KconfigEditor(context.extensionUri, configForFile, () => dimming.refresh());
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(VIEW_TYPE, kconfigEditor, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.languages.registerDefinitionProvider({ scheme: 'file' }, optionDefinitions),
    dimming, vscode.window.registerFileDecorationProvider(dimming),
    log, diagnostics, compilerDiagnostics, menuStatus, treeStatus,
    vscode.window.registerTreeDataProvider('vskernel.actions', kernelView),
    targetStatus,
    vscode.workspace.onDidChangeWorkspaceFolders(refreshStatus),
    vscode.window.onDidChangeActiveTextEditor(refreshStatus),
    vscode.window.onDidCloseTerminal(t => { if (vm?.terminal === t) vm = undefined; }),
    vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('vskernel')) refreshStatus(); }),
    vscode.workspace.onDidCloseTextDocument(d => diagnostics.delete(d.uri)),
    vscode.workspace.onDidSaveTextDocument(d => {
      const tree = currentTree();
      if (/^(Makefile|Kbuild|Kconfig)/.test(path.basename(d.fileName))) dimming.refresh();
      if (tree && relativeToTree(tree, d.fileName) && settings().get('checkpatch.onSave') && /\.[chS]$/.test(d.fileName)) checkpatch(d).catch(e => log.error(e));
    }),
  );
}
