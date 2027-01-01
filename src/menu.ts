import * as vscode from 'vscode';

interface Action {
  command: string;
  label: string;
  icon: string;
  hint?: string;
}

/** Every action, grouped in the order of the edit, build, and run loop. */
const GROUPS: { label: string; actions: Action[] }[] = [
  { label: 'Build', actions: [
    { command: 'configure', label: 'Configure', icon: 'settings-gear' },
    { command: 'build', label: 'Build Kernel', icon: 'tools' },
    { command: 'buildFile', label: 'Build Current File', icon: 'file-code', hint: 'Ctrl+Alt+O' },
  ] },
  { label: 'Run', actions: [
    { command: 'run', label: 'Boot VM or Deploy to Board', icon: 'play' },
    { command: 'reloadModule', label: 'Rebuild and Reload Current Module', icon: 'refresh', hint: 'Ctrl+Alt+M' },
    { command: 'debug', label: 'Debug on Target', icon: 'debug-alt' },
  ] },
  { label: 'Tools', actions: [
    { command: 'checkpatch', label: 'Run checkpatch on Current File', icon: 'checklist' },
    { command: 'compileCommands', label: 'Set Up Code Navigation', icon: 'symbol-reference', hint: 'compile_commands.json' },
    { command: 'listFiles', label: 'List Files in This Config', icon: 'list-tree' },
    { command: 'setUpBoard', label: 'Set Up Board for Trial Boots', icon: 'circuit-board', hint: 'Tinker Board S' },
    { command: 'menuconfig', label: 'Open menuconfig', icon: 'terminal' },
    { command: 'xconfig', label: 'Open Graphical Config Editor', icon: 'window' },
  ] },
];

export interface Selection {
  tree?: string;
  target: string;
}

/** The Kernel panel in the side bar. */
export class KernelView implements vscode.TreeDataProvider<vscode.TreeItem> {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;

  constructor(private readonly selection: () => Selection) {}

  refresh() { this.changed.fire(); }

  getTreeItem(item: vscode.TreeItem) { return item; }

  getChildren(parent?: vscode.TreeItem): vscode.TreeItem[] {
    if (parent) return GROUPS.find(g => g.label === parent.label)!.actions.map(a => item(a.label, a.icon, a.command, a.hint));
    const { tree, target } = this.selection();
    if (!tree) return []; // The view then shows its welcome text.
    return [
      item('Tree', 'repo', 'selectTree', tree),
      item('Target', 'vm', 'selectTarget', target),
      ...GROUPS.map(g => new vscode.TreeItem(g.label, vscode.TreeItemCollapsibleState.Expanded)),
    ];
  }
}

function item(label: string, icon: string, command: string, description?: string): vscode.TreeItem {
  const i = new vscode.TreeItem(label);
  i.iconPath = new vscode.ThemeIcon(icon);
  i.description = description;
  i.command = { command: `vskernel.${command}`, title: label };
  return i;
}

/** The same actions as a pop-up menu. */
export async function showMenu() {
  const items: (vscode.QuickPickItem & { command?: string })[] = GROUPS.flatMap(g => [
    { label: g.label, kind: vscode.QuickPickItemKind.Separator },
    ...g.actions.map(a => ({ label: `$(${a.icon}) ${a.label}`, description: a.hint, command: a.command })),
  ]);
  const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Kernel' });
  if (pick?.command) await vscode.commands.executeCommand(`vskernel.${pick.command}`);
}
