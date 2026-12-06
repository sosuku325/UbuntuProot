import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from './config.ts';
import { Fatal, say, warn } from './output.ts';
import { ROOTFS_DIR, RUN_DIR } from './paths.ts';
import type { Processes } from './process.ts';
import type { ResourceView } from './resources.ts';
import * as templates from './templates.ts';
import { remove, resolveInRoot } from './unpack.ts';

export const GUEST_HOME = '/root';
export const GUEST_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const BASHRC = '/etc/ubuntuproot/bashrc';
const SHRC = '/etc/ubuntuproot/shrc';
const RC_LOCAL_LOG = '/var/log/rc.local.log';
const RC_LOCAL_BOILERPLATE = ['exit 0', 'touch /var/lock/subsys/local'];

export class Guest {
  readonly proot: string;
  readonly config: Config;
  readonly root: string;
  readonly shell: string;
  readonly view: ResourceView | undefined;
  noSeccomp = false;

  constructor(proot: string, config: Config, root = ROOTFS_DIR, view?: ResourceView) {
    this.proot = proot;
    this.config = config;
    this.root = root;
    this.view = view;
    this.shell = this.rootShell();
  }

  path(guestPath: string, follow = true): string {
    return resolveInRoot(this.root, guestPath, follow);
  }

  command(argv: readonly string[]): string[] {
    return [this.proot, '--root-id', '--verbose=-1', `--rootfs=${this.root}`, `--cwd=${GUEST_HOME}`,
      '--bind=/dev', '--bind=/proc', '--bind=/sys', ...(this.view?.binds() ?? []), ...argv];
  }

  environment(term = 'dumb'): Record<string, string> {
    return {
      HOME: GUEST_HOME, USER: 'root', LOGNAME: 'root', SHELL: this.shell, TERM: term, LANG: 'C.UTF-8',
      PATH: GUEST_PATH, HOSTNAME: this.config.hostname, PROOT_TMP_DIR: RUN_DIR,
      ...(this.noSeccomp ? { PROOT_NO_SECCOMP: '1' } : {}),
      ...this.view?.environment(),
    };
  }

  interactiveShell(lineMode = false): string[] {
    const name = path.posix.basename(this.shell);
    if (name === 'bash') return [this.shell, ...(lineMode ? ['--noediting'] : []), '--rcfile', BASHRC, '-i'];
    if (['sh', 'ash', 'dash', 'ksh', 'mksh', 'busybox'].includes(name)) {
      return ['/usr/bin/env', `ENV=${SHRC}`, this.shell, '-l']; // sh reads $ENV, which unsets itself
    }
    return [this.shell, '-l'];
  }

  probe(): void {
    let failure = '';
    for (const noSeccomp of [false, true]) {
      this.noSeccomp = noSeccomp;
      const [file, ...args] = this.command([this.shell, '-c', 'echo ok']);
      const result = spawnSync(file, args, { env: this.environment(), stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000, killSignal: 'SIGKILL' });
      if (result.error) {
        failure = (result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT' ? 'PRoot did not respond within 60 seconds' : result.error.message;
        continue;
      }
      if (result.stdout.toString().trim() === 'ok') {
        if (noSeccomp) warn('seccomp is unavailable here, so PRoot runs in a slower compatibility mode.');
        return;
      }
      const output = (result.stderr.length ? result.stderr : result.stdout).toString().trim();
      failure = output.slice(-400) || `exit status ${result.status}`;
    }
    throw new Fatal(`PRoot could not start the system: ${failure}\n  Very old distributions may not run on this kernel; try a newer OS= version.`);
  }

  prettyName(): string {
    for (const candidate of ['/etc/os-release', '/usr/lib/os-release']) {
      try {
        const match = /^PRETTY_NAME="?([^"\n]*)"?/m.exec(fs.readFileSync(this.path(candidate), 'utf8'));
        if (match) return match[1];
      } catch {
        // try the next one
      }
    }
    return this.config.os;
  }

  authorizedKey(blob: Buffer): string | undefined {
    let lines: string[];
    try {
      lines = fs.readFileSync(this.path('/root/.ssh/authorized_keys'), 'utf8').split('\n');
    } catch {
      return undefined;
    }
    for (const line of lines) {
      const fields = line.trim().split(/\s+/);
      if (!fields[0] || fields[0].startsWith('#')) continue;
      const index = fields.findIndex((field) => /^(ssh-|ecdsa-|sk-)/.test(field));
      if (index < 0 || index === fields.length - 1) continue;
      const key = Buffer.from(fields[index + 1], 'base64');
      if (key.length === blob.length && crypto.timingSafeEqual(key, blob)) return `${fields[index]} ${fields[index + 1]}`;
    }
    return undefined;
  }

  startRcLocal(processes: Processes): void {
    const script = this.path('/etc/rc.local');
    let lines: string[];
    try {
      lines = fs.readFileSync(script, 'utf8').split('\n');
    } catch {
      return;
    }
    const meaningful = lines.map((line) => line.trim()).filter((line) => line && !line.startsWith('#') && !RC_LOCAL_BOILERPLATE.includes(line));
    if (!meaningful.length) return; // the empty rc.local several distributions ship
    try {
      fs.accessSync(script, fs.constants.X_OK);
    } catch {
      warn('Skipped /etc/rc.local: it is not executable. Fix: chmod +x /etc/rc.local');
      return;
    }
    processes.spawn(this.command(['/bin/sh', '-c', `exec /etc/rc.local >>${RC_LOCAL_LOG} 2>&1`]), { env: this.environment(), stdio: 'ignore' });
    say(`Started /etc/rc.local; its output goes to ${RC_LOCAL_LOG}.`);
  }

  provision(): void {
    const full = this.config.hostname;
    const short = full.split('.')[0];
    this.writeFile('/etc/hostname', `${full}\n`);
    this.writeHosts(full, short);
    this.writeResolvConf();
    this.writeFile(BASHRC, templates.bashrc(short, full));
    this.writeFile(SHRC, templates.shrc(short, full));
    this.writeFile('/usr/local/bin/hostname', templates.hostname(full), 0o755);
    this.addHostGroups();
    fs.mkdirSync(this.path('/var/log'), { recursive: true });
    if (isDirectory(this.path('/etc/apt'))) {
      // apt 2.3.2+'s default; read first, so any other setting wins
      this.writeFile('/etc/apt/apt.conf.d/00ubuntuproot', templates.aptDefaults());
      this.writeFile('/etc/apt/apt.conf.d/99ubuntuproot', templates.aptConf());
    }
    this.configurePacman();
    this.cleanUpV2();
  }

  writeFile(guestPath: string, text: string, mode = 0o644): void {
    const target = this.path(guestPath, false);
    try {
      if (!fs.lstatSync(target).isSymbolicLink() && fs.readFileSync(target, 'utf8') === text) return;
    } catch {
      // missing: write it
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const temporary = `${target}.ubuntuproot-new`;
    remove(temporary); // a leftover could be a link
    fs.writeFileSync(temporary, text);
    fs.chmodSync(temporary, mode);
    fs.renameSync(temporary, target); // never write through a symlink
  }

  private rootShell(): string {
    try {
      for (const line of fs.readFileSync(this.path('/etc/passwd'), 'utf8').split('\n')) {
        const fields = line.split(':');
        const shell = fields[6];
        if (fields.length >= 7 && fields[0] === 'root' && shell && !['nologin', 'false'].includes(path.posix.basename(shell))
          && fs.lstatSync(this.path(shell), { throwIfNoEntry: false })) {
          return shell;
        }
      }
    } catch {
      // no usable passwd
    }
    return '/bin/sh';
  }

  private writeHosts(full: string, short: string): void {
    const marker = '# added by UbuntuProot';
    let text = '';
    try {
      text = fs.readFileSync(this.path('/etc/hosts'), 'utf8');
    } catch {
      // created below
    }
    const lines = text ? text.replace(/\n$/, '').split('\n').filter((line) => !line.endsWith(marker)) : [];
    const starts = (address: string) => lines.some((line) => line.trim().split(/\s+/)[0] === address);
    if (!starts('127.0.0.1')) lines.unshift('127.0.0.1\tlocalhost');
    if (!starts('::1')) lines.push('::1\tlocalhost ip6-localhost ip6-loopback');
    lines.push(`127.0.1.1\t${full === short ? full : `${full} ${short}`}\t${marker}`);
    this.writeFile('/etc/hosts', `${lines.join('\n')}\n`);
  }

  private writeResolvConf(): void {
    if (this.config.dns.length) {
      this.writeFile('/etc/resolv.conf', this.config.dns.map((address) => `nameserver ${address}\n`).join(''));
      return;
    }
    try {
      this.writeFile('/etc/resolv.conf', fs.readFileSync('/etc/resolv.conf', 'utf8'));
    } catch {
      // the host has none either
    }
  }

  private addHostGroups(): void {
    // avoids "groups: cannot find name for group ID" at every login
    const file = this.path('/etc/group');
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return;
    }
    const known = new Set(text.split('\n').map((line) => line.split(':')[2]).filter((gid) => gid && /^\d+$/.test(gid)).map(Number));
    const missing = [...new Set([process.getgid?.() ?? 0, ...(process.getgroups?.() ?? [])])].filter((gid) => !known.has(gid)).sort((a, b) => a - b);
    if (missing.length) {
      const base = text && !text.endsWith('\n') ? `${text}\n` : text;
      this.writeFile('/etc/group', base + missing.map((gid) => `host${gid}:x:${gid}:\n`).join(''));
    }
  }

  private configurePacman(): void {
    // pacman's free-space check and download sandbox don't work under PRoot
    const file = this.path('/etc/pacman.conf');
    if (!isFile(file)) return;
    const text = fs.readFileSync(file, 'utf8');
    let updated = text.replace(/^CheckSpace/gm, '#CheckSpace');
    if (this.pacmanMajorVersion() >= 7 && !/^DisableSandbox/m.test(updated)) {
      updated = updated.replace(/^\[options\][^\n]*$/m, '[options]\nDisableSandbox');
    }
    if (updated !== text) this.writeFile('/etc/pacman.conf', updated);
  }

  private pacmanMajorVersion(): number {
    try {
      for (const entry of fs.readdirSync(this.path('/var/lib/pacman/local'))) {
        const match = /^pacman-(\d+)\./.exec(entry);
        if (match) return Number(match[1]);
      }
    } catch {
      // not Arch
    }
    return 0;
  }

  private cleanUpV2(): void {
    fs.rmSync(this.path('/etc/apt/apt.conf.d/99proot-settings', false), { force: true }); // v2 disabled signature checks
    if (!fs.existsSync(this.path('/.custom_rc', false))) return;
    const bashrc = this.path('/root/.bashrc', false);
    try {
      if (fs.readFileSync(bashrc, 'utf8').trim() === 'source /.custom_rc') {
        const skeleton = this.path('/etc/skel/.bashrc');
        if (isFile(skeleton)) fs.copyFileSync(skeleton, bashrc);
        else fs.unlinkSync(bashrc);
      }
    } catch {
      // no v2 .bashrc
    }
    for (const leftover of ['/.custom_rc', '/.setup_done']) fs.rmSync(this.path(leftover, false), { force: true });
  }
}

function isFile(file: string): boolean {
  return fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
}

function isDirectory(file: string): boolean {
  return fs.statSync(file, { throwIfNoEntry: false })?.isDirectory() ?? false;
}
