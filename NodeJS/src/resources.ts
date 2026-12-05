import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { warn } from './output.ts';
import { DATA_DIR, RUN_DIR } from './paths.ts';

// PRoot shows the host's /proc: these files replace the parts that tell the machine's size,
// so tools such as free, top, htop and neofetch report the container's limits (like LXCFS does)
export const UPDATE_MS = 1000;
export const LOAD_MS = 5000;
const LOAD_DECAY = [60, 300, 900].map((period) => Math.exp(-LOAD_MS / 1000 / period));
const HZ = 100; // /proc/stat counts in USER_HZ, which is 100 on every Linux system
const MIB = 1048576;
const CPU_DIR = '/sys/devices/system/cpu';
const V1_STAT: Record<string, string> = {
  total_rss: 'anon', total_cache: 'file', total_shmem: 'shmem', total_mapped_file: 'file_mapped',
  total_active_anon: 'active_anon', total_inactive_anon: 'inactive_anon', total_active_file: 'active_file',
  total_inactive_file: 'inactive_file', total_unevictable: 'unevictable',
};

export class CGroup {
  readonly mount: string;
  readonly chain: string[]; // cgroup v2: ours first, then its parents
  readonly v1: Record<string, string>;

  constructor(mount = '/sys/fs/cgroup', proc = '/proc') {
    this.mount = mount;
    const lines = read(path.join(proc, 'self', 'cgroup')).split('\n').filter(Boolean);
    this.chain = this.v2Chain(lines);
    this.v1 = this.chain.length ? {} : this.v1Dirs(lines);
  }

  memoryLimit(): number | undefined {
    if (this.chain.length) return smallest(this.chain.map((folder) => number(path.join(folder, 'memory.max'))));
    return smallest([number(path.join(this.v1Dir('memory'), 'memory.limit_in_bytes')), this.v1Stat().get('hierarchical_memory_limit')]);
  }

  memoryUsage(): number {
    if (this.chain.length) return number(path.join(this.chain[0], 'memory.current')) ?? 0;
    return number(path.join(this.v1Dir('memory'), 'memory.usage_in_bytes')) ?? 0;
  }

  memoryStat(): Map<string, number> {
    if (this.chain.length) return keyValues(read(path.join(this.chain[0], 'memory.stat')));
    return new Map([...this.v1Stat()].filter(([key]) => key in V1_STAT).map(([key, value]) => [V1_STAT[key], value]));
  }

  swap(): [number | undefined, number] { // limit, usage in bytes
    if (this.chain.length) {
      const limit = smallest(this.chain.map((folder) => number(path.join(folder, 'memory.swap.max'))));
      return [limit, number(path.join(this.chain[0], 'memory.swap.current')) ?? 0];
    }
    const memory = this.v1Dir('memory');
    const both = number(path.join(memory, 'memory.memsw.limit_in_bytes'));
    const ram = this.memoryLimit();
    const usage = (number(path.join(memory, 'memory.memsw.usage_in_bytes')) ?? 0) - this.memoryUsage();
    return [both === undefined || ram === undefined ? undefined : Math.max(both - ram, 0), Math.max(usage, 0)];
  }

  cpuQuota(): number | undefined { // in CPUs
    if (this.chain.length) {
      const quotas = this.chain.map((folder) => {
        const [quota, period] = read(path.join(folder, 'cpu.max')).split(/\s+/);
        return quota && quota !== 'max' && Number(period) ? Number(quota) / Number(period) : undefined;
      });
      return smallest(quotas);
    }
    const quota = number(path.join(this.v1Dir('cpu'), 'cpu.cfs_quota_us'));
    const period = number(path.join(this.v1Dir('cpu'), 'cpu.cfs_period_us'));
    return quota && period ? quota / period : undefined;
  }

  cpuTime(): [number, number] | undefined { // user, system in microseconds
    if (this.chain.length) {
      const stat = keyValues(read(path.join(this.chain[0], 'cpu.stat')));
      return stat.has('user_usec') ? [stat.get('user_usec') ?? 0, stat.get('system_usec') ?? 0] : undefined;
    }
    const stat = keyValues(read(path.join(this.v1Dir('cpuacct'), 'cpuacct.stat')));
    return stat.has('user') ? [(stat.get('user') ?? 0) * 10_000, (stat.get('system') ?? 0) * 10_000] : undefined;
  }

  private v2Chain(lines: string[]): string[] {
    const entry = lines.find((line) => line.startsWith('0::'));
    if (entry === undefined || !fs.existsSync(path.join(this.mount, 'cgroup.controllers'))) return [];
    // inside a cgroup namespace the mount is our own cgroup, otherwise ours lies below it
    const below = path.join(this.mount, entry.slice(3));
    const chain = [isDirectory(below) ? below : this.mount];
    while (chain[chain.length - 1] !== this.mount && chain[chain.length - 1].startsWith(`${this.mount}/`)) {
      chain.push(path.dirname(chain[chain.length - 1]));
    }
    return chain;
  }

  private v1Dirs(lines: string[]): Record<string, string> {
    const dirs: Record<string, string> = {};
    for (const line of lines) {
      const [, controllers = '', group = ''] = line.split(':', 3);
      for (const controller of controllers.split(',')) {
        const mount = [path.join(this.mount, controllers), path.join(this.mount, controller)].find(isDirectory);
        if (mount) dirs[controller] = isDirectory(path.join(mount, group)) ? path.join(mount, group) : mount;
      }
    }
    return dirs;
  }

  private v1Dir(controller: string): string {
    return this.v1[controller] ?? this.mount;
  }

  private v1Stat(): Map<string, number> {
    return keyValues(read(path.join(this.v1Dir('memory'), 'memory.stat')));
  }
}

export class ResourceView {
  readonly cgroup: CGroup;
  readonly proc: string;
  readonly cpuDir: string;
  readonly cpus: number;
  readonly cpuIds: number[];
  readonly memory: number | undefined;
  readonly cpuLimited: boolean;
  readonly started: number;
  folder: string | undefined;
  files = new Map<string, string>(); // guest path -> file name in the folder
  private hostBinds: Array<[string, string]> = []; // host path, guest path
  private readonly fds = new Map<string, number>();
  private warned = false;
  private idle = 0;
  private load = [0, 0, 0];
  private tasks = [0, 0, 0]; // running, blocked, all

  constructor(cgroup = new CGroup(), proc = '/proc', folder?: string, cpuDir = CPU_DIR) {
    this.cgroup = cgroup;
    this.proc = proc;
    this.cpuDir = cpuDir;
    const allowed = allowedCpus(proc);
    const quota = cgroup.cpuQuota();
    this.cpus = quota ? Math.max(1, Math.min(allowed.length, Math.ceil(quota))) : allowed.length;
    this.cpuIds = allowed.slice(0, this.cpus);
    this.memory = this.memoryLimit();
    this.cpuLimited = this.cpus < countProcessors(proc);
    this.started = this.containerStart();
    if (this.memory !== undefined) this.files.set('/proc/meminfo', 'meminfo');
    if (this.cpuLimited) {
      this.files.set('/proc/cpuinfo', 'cpuinfo');
      this.files.set(CPU_DIR, 'cpu');
      if (cgroup.cpuTime()) this.files.set('/proc/stat', 'stat');
    }
    if (this.files.size) this.files.set('/proc/loadavg', 'loadavg');
    this.folder = folder;
  }

  summary(): string {
    const parts: string[] = [];
    if (this.memory !== undefined) parts.push(`${Math.floor(this.memory / MIB)} MiB memory`);
    if (this.cpuLimited) {
      const quota = this.cgroup.cpuQuota();
      parts.push(`${this.cpus} CPU${this.cpus === 1 ? '' : 's'}${quota !== undefined && quota < this.cpus ? ` (${Math.round(quota * 100)}%)` : ''}`);
    }
    return parts.join(', ');
  }

  binds(): string[] {
    const own = [...this.files].map(([guest, name]): [string, string] => [path.join(this.folder ?? '', name), guest]);
    return [...own, ...this.hostBinds].map(([host, guest]) => `--bind=${host}:${guest}`);
  }

  environment(): Record<string, string> {
    return this.cpuLimited ? { OMP_NUM_THREADS: String(this.cpus) } : {}; // what nproc reports
  }

  start(): void {
    if (!this.files.size) return;
    try {
      this.folder ??= viewFolder();
      if (this.cpuLimited) {
        this.write('cpuinfo', this.cpuinfo());
        this.cpuDirectory();
      }
      this.update(true, true);
    } catch (error) {
      warn(`The VPS shows the host's resources instead of its limits (${(error as Error).message}).`);
      this.files = new Map();
      this.hostBinds = [];
      return;
    }
    let nextLoad = Date.now() + LOAD_MS;
    setInterval(() => {
      const sample = Date.now() >= nextLoad;
      if (sample) nextLoad += LOAD_MS;
      this.update(sample);
    }, UPDATE_MS).unref();
  }

  meminfo(): string {
    const host = fs.readFileSync(path.join(this.proc, 'meminfo'), 'utf8');
    const hostValues = keyValues(host);
    const stat = this.cgroup.memoryStat();
    const get = (key: string): number => stat.get(key) ?? 0;
    const memory = this.memory ?? 0;
    const total = Math.min(memory, (hostValues.get('MemTotal') ?? 0) * 1024 || memory);
    const free = Math.max(total - this.cgroup.memoryUsage(), 0);
    const [swapLimit, swapUsed] = this.cgroup.swap();
    const hostSwap = (hostValues.get('SwapTotal') ?? 0) * 1024;
    const swapTotal = swapLimit === undefined ? hostSwap : Math.min(swapLimit, hostSwap);
    const values: Record<string, number> = {
      MemTotal: total, MemFree: free,
      MemAvailable: Math.min(total, free + get('active_file') + get('inactive_file') + get('slab_reclaimable')),
      Buffers: 0, Cached: get('file'), SwapCached: 0,
      Active: get('active_anon') + get('active_file'), Inactive: get('inactive_anon') + get('inactive_file'),
      'Active(anon)': get('active_anon'), 'Inactive(anon)': get('inactive_anon'),
      'Active(file)': get('active_file'), 'Inactive(file)': get('inactive_file'),
      Unevictable: get('unevictable'), SwapTotal: swapTotal, SwapFree: Math.max(swapTotal - swapUsed, 0),
      AnonPages: get('anon'), Mapped: get('file_mapped'), Shmem: get('shmem'),
      Slab: get('slab_reclaimable') + get('slab_unreclaimable'),
      SReclaimable: get('slab_reclaimable'), SUnreclaim: get('slab_unreclaimable'),
    };
    return host.replace(/^([^:\n]+):.*$/gm, (line, key: string) =>
      key in values ? `${`${key}:`.padEnd(16)}${String(Math.floor(values[key] / 1024)).padStart(8)} kB` : line);
  }

  cpuinfo(): string {
    const blocks = fs.readFileSync(path.join(this.proc, 'cpuinfo'), 'utf8').replace(/^\n+|\n+$/g, '').split('\n\n');
    const processors = new Map<number, string>();
    for (const block of blocks) {
      const match = /^processor\s*:\s*(\d+)/m.exec(block);
      if (match) processors.set(Number(match[1]), block);
    }
    const chosen = this.cpuIds.filter((cpu) => processors.has(cpu)).map((cpu) => processors.get(cpu) as string);
    const kept = chosen.length ? chosen : [...processors.values()].slice(0, this.cpus);
    const renumbered = kept.map((block, index) => block
      .replace(/^(processor\s*:\s*)\d+/m, `$1${index}`)
      .replace(/^((?:siblings|cpu cores)\s*:\s*)\d+/gm, `$1${this.cpus}`));
    const others = blocks.filter((block) => !/^processor\s*:/m.test(block));
    return `${[...renumbered, ...others].join('\n\n')}\n\n`;
  }

  stat(): string {
    const [user, system] = (this.cgroup.cpuTime() ?? [0, 0]).map((value) => Math.floor((value * HZ) / 1_000_000));
    const elapsed = Number(read(path.join(this.proc, 'uptime')).split(' ')[0]) - this.started;
    this.idle = Math.max(this.idle, Math.floor(elapsed * HZ * this.cpus) - user - system);
    const count = this.cpus;
    const lines = [`cpu  ${user} 0 ${system} ${this.idle} 0 0 0 0 0 0`];
    for (let index = 0; index < count; index++) {
      lines.push(`cpu${index} ${Math.floor(user / count)} 0 ${Math.floor(system / count)} ${Math.floor(this.idle / count)} 0 0 0 0 0 0`);
    }
    const [running, blocked] = this.tasks;
    for (let line of fs.readFileSync(path.join(this.proc, 'stat'), 'utf8').split('\n')) {
      if (!line || line.startsWith('cpu')) continue;
      if (line.startsWith('intr ')) line = line.split(' ').slice(0, 2).join(' ');
      else if (line.startsWith('procs_running ')) line = `procs_running ${running}`;
      else if (line.startsWith('procs_blocked ')) line = `procs_blocked ${blocked}`;
      lines.push(line);
    }
    return `${lines.join('\n')}\n`;
  }

  loadavg(): string {
    const lastPid = read(path.join(this.proc, 'loadavg')).trim().split(/\s+/).pop();
    const [running, , all] = this.tasks;
    return `${this.load.map((value) => value.toFixed(2)).join(' ')} ${Math.max(running, 1)}/${all} ${lastPid}\n`;
  }

  sampleLoad(): void {
    let running = 0;
    let blocked = 0;
    let all = 0;
    for (const pid of fs.readdirSync(this.proc)) {
      if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
      let tasks: string[];
      try {
        tasks = fs.readdirSync(path.join(this.proc, pid, 'task'));
      } catch {
        continue;
      }
      for (const task of tasks) {
        const state = stateOf(path.join(this.proc, pid, 'task', task, 'stat'));
        if (!state) continue; // ended meanwhile
        all++;
        if (state === 'R') running++;
        if (state === 'D') blocked++;
      }
    }
    const active = running + blocked;
    this.load = this.load.map((value, index) => value * LOAD_DECAY[index] + active * (1 - LOAD_DECAY[index]));
    this.tasks = [running, blocked, all];
  }

  write(name: string, text: string): void {
    let fd = this.fds.get(name);
    if (fd === undefined) {
      fd = fs.openSync(path.join(this.folder ?? '', name), fs.constants.O_RDWR | fs.constants.O_CREAT, 0o644);
      this.fds.set(name, fd);
    }
    const data = Buffer.from(text);
    fs.writeSync(fd, data, 0, data.length, 0);
    fs.ftruncateSync(fd, data.length); // rewritten in place: top keeps the file open and reads it again
  }

  // only the CPUs it may use, which is what glibc, lscpu and htop count; the rest is the host's
  private cpuDirectory(): void {
    const folder = path.join(this.folder ?? '', 'cpu');
    fs.rmSync(folder, { recursive: true, force: true }); // may be left from a start with other limits
    fs.mkdirSync(folder);
    const range = this.cpus === 1 ? '0\n' : `0-${this.cpus - 1}\n`;
    const own = (name: string): string | undefined =>
      ['online', 'possible', 'present', 'enabled'].includes(name) ? range : name === 'offline' ? '\n' : undefined;
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.cpuDir);
    } catch {
      // unreadable: the files below and empty CPU folders still give the count
    }
    for (const name of new Set(['online', 'possible', 'present', 'offline', ...names])) {
      const text = own(name);
      if (text !== undefined) fs.writeFileSync(path.join(folder, name), text);
      else if (!/^cpu\d+$/.test(name)) this.mirror(path.join(this.cpuDir, name), name, isDirectory(path.join(this.cpuDir, name)));
    }
    this.cpuIds.forEach((id, index) => this.mirror(path.join(this.cpuDir, `cpu${id}`), `cpu${index}`, true));
  }

  private mirror(host: string, name: string, directory: boolean): void {
    const placeholder = path.join(this.folder ?? '', 'cpu', name); // PRoot binds the host's over it
    if (directory) fs.mkdirSync(placeholder);
    else fs.writeFileSync(placeholder, '');
    if (fs.existsSync(host)) this.hostBinds.push([host, `${CPU_DIR}/${name}`]);
  }

  private update(sampleLoad: boolean, throwErrors = false): void {
    try {
      if (sampleLoad) this.sampleLoad();
      const names = new Set(this.files.values());
      if (names.has('meminfo')) this.write('meminfo', this.meminfo());
      if (names.has('stat')) this.write('stat', this.stat());
      if (names.has('loadavg')) this.write('loadavg', this.loadavg());
    } catch (error) {
      if (throwErrors) throw error;
      if (!this.warned) {
        this.warned = true;
        warn(`Could not update the VPS's resource view: ${(error as Error).message}`);
      }
    }
  }

  private memoryLimit(): number | undefined {
    let limit = this.cgroup.memoryLimit();
    const planned = process.env.SERVER_MEMORY ?? ''; // Pterodactyl's plan in MiB, below its hard limit
    if (/^\d+$/.test(planned) && Number(planned) > 0) limit = Math.min(limit ?? Infinity, Number(planned) * MIB);
    const host = (keyValues(read(path.join(this.proc, 'meminfo'))).get('MemTotal') ?? 0) * 1024;
    return limit !== undefined && (!host || limit < host) ? limit : undefined;
  }

  private containerStart(): number {
    const stat = read(path.join(this.proc, '1', 'stat'));
    const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
    return fields.length > 19 ? Number(fields[19]) / HZ : 0;
  }
}

function viewFolder(): string {
  const shm = '/dev/shm';
  let folder = path.join(RUN_DIR, 'proc');
  try {
    fs.accessSync(shm, fs.constants.W_OK | fs.constants.X_OK); // in memory: rewritten every second
    folder = path.join(shm, `ubuntuproot-${crypto.createHash('sha1').update(DATA_DIR).digest('hex').slice(0, 12)}`);
  } catch {
    // no /dev/shm: keep it with the other runtime files
  }
  fs.mkdirSync(folder, { recursive: true });
  return folder;
}

function allowedCpus(proc: string): number[] {
  const list = /^Cpus_allowed_list:\s*(\S+)/m.exec(read(path.join(proc, 'self', 'status')))?.[1];
  const cpus: number[] = [];
  for (const range of list?.split(',') ?? []) {
    const [first, last = first] = range.split('-').map(Number);
    for (let cpu = first; cpu <= last; cpu++) cpus.push(cpu);
  }
  return cpus.length ? cpus : os.cpus().map((_, index) => index);
}

function countProcessors(proc: string): number {
  return (read(path.join(proc, 'cpuinfo')).match(/^processor\s*:/gm) ?? []).length || os.cpus().length || 1;
}

function smallest(values: Array<number | undefined>): number | undefined {
  const present = values.filter((value): value is number => value !== undefined);
  return present.length ? Math.min(...present) : undefined;
}

function number(file: string): number | undefined {
  const text = read(file).trim();
  if (!/^\d+$/.test(text)) return undefined;
  const value = Number(text);
  return value < 2 ** 62 ? value : undefined; // cgroup v1 writes a huge number for "no limit"
}

function keyValues(text: string): Map<string, number> {
  const values = new Map<string, number>();
  for (const line of text.split('\n')) {
    const [key, value] = line.replace(':', ' ').trim().split(/\s+/);
    if (key && /^\d+$/.test(value ?? '')) values.set(key, Number(value));
  }
  return values;
}

function stateOf(file: string): string {
  const stat = read(file);
  return stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[0] ?? '';
}

function isDirectory(file: string): boolean {
  return fs.statSync(file, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

function read(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}
