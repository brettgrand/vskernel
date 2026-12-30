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

export type Target = VngTarget | SshTarget;

/** vng's --debug always serves GDB on this port. */
export const VNG_GDB = 'localhost:1234';

export function sq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function vngArgs(t: VngTarget, objDir: string, debug: boolean): string[] {
  return [
    '--run', objDir,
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

/** Typed into the VM's shell. The guest shares the host's filesystem, so no copy is needed. */
export function vngReloadModule(ko: string): string {
  return reload(ko);
}

/** Host shell script that copies a module to the target and reloads it. */
export function sshReloadModule(t: SshTarget, ko: string): string {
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
