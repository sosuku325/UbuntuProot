import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, it } from 'node:test';
import { CGroup, ResourceView } from '../../src/resources.ts';

const MIB = 1048576;
const MEMINFO = `MemTotal:       16384000 kB
MemFree:         1000000 kB
MemAvailable:    8000000 kB
Buffers:          100000 kB
Cached:          5000000 kB
SwapTotal:       4194304 kB
SwapFree:        4194304 kB
SReclaimable:     200000 kB
HugePages_Total:       0
Hugepagesize:       2048 kB
`;
const CPUINFO = Array.from({ length: 16 }, (_, cpu) => `processor\t: ${cpu}\nmodel name\t: Test CPU\nsiblings\t: 16\ncpu cores\t: 8\n\n`).join('');
const STAT = 'cpu  900 0 900 90000 0 0 0 0 0 0\ncpu0 100 0 100 10000 0 0 0 0 0 0\nintr 12345 1 2 3\nctxt 999\nbtime 1700000000\nprocesses 500\nprocs_running 7\nprocs_blocked 2\n';
const CGROUP_V2: Record<string, string> = {
  'cgroup.controllers': 'cpu memory pids',
  'memory.max': String(256 * MIB), 'memory.current': String(100 * MIB),
  'memory.stat': 'anon 50000000\nfile 40000000\nactive_anon 50000000\nactive_file 10000000\ninactive_file 20000000\nslab_reclaimable 1000000\nslab_unreclaimable 500000\n',
  'memory.swap.max': '0', 'memory.swap.current': '0',
  'cpu.max': '20000 100000',
  'cpu.stat': 'usage_usec 3000000\nuser_usec 2000000\nsystem_usec 1000000\n',
};

let cgroup: string;
let proc: string;
let out: string;
let cpus: string;
let savedMemory: string | undefined;

function write(folder: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
    fs.writeFileSync(path.join(folder, name), text);
  }
}

beforeEach(() => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'resources-'));
  [cgroup, proc, out, cpus] = ['cgroup', 'proc', 'out', 'cpu'].map((name) => path.join(base, name));
  fs.mkdirSync(out);
  write(cpus, { online: '0-15\n', possible: '0-15\n', kernel_max: '511\n', 'vulnerabilities/spectre_v2': 'Mitigation\n' });
  for (let cpu = 0; cpu < 16; cpu++) write(cpus, { [`cpu${cpu}/topology/core_id`]: `${cpu}\n` });
  write(cgroup, CGROUP_V2);
  write(proc, {
    'self/cgroup': '0::/\n', 'self/status': 'Name:\ttest\nCpus_allowed_list:\t0-15\n',
    meminfo: MEMINFO, cpuinfo: CPUINFO, stat: STAT, uptime: '1000.00 5000.00\n', loadavg: '3.00 2.00 1.00 5/300 4321\n',
    '1/stat': `1 (init) S ${Array(18).fill('0').join(' ')} 50000 0\n`, // starts 500 s after boot
    '10/task/10/stat': '10 (busy) R 1\n', '11/task/11/stat': '11 (idle) S 1\n',
  });
  savedMemory = process.env.SERVER_MEMORY;
  delete process.env.SERVER_MEMORY;
});

afterEach(() => {
  fs.rmSync(path.dirname(cgroup), { recursive: true, force: true });
  if (savedMemory !== undefined) process.env.SERVER_MEMORY = savedMemory;
});

const view = (): ResourceView => new ResourceView(new CGroup(cgroup, proc), proc, out, cpus);

it('reads cgroup v2', () => {
  const group = new CGroup(cgroup, proc);
  assert.equal(group.memoryLimit(), 256 * MIB);
  assert.equal(group.cpuQuota(), 0.2);
  assert.deepEqual(group.cpuTime(), [2000000, 1000000]);
  assert.deepEqual(group.swap(), [0, 0]);
});

it('reads cgroup v1', () => {
  fs.writeFileSync(path.join(proc, 'self/cgroup'), '5:memory:/\n4:cpu,cpuacct:/\n');
  fs.rmSync(path.join(cgroup, 'cgroup.controllers'));
  write(cgroup, {
    'memory/memory.limit_in_bytes': String(512 * MIB), 'memory/memory.usage_in_bytes': String(10 * MIB),
    'memory/memory.stat': 'total_cache 1000\ntotal_rss 2000\nhierarchical_memory_limit 9223372036854771712\n',
    'cpu,cpuacct/cpu.cfs_quota_us': '150000', 'cpu,cpuacct/cpu.cfs_period_us': '100000', 'cpu,cpuacct/cpuacct.stat': 'user 300\nsystem 100\n',
  });
  const group = new CGroup(cgroup, proc);
  assert.equal(group.memoryLimit(), 512 * MIB);
  assert.deepEqual(Object.fromEntries(group.memoryStat()), { file: 1000, anon: 2000 });
  assert.equal(group.cpuQuota(), 1.5);
  assert.deepEqual(group.cpuTime(), [3000000, 1000000]);
});

it('shows the memory limit', () => {
  const meminfo = view().meminfo();
  const kb = (key: string): number => Number(new RegExp(`^${key.replace(/[()]/g, '\\$&')}:\\s+(\\d+)`, 'm').exec(meminfo)?.[1]);
  assert.equal(kb('MemTotal'), 256 * 1024);
  assert.equal(kb('MemFree'), 156 * 1024);
  assert.equal(kb('MemAvailable'), Math.floor((156 * MIB + 31000000) / 1024));
  assert.equal(kb('Cached'), Math.floor(40000000 / 1024));
  assert.deepEqual([kb('SwapTotal'), kb('SwapFree'), kb('Buffers')], [0, 0, 0]);
  assert.match(meminfo, /^HugePages_Total:       0$/m);
  assert.match(meminfo, /^MemTotal:         262144 kB$/m);
});

it('shows the Pterodactyl plan instead of its headroom', () => {
  process.env.SERVER_MEMORY = '200';
  assert.equal(view().memory, 200 * MIB);
});

it('shows the CPU limit', () => {
  const resources = view();
  assert.deepEqual([resources.cpus, resources.cpuLimited], [1, true]);
  assert.deepEqual(resources.environment(), { OMP_NUM_THREADS: '1' });
  const cpuinfo = resources.cpuinfo();
  assert.equal(cpuinfo.match(/processor/g)?.length, 1);
  assert.ok(cpuinfo.includes('processor\t: 0\n') && cpuinfo.includes('siblings\t: 1\n'));
  resources.sampleLoad();
  const stat = resources.stat().split('\n');
  assert.equal(stat[0], `cpu  200 0 100 ${500 * 100 - 300} 0 0 0 0 0 0`);
  assert.deepEqual(stat.filter((line) => line.startsWith('cpu')).map((line) => line.split(' ')[0]), ['cpu', 'cpu0']);
  assert.ok(stat.includes('intr 12345') && stat.includes('procs_running 1'));
  assert.equal(resources.summary(), '256 MiB memory, 1 CPU at 20%');
});

it('shows only the CPUs it may use in /sys', () => {
  fs.writeFileSync(path.join(proc, 'self/status'), 'Cpus_allowed_list:\t4-15\n');
  fs.writeFileSync(path.join(cgroup, 'cpu.max'), '150000 100000');
  const resources = view();
  resources.start();
  const shown = path.join(out, 'cpu');
  assert.deepEqual(fs.readdirSync(shown).sort(), ['cpu0', 'cpu1', 'kernel_max', 'offline', 'online', 'possible', 'present', 'vulnerabilities']);
  assert.deepEqual(['online', 'possible', 'present', 'offline'].map((name) => fs.readFileSync(path.join(shown, name), 'utf8')), ['0-1\n', '0-1\n', '0-1\n', '\n']);
  assert.ok(fs.statSync(path.join(shown, 'vulnerabilities')).isDirectory());
  const binds = resources.binds();
  for (const [host, guest] of [[shown, ''], [`${cpus}/cpu4`, '/cpu0'], [`${cpus}/cpu5`, '/cpu1'], [`${cpus}/kernel_max`, '/kernel_max'], [`${cpus}/vulnerabilities`, '/vulnerabilities']]) {
    assert.ok(binds.includes(`--bind=${host}:/sys/devices/system/cpu${guest}`), `${host} in ${binds.join(' ')}`);
  }
  assert.ok(!binds.some((bind) => bind.includes('/online:') || bind.includes('/cpu/cpu6:')));
});

it('counts only this container in the load average', () => {
  const resources = view();
  resources.sampleLoad();
  const [one, , fifteen, tasks, lastPid] = resources.loadavg().trim().split(' ');
  assert.equal(tasks, '1/2');
  assert.equal(lastPid, '4321');
  assert.ok(Number(one) > Number(fifteen));
});

it('rewrites files in place', () => {
  const resources = view();
  resources.start();
  const inode = fs.statSync(path.join(out, 'meminfo')).ino;
  resources.write('meminfo', 'short\n');
  assert.equal(fs.statSync(path.join(out, 'meminfo')).ino, inode);
  assert.equal(fs.readFileSync(path.join(out, 'meminfo'), 'utf8'), 'short\n');
  assert.ok(resources.binds().includes(`--bind=${path.join(out, 'meminfo')}:/proc/meminfo`));
});

it('changes nothing without limits', () => {
  write(cgroup, { 'memory.max': 'max', 'cpu.max': 'max 100000' });
  const resources = view();
  assert.deepEqual([resources.files.size, resources.binds(), resources.environment()], [0, [], {}]);
});
