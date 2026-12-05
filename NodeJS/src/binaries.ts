import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { Arch } from './arch.ts';
import * as net from './net.ts';
import { Fatal, say, warn } from './output.ts';
import { BIN_DIR } from './paths.ts';
import { gunzip, readMember } from './unpack.ts';

const PROOT_RELEASE = 'https://github.com/proot-me/proot/releases/latest/download/';
const PROOT_GITLAB = 'https://proot.gitlab.io/proot/bin/proot';
const ALPINE_REPO = 'https://dl-cdn.alpinelinux.org/alpine/latest-stable/community/';
const TTYD_RELEASE = 'https://github.com/tsl0922/ttyd/releases/latest/download/';

type Source = [name: string, fetchInto: (dest: string) => Promise<void>];

export async function ensureProot(arch: Arch): Promise<string> {
  const file = path.join(BIN_DIR, 'proot');
  if (!fs.existsSync(file)) {
    say('Downloading PRoot…');
    const sources: Source[] = [];
    if (arch.machine === 'x86_64') {
      sources.push(['github.com/proot-me', (dest) => downloadRelease(PROOT_RELEASE, 'proot', dest)]);
      sources.push(['proot.gitlab.io', (dest) => net.download(PROOT_GITLAB, dest)]);
    }
    sources.push(['Alpine Linux', (dest) => downloadAlpineFile(arch, 'proot-static', 'usr/bin/proot.static', dest)]);
    await install(file, sources);
  }
  return file;
}

export async function ensureTtyd(arch: Arch): Promise<string | undefined> {
  const file = path.join(BIN_DIR, 'ttyd');
  if (fs.existsSync(file)) return file;
  const consequence = 'No web terminal, and SSH and the console run without a terminal.';
  if (!arch.ttyd) {
    warn(`There is no ttyd build for this CPU. ${consequence}`);
    return undefined;
  }
  say('Downloading ttyd (terminal)…');
  try {
    await install(file, [['github.com/tsl0922', (dest) => downloadRelease(TTYD_RELEASE, `ttyd.${arch.ttyd}`, dest)]]);
    return file;
  } catch (error) {
    if (!(error instanceof Fatal)) throw error;
    warn(`${error.message}\n  ${consequence}`);
    return undefined;
  }
}

async function install(file: string, sources: Source[]): Promise<void> {
  const staging = `${file}.new`;
  const problems: string[] = [];
  for (const [name, fetchInto] of sources) {
    try {
      await fetchInto(staging);
      if (!isElf(staging)) throw new Error('not a Linux executable');
      fs.chmodSync(staging, 0o755);
      fs.renameSync(staging, file);
      return;
    } catch (error) {
      problems.push(`${name}: ${net.reason(error)}`);
    }
  }
  fs.rmSync(staging, { force: true });
  throw new Fatal(`Could not download ${path.basename(file)}:\n  ${problems.join('\n  ')}`);
}

function isElf(file: string): boolean {
  const head = Buffer.alloc(4);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, head, 0, 4, 0);
  } finally {
    fs.closeSync(fd);
  }
  return head.toString('latin1') === '\x7fELF';
}

async function downloadRelease(base: string, asset: string, dest: string): Promise<void> {
  let sums = new Map<string, string>();
  try {
    sums = parseSha256Sums((await net.fetchBuffer(`${base}SHA256SUMS`)).toString('utf8'));
  } catch {
    // older releases publish no checksums
  }
  await net.download(base + asset, dest, sums.get(asset));
}

export function parseSha256Sums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const line of text.split('\n')) {
    const [hash, name] = line.trim().split(/\s+/);
    if (name && /^[0-9a-f]{64}$/i.test(hash)) sums.set(name.replace(/^\*/, ''), hash.toLowerCase());
  }
  return sums;
}

async function downloadAlpineFile(arch: Arch, pkg: string, member: string, dest: string): Promise<void> {
  const repo = `${ALPINE_REPO}${arch.alpine}/`;
  const index = await readMember(gunzip(Readable.from([await net.fetchBuffer(`${repo}APKINDEX.tar.gz`)])), 'APKINDEX');
  const record = index
    .toString('utf8')
    .split('\n\n')
    .map((text) => new Map(text.split('\n').filter((line) => line[1] === ':').map((line) => [line[0], line.slice(2)])))
    .find((fields) => fields.get('P') === pkg);
  if (!record) throw new Error(`${pkg} is not in the Alpine repository for ${arch.alpine}`);
  const apk = `${dest}.apk`;
  await net.download(`${repo}${pkg}-${record.get('V')}.apk`, apk);
  try {
    fs.writeFileSync(dest, await readMember(gunzip(fs.createReadStream(apk)), member));
  } finally {
    fs.rmSync(apk, { force: true });
  }
}
