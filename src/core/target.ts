import * as path from 'node:path';
import { BuildConfig, makeArgs, moduleName } from './make';

export interface VngTarget {
  type: 'vng';
  name: string;
  memory?: string;
  cpus?: number;
  /** Extra kernel command line. */
  append?: string;
  extraArgs?: string[];
}

export interface SshTarget {
  type: 'ssh';
  name: string;
  /** Host, user@host, or an alias from ~/.ssh/config. */
  host: string;
  /** Where the kernel image goes on the target, e.g. /boot/vmlinuz-dev. */
  kernelPath?: string;
  /** Command run on the target after a kernel deploy, e.g. "sudo reboot". */
  postDeploy?: string;
  /** GDB remote: "host:port" or a serial device wired to kgdb. */
  gdbRemote?: string;
}

/** A Raspberry Pi 4 Model B running a 64-bit-capable OS from its SD card. */
export interface Rpi4Target {
  type: 'rpi4';
  name: string;
  host: string;
  /** Build directory for this board, separate from builds for the host's architecture. */
  buildDir?: string;
  gdbRemote?: string;
}

/** An Asus Tinker Board S running Armbian from its SD card. */
export interface TinkerTarget extends Omit<Rpi4Target, 'type'> {
  type: 'tinker-s';
}

/** Boards that boot a new kernel once and then return to their own. */
export type TrialTarget = Rpi4Target | TinkerTarget;

export type Target = VngTarget | SshTarget | TrialTarget;

/** vng's --debug always serves GDB on this port. */
export const VNG_GDB = 'localhost:1234';

export function sq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Files that report a VM's progress. The guest runs `shell` as its login shell,
 * which creates `booted`, and then `ready` once the user's shell takes input.
 * Anything typed before that would be garbled.
 */
export function vmFiles(objDir: string) {
  const dir = path.join(objDir, '.vskernel', 'vm');
  return { dir, shell: path.join(dir, 'shell'), rc: path.join(dir, 'bashrc'), booted: path.join(dir, 'booted'), ready: path.join(dir, 'ready'),
    reload: path.join(dir, 'reload'), result: path.join(dir, 'result') };
}

/** Contents of the `shell` and `rc` files, for a user whose shell is `userShell`. */
export function vmShell(objDir: string, userShell: string): { shell: string; rc: string } {
  const f = vmFiles(objDir);
  const bash = path.basename(userShell) === 'bash';
  return {
    // The guest sets SHELL to this script, so name the real one.
    shell: `#!/bin/sh\n: > ${sq(f.booted)}\nexport SHELL=${sq(userShell)}\n` +
      (bash ? `exec ${sq(userShell)} --rcfile ${sq(f.rc)}\n` : `: > ${sq(f.ready)}\nexec ${sq(userShell)}\n`),
    rc: `[ -f ~/.bashrc ] && . ~/.bashrc\n: > ${sq(f.ready)}\n`,
  };
}

export function vngArgs(t: VngTarget, objDir: string, debug: boolean): string[] {
  const f = vmFiles(objDir);
  return [
    '--run', objDir, `--rwdir=${f.dir}`, '--shell', f.shell,
    ...(t.memory ? ['--memory', t.memory] : []),
    ...(t.cpus ? ['--cpus', String(t.cpus)] : []),
    ...(t.append ? ['--append', t.append] : []),
    ...(debug ? ['--debug', '--append', 'nokaslr'] : []),
    ...(t.extraArgs ?? []),
  ];
}

function reload(ko: string): string {
  const name = moduleName(ko);
  return `if [ -d /sys/module/${name} ]; then sudo rmmod ${name}; fi && sudo insmod ${sq(ko)} && sudo dmesg | tail -n 15`;
}

/**
 * Contents of the `reload` file, a script run in the VM that leaves its exit
 * status in `result`. The guest shares the host's filesystem, so no copy is needed.
 */
export function vngReloadModule(objDir: string, ko: string): string {
  const { result } = vmFiles(objDir);
  return `${reload(ko)}\nstatus=$?\necho $status > ${sq(`${result}.new`)} && mv ${sq(`${result}.new`)} ${sq(result)}\nexit $status\n`;
}

/** Host shell script that copies a module to the target and reloads it. */
export function sshReloadModule(t: SshTarget | TrialTarget, ko: string): string {
  const remote = `/tmp/${path.basename(ko)}`;
  return [
    `scp ${sq(ko)} ${sq(`${t.host}:${remote}`)}`,
    `ssh -t ${sq(t.host)} ${sq(reload(remote))}`,
  ].join('\n');
}

/** Host shell script that installs modules and the kernel image on the target. */
export function sshDeployKernel(t: SshTarget, c: BuildConfig, release: string): string {
  if (!t.kernelPath) throw new Error(`Target "${t.name}" has no kernelPath, so there is nowhere to install the kernel.`);
  const staging = path.join(c.objDir, '.vskernel-staging');
  const make = (targets: string[]) => ['make', ...makeArgs(c, targets).map(sq)].join(' ');
  const tmp = '/tmp/vskernel-image';
  return [
    make([`INSTALL_MOD_PATH=${staging}`, 'INSTALL_MOD_STRIP=1', 'modules_install']),
    `image=$(${make(['-s', 'image_name'])} | tail -n 1)`,
    `rsync -a --info=stats1 --exclude=/build --exclude=/source --rsync-path='sudo rsync' ` +
      `${sq(`${staging}/lib/modules/${release}/`)} ${sq(`${t.host}:/lib/modules/${release}/`)}`,
    `scp ${sq(c.objDir)}/"$image" ${sq(`${t.host}:${tmp}`)}`,
    `ssh -t ${sq(t.host)} ${sq(`sudo install -m 644 ${tmp} ${sq(t.kernelPath)} && rm ${tmp} && sudo depmod ${sq(release)}`)}`,
    ...(t.postDeploy ? [`ssh -t ${sq(t.host)} ${sq(t.postDeploy)}`] : []),
  ].join('\n');
}
