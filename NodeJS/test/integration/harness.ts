import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { bundle, TARGET } from '../../build.ts';
import { sleep } from '../../src/net.ts';
import { children, kill, pids } from '../../src/process.ts';
import { remove, resolveInRoot } from '../../src/unpack.ts';

if ((await bundle()) !== fs.readFileSync(TARGET, 'utf8')) throw new Error('UbuntuProot.js is older than the sources. Run: npm run build');

export const WORK_DIR = path.join(process.env.UBUNTUPROOT_TEST_DIR ?? os.tmpdir(), 'ubuntuproot-tests');
export const NODE = process.env.UBUNTUPROOT_TEST_NODE ?? process.execPath; // the Node.js that runs the server
export const HOSTNAME = 'myvps.example';
export const PASSWORD = 'correct-horse-battery';
export const SSH_OPTIONS = '-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR';
const TOOLS = ['ssh', 'sftp', 'scp', 'ssh-keygen', 'curl', 'setsid', 'script'];
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

export const missingTools = process.platform !== 'linux' ? 'needs Linux'
  : TOOLS.filter((tool) => spawnSync('sh', ['-c', `command -v ${tool}`]).status !== 0).map((tool) => `needs ${tool}`)[0];

// refreshes the package lists and installs nano with whatever package manager the system has
export const PACKAGE_CHECK = `
if command -v apt-get >/dev/null; then update="apt-get update"
  install="env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends nano"
elif command -v apk >/dev/null; then update="apk update"; install="apk add nano"
elif command -v pacman >/dev/null; then update="pacman -Sy --noconfirm"; install="pacman -S --noconfirm --needed nano"
elif command -v dnf >/dev/null; then update="dnf -y makecache"; install="dnf -y install nano"
elif command -v microdnf >/dev/null; then update="microdnf makecache"; install="microdnf -y install nano"
elif command -v yum >/dev/null; then update="yum -y makecache"; install="yum -y install nano"
elif command -v zypper >/dev/null; then update="zypper -n refresh"; install="zypper -n install nano"
fi
$update >/tmp/update.log 2>&1 || { tail -5 /tmp/update.log; exit 1; }
grep '^W:' /tmp/update.log
$install >/tmp/install.log 2>&1 || { tail -5 /tmp/install.log; exit 2; }
command -v nano
`;

export class Server {
  readonly folder: string;
  readonly port: number;
  readonly rootfs: string;
  process: ChildProcess | undefined;
  private received: Buffer = Buffer.alloc(0);

  constructor(name: string, osSpec: string, port: number) {
    this.folder = path.join(WORK_DIR, name);
    this.port = port;
    this.rootfs = path.join(this.folder, 'vps', 'rootfs');
    remove(this.folder);
    fs.mkdirSync(this.folder, { recursive: true });
    fs.copyFileSync(TARGET, path.join(this.folder, 'UbuntuProot.js'));
    fs.writeFileSync(path.join(this.folder, '.env'), `OS=${osSpec}\nHOSTNAME=${HOSTNAME}\nPASSWORD=${PASSWORD}\nPORT=${port}\n`);
  }

  async start(timeout = 1_200_000): Promise<boolean> {
    const since = this.mark();
    const env = { ...process.env };
    delete env.SERVER_PORT;
    // script gives the server a terminal, as the panel console does
    this.process = spawn('script', ['-q', '-e', '-c', `exec '${NODE}' UbuntuProot.js`, '/dev/null'], { cwd: this.folder, env, detached: true });
    for (const stream of [this.process.stdout, this.process.stderr]) {
      stream?.on('data', (chunk: Buffer) => (this.received = Buffer.concat([this.received, chunk])));
    }
    return this.waitFor('Ready:', timeout, since);
  }

  async stop(timeout = 30_000): Promise<number | undefined> {
    const script = this.process;
    if (!script || script.exitCode !== null) return 0;
    const started = Date.now();
    const exited = new Promise((resolve) => script.once('exit', resolve));
    kill(-(children(script.pid)[0] ?? 0), 'SIGINT'); // the panel's stop signal, as tini -g forwards it
    const finished = await Promise.race([exited.then(() => true), sleep(timeout).then(() => false)]);
    if (!finished) kill(script.pid, 'SIGKILL');
    return finished ? Date.now() - started : undefined;
  }

  async delete(): Promise<void> {
    await this.stop();
    for (const pid of runningFrom(this.folder)) kill(pid, 'SIGKILL');
    remove(this.folder);
  }

  authorize(key: string): void {
    const file = resolveInRoot(this.rootfs, '/root/.ssh/authorized_keys');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `# ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAdisabled\n${fs.readFileSync(`${key}.pub`, 'utf8')}`);
  }

  ssh(key: string): string {
    return `ssh -i ${key} -o BatchMode=yes -p ${this.port} ${SSH_OPTIONS} root@127.0.0.1`;
  }

  console(line: string): void {
    this.process?.stdin?.write(`${line}\n`);
  }

  mark(): number {
    return this.received.length;
  }

  output(since = 0): string {
    return this.received.subarray(since).toString().replace(ANSI, '').replace(/\r/g, '');
  }

  async waitFor(text: string, timeout = 60_000, since = 0): Promise<boolean> {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (this.output(since).includes(text)) return true;
      if (this.process?.exitCode !== null) {
        await sleep(500);
        return this.output(since).includes(text);
      }
      await sleep(200);
    }
    return false;
  }
}

export function sshKey(): string {
  const key = path.join(WORK_DIR, 'id_ed25519');
  if (!fs.existsSync(key)) {
    fs.mkdirSync(WORK_DIR, { recursive: true });
    spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
  }
  return key;
}

export interface Result { status: number | null; stdout: string; stderr: string }

export function run(command: string, options: { input?: string | Buffer; timeout?: number; env?: NodeJS.ProcessEnv } = {}): Result {
  const result = spawnSync('sh', ['-c', command], { input: options.input, timeout: options.timeout ?? 120_000, env: options.env, maxBuffer: 1 << 26 });
  return { status: result.status, stdout: result.stdout?.toString() ?? '', stderr: result.stderr?.toString() ?? '' };
}

// for commands that need this process to answer them meanwhile
export function runAsync(command: string, timeout = 120_000): Promise<Result> {
  return new Promise((resolve) => {
    const child = spawn('sh', ['-c', command], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.once('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

export async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

export function pidsOf(...argv: string[]): number[] {
  const wanted = `${argv.join('\0')}\0`; // the exact command line, so shells running it don't match
  return pids().filter((pid) => readProc(pid, 'cmdline') === wanted);
}

export function showing(text: string): number[] { // processes whose command line contains text
  return pids().filter((pid) => readProc(pid, 'cmdline').includes(text));
}

export function runningFrom(folder: string): number[] {
  return pids().filter((pid) => {
    try {
      return fs.readlinkSync(`/proc/${pid}/exe`).startsWith(`${folder}/`);
    } catch {
      return false;
    }
  });
}

export function traced(pid: number): boolean {
  return /^TracerPid:\s*[1-9]/m.test(readProc(pid, 'status'));
}

export function memoryLimit(): number | undefined {
  const group = readProc('self', 'cgroup').split('::')[1]?.trim();
  const text = group === undefined ? '' : readFile(path.join('/sys/fs/cgroup', group, 'memory.max')).trim();
  return /^\d+$/.test(text) ? Number(text) : undefined;
}

export function cpuLimit(): number | undefined { // the CPUs taskset leaves us, when fewer than the machine has
  let allowed = 0;
  for (const range of (/^Cpus_allowed_list:\s*(\S+)/m.exec(readProc('self', 'status'))?.[1] ?? '').split(',')) {
    const [first, last = first] = range.split('-').map(Number);
    if (first >= 0 && last >= first) allowed += last - first + 1;
  }
  const total = (readFile('/proc/cpuinfo').match(/^processor\s*:/gm) ?? []).length;
  return allowed && allowed < total ? allowed : undefined;
}

function readProc(pid: number | string, name: string): string {
  return readFile(`/proc/${pid}/${name}`);
}

function readFile(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}
