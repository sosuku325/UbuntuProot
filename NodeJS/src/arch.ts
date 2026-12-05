import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { Fatal } from './output.ts';

export interface Arch {
  readonly machine: string;
  readonly docker: string;
  readonly variant: string;
  readonly alpine: string;
  readonly ttyd: string;
}

export const ARCHES: readonly Arch[] = [
  { machine: 'x86_64', docker: 'amd64', variant: '', alpine: 'x86_64', ttyd: 'x86_64' },
  { machine: 'aarch64', docker: 'arm64', variant: 'v8', alpine: 'aarch64', ttyd: 'aarch64' },
  { machine: 'armv7l', docker: 'arm', variant: 'v7', alpine: 'armv7', ttyd: 'armhf' },
  { machine: 'armv6l', docker: 'arm', variant: 'v6', alpine: 'armhf', ttyd: 'arm' },
  { machine: 'i686', docker: '386', variant: '', alpine: 'x86', ttyd: 'i686' },
  { machine: 'riscv64', docker: 'riscv64', variant: '', alpine: 'riscv64', ttyd: '' },
  { machine: 'loongarch64', docker: 'loong64', variant: '', alpine: 'loongarch64', ttyd: '' },
];
const ALIASES: Record<string, string> = { amd64: 'x86_64', arm64: 'aarch64', armv8l: 'armv7l', i386: 'i686', i586: 'i686' };

export function detect(): Arch {
  // os.machine() is missing before Node 18.9
  const raw = (typeof os.machine === 'function' ? os.machine() : execFileSync('uname', ['-m'], { encoding: 'utf8' }))
    .trim()
    .toLowerCase();
  const machine = ALIASES[raw] ?? raw;
  const arch = ARCHES.find((candidate) => candidate.machine === machine);
  if (!arch) throw new Fatal(`This CPU (${machine}) is not supported: there is no PRoot build for it.`);
  return arch;
}
