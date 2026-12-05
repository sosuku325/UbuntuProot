import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import type { Readable } from 'node:stream';
import type { Guest } from './guest.ts';
import { sleep } from './net.ts';

export class Processes {
  private readonly tracer: string;
  private readonly running = new Set<ChildProcess>();

  constructor(proot: string) {
    this.tracer = proot;
  }

  spawn(argv: readonly string[], options: SpawnOptions): ChildProcess {
    // own session: the panel's stop signal to our process group must not reach them
    const child = spawn(argv[0], argv.slice(1), { ...options, detached: true });
    this.running.add(child);
    const forget = (): void => void this.running.delete(child);
    child.once('exit', forget).once('error', forget);
    return child;
  }

  async stopAll(grace = 3000): Promise<void> { // PRoot ignores SIGTERM: signal what it traces
    // also when vps/bin/proot was deleted meanwhile, to be updated
    const tracers = new Set(pids().filter((pid) => [this.tracer, `${this.tracer} (deleted)`].includes(executable(pid))));
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      const victims = pids().filter((pid) => tracers.has(tracerOf(pid)));
      for (const pid of victims) kill(pid, signal);
      const deadline = Date.now() + grace;
      while (signal === 'SIGTERM' && Date.now() < deadline && victims.some(alive)) await sleep(100);
    }
    for (const pid of tracers) kill(pid, 'SIGKILL');
    for (const child of this.running) child.kill('SIGKILL');
    const deadline = Date.now() + 2000;
    while (this.running.size && Date.now() < deadline) await sleep(50);
  }
}

export interface GuestRun {
  readonly child: ChildProcess;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly status: Promise<number>; // the command's own exit status: PRoot runs on while background jobs do
}

export function runInGuest(guest: Guest, processes: Processes, argv: readonly string[], env: Record<string, string> = {}): GuestRun {
  const wrapper = ['/bin/sh', '-c', '"$@" 3>&-; s=$?; echo $s >&3; exit $s', 'sh', ...argv];
  const child = processes.spawn(guest.command(wrapper), { env: { ...guest.environment(), ...env }, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
  const status = new Promise<number>((resolve) => {
    let text = '';
    (child.stdio[3] as Readable).on('data', (chunk: Buffer) => {
      text += chunk.toString();
      if (text.includes('\n')) resolve(Number(text.trim()) || 0);
    });
    child.once('exit', (code, signal) => resolve(code ?? (signal ? 255 : 0)));
    child.once('error', () => resolve(255));
  });
  return { child, stdout: child.stdout as Readable, stderr: child.stderr as Readable, status };
}

export function pids(): number[] {
  return fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name)).map(Number);
}

export function children(parent: number | undefined): number[] {
  return parent ? pids().filter((pid) => statFields(pid)[1] === String(parent)) : [];
}

export function foregroundGroup(pid: number): number {
  return Number(statFields(pid)[5] ?? 0);
}

export function kill(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return; // 0 would mean our own process group
  try {
    process.kill(pid, signal);
  } catch {
    // already gone
  }
}

function executable(pid: number): string {
  try {
    return fs.readlinkSync(`/proc/${pid}/exe`);
  } catch {
    return '';
  }
}

function tracerOf(pid: number): number {
  try {
    const match = /^TracerPid:\s*(\d+)/m.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
    return match ? Number(match[1]) : 0;
  } catch {
    return 0;
  }
}

function statFields(pid: number): string[] {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 1).trim().split(' ');
  } catch {
    return [];
  }
}

function alive(pid: number): boolean {
  const state = statFields(pid)[0];
  return state !== undefined && state !== 'Z';
}
