import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline, type Readable, type Transform } from 'node:stream';
import zlib from 'node:zlib';
import { Fatal } from './output.ts';

const WHITEOUT = '.wh.'; // image layers mark deleted files and directories with these
const OPAQUE = '.wh..wh..opq';
const BLOCK = 512;
const SKIPPED_TYPES = new Set(['3', '4', '6', 'V']); // devices, FIFOs, volume labels

export interface TarMember {
  readonly name: string;
  readonly linkname: string;
  readonly type: string;
  readonly mode: number;
  readonly mtime: number;
  readonly size: number;
  data(): AsyncGenerator<Buffer>;
}

export async function extractTar(archive: string, root: string, whiteouts = false): Promise<number> {
  let skipped = 0;
  const directories: Array<[string, number, number]> = [];
  const created = new Set<string>();
  const createdDirs = new Set<string>();
  for await (const member of readTar(decompress(archive))) {
    const name = memberPath(member.name);
    if (name === null || SKIPPED_TYPES.has(member.type)) continue;
    if (path.posix.basename(name).startsWith(WHITEOUT)) {
      if (whiteouts) applyWhiteout(root, name, created, createdDirs);
      continue;
    }
    try {
      const target = resolveInRoot(root, name, false); // links can't lead outside root
      remove(target, member.type === '5');
      if (member.type === '5') {
        fs.mkdirSync(target, { recursive: true });
        directories.push([target, member.mode, member.mtime]);
      } else {
        await unpackEntry(member, root, target);
      }
      markCreated(name, member.type === '5', created, createdDirs);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (code === 'ENOSPC' || code === 'EDQUOT') throw new Fatal('Not enough disk space to unpack the system.');
      if (!/^E[A-Z]+$/.test(code)) throw error;
      skipped++;
    }
  }
  for (const [directory, mode, mtime] of directories) { // last, so they stay writable while unpacking
    try {
      fs.chmodSync(directory, (mode & 0o7777) | 0o700);
      fs.utimesSync(directory, mtime, mtime);
    } catch {
      // keep going: only metadata
    }
  }
  return skipped;
}

async function unpackEntry(member: TarMember, root: string, target: string): Promise<void> {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (member.type === '2') return fs.symlinkSync(member.linkname, target);
  if (member.type === '1') {
    const source = memberPath(member.linkname);
    if (source === null) throw errno('EINVAL', `link outside the archive: ${member.linkname}`);
    return fs.linkSync(resolveInRoot(root, source, false), target);
  }
  if (member.type === 'S') throw errno('ENOTSUP', 'sparse files are not supported');
  const fd = fs.openSync(target, 'w', 0o600);
  try {
    for await (const chunk of member.data()) writeAll(fd, chunk);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(target, member.mode & 0o7777);
  fs.utimesSync(target, member.mtime, member.mtime);
}

function applyWhiteout(root: string, name: string, created: Set<string>, createdDirs: Set<string>): void {
  const slash = name.lastIndexOf('/');
  const parent = slash < 0 ? '' : name.slice(0, slash);
  const base = name.slice(slash + 1);
  if (base === OPAQUE) return clearLowerLayers(root, parent, created, createdDirs);
  const hidden = parent ? `${parent}/${base.slice(WHITEOUT.length)}` : base.slice(WHITEOUT.length);
  if (!created.has(hidden)) remove(resolveInRoot(root, hidden, false));
}

// entries of this layer may come before its whiteouts, so only what lower layers left is removed
function clearLowerLayers(root: string, directory: string, created: Set<string>, createdDirs: Set<string>): void {
  const host = resolveInRoot(root, directory);
  let children: string[];
  try {
    children = fs.readdirSync(host);
  } catch {
    return;
  }
  for (const child of children) {
    const name = directory ? `${directory}/${child}` : child;
    if (createdDirs.has(name)) clearLowerLayers(root, name, created, createdDirs);
    else if (!created.has(name)) remove(path.join(host, child));
  }
}

function markCreated(name: string, isDirectory: boolean, created: Set<string>, createdDirs: Set<string>): void {
  created.add(name);
  if (isDirectory) createdDirs.add(name);
  for (let slash = name.indexOf('/'); slash >= 0; slash = name.indexOf('/', slash + 1)) createdDirs.add(name.slice(0, slash));
}

export function decompress(file: string): Readable {
  const head = Buffer.alloc(6);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, head, 0, head.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (head[0] === 0x1f && head[1] === 0x8b) return gunzip(fs.createReadStream(file));
  if (head.readUInt32LE(0) === 0xfd2fb528) {
    const createZstd = (zlib as { createZstdDecompress?: () => Transform }).createZstdDecompress;
    if (!createZstd) throw new Fatal('This system image is compressed with zstd, which needs Node.js 22.15 or newer.');
    return through(fs.createReadStream(file), createZstd());
  }
  if (head.equals(Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]))) return external(file, 'xz', [['xz', '-dc'], ['unxz', '-c']]);
  if (head.toString('latin1', 0, 3) === 'BZh') return external(file, 'bzip2', [['bzip2', '-dc'], ['bunzip2', '-c']]);
  return fs.createReadStream(file);
}

export function gunzip(source: Readable): Readable {
  return through(source, zlib.createGunzip());
}

function through(source: Readable, transform: Transform): Readable {
  return pipeline(source, transform, () => {
    // errors reach the reader through the destroyed transform
  });
}

function external(file: string, format: string, commands: string[][]): Readable {
  const command = commands.find(([name]) => which(name));
  if (!command) throw new Fatal(`This archive is compressed with ${format}. Install ${format} or use a .tar.gz file.`);
  const input = fs.openSync(file, 'r');
  const child = spawn(command[0], command.slice(1), { stdio: [input, 'pipe', 'ignore'] });
  fs.closeSync(input);
  const output = child.stdout as Readable;
  child.once('error', (error) => output.destroy(error));
  child.on('exit', (code) => {
    if (code) output.destroy(new Error(`${command[0]} failed with exit status ${code}`));
  });
  return output;
}

function which(name: string): boolean {
  return (process.env.PATH ?? '').split(':').some((directory) => {
    try {
      fs.accessSync(path.join(directory, name), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

export async function readMember(stream: Readable, wanted: string): Promise<Buffer> {
  for await (const member of readTar(stream)) {
    if (memberPath(member.name) !== wanted) continue;
    const chunks: Buffer[] = [];
    for await (const chunk of member.data()) chunks.push(chunk);
    return Buffer.concat(chunks);
  }
  throw new Error(`${wanted} is missing from the archive`);
}

export async function* readTar(stream: Readable): AsyncGenerator<TarMember> {
  const reader = new ByteReader(stream);
  try {
    const global = new Map<string, string>();
    let extended = new Map<string, string>();
    let longName: string | undefined;
    let longLink: string | undefined;
    for (;;) {
      const block = await reader.read(BLOCK);
      if (!block || block.every((byte) => byte === 0)) return;
      const header = parseHeader(block);
      const size = extended.has('size') ? Number(extended.get('size')) : header.size;
      const padding = (BLOCK - (size % BLOCK)) % BLOCK;
      if ('xgLK'.includes(header.type)) {
        const body = Buffer.concat(await collect(reader.chunks(size)));
        await reader.skip(padding);
        if (header.type === 'x') extended = parsePax(body);
        else if (header.type === 'g') for (const [key, value] of parsePax(body)) global.set(key, value);
        else if (header.type === 'L') longName = cString(body);
        else longLink = cString(body);
        continue;
      }
      const attributes = new Map([...global, ...extended]);
      const mtime = attributes.get('mtime');
      let consumed = 0;
      yield {
        name: attributes.get('path') ?? longName ?? header.name,
        linkname: attributes.get('linkpath') ?? longLink ?? header.linkname,
        type: header.type,
        mode: header.mode,
        mtime: mtime === undefined ? header.mtime : Math.floor(Number(mtime)),
        size,
        async *data() {
          for await (const chunk of reader.chunks(size - consumed)) {
            consumed += chunk.length;
            yield chunk;
          }
        },
      };
      await reader.skip(size - consumed + padding);
      extended = new Map();
      longName = longLink = undefined;
    }
  } finally {
    reader.close();
  }
}

class ByteReader {
  private readonly iterator: AsyncIterator<Buffer>;
  private buffer: Buffer = Buffer.alloc(0);
  private ended = false;

  constructor(stream: Readable) {
    this.iterator = stream[Symbol.asyncIterator]();
  }

  async read(size: number): Promise<Buffer | undefined> {
    while (this.buffer.length < size && (await this.fill()));
    if (!this.buffer.length) return undefined;
    if (this.buffer.length < size) throw new Error('unexpected end of archive');
    return this.take(size);
  }

  async *chunks(size: number): AsyncGenerator<Buffer> {
    while (size > 0) {
      if (!this.buffer.length && !(await this.fill())) throw new Error('unexpected end of archive');
      const piece = this.take(Math.min(size, this.buffer.length));
      size -= piece.length;
      yield piece;
    }
  }

  async skip(size: number): Promise<void> {
    await collect(this.chunks(size), false);
  }

  close(): void {
    void this.iterator.return?.();
  }

  private async fill(): Promise<boolean> {
    if (this.ended) return false;
    const next = await this.iterator.next();
    if (next.done) {
      this.ended = true;
      return false;
    }
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, next.value]) : next.value;
    return true;
  }

  private take(size: number): Buffer {
    const piece = this.buffer.subarray(0, size);
    this.buffer = this.buffer.subarray(size);
    return piece;
  }
}

async function collect(chunks: AsyncGenerator<Buffer>, keep = true): Promise<Buffer[]> {
  const kept: Buffer[] = [];
  for await (const chunk of chunks) if (keep) kept.push(chunk);
  return kept;
}

function parseHeader(block: Buffer) {
  let unsigned = 0;
  let signed = 0;
  for (let index = 0; index < BLOCK; index++) {
    const byte = index >= 148 && index < 156 ? 0x20 : block[index];
    unsigned += byte;
    signed += byte > 127 ? byte - 256 : byte;
  }
  const checksum = parseNumber(block, 148, 8);
  if (checksum !== unsigned && checksum !== signed) throw new Error('not a valid tar archive (bad header checksum)');
  let name = cString(block.subarray(0, 100));
  if (block.toString('latin1', 257, 263) === 'ustar\0') {
    const prefix = cString(block.subarray(345, 500));
    if (prefix) name = `${prefix}/${name}`;
  }
  return {
    name,
    mode: parseNumber(block, 100, 8),
    size: parseNumber(block, 124, 12),
    mtime: parseNumber(block, 136, 12),
    type: block[156] ? String.fromCharCode(block[156]) : '0',
    linkname: cString(block.subarray(157, 257)),
  };
}

function parseNumber(block: Buffer, offset: number, length: number): number {
  if (block[offset] & 0x80) { // base-256, for values too big for octal
    let value = block[offset] & 0x7f;
    for (let index = offset + 1; index < offset + length; index++) value = value * 256 + block[index];
    return value;
  }
  return parseInt(block.toString('latin1', offset, offset + length).replace(/[\0 ]+/g, ' ').trim() || '0', 8) || 0;
}

function parsePax(data: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  for (let offset = 0; offset < data.length; ) {
    const space = data.indexOf(0x20, offset);
    const length = space < 0 ? 0 : Number(data.toString('latin1', offset, space));
    if (!(length > 0)) break;
    const record = data.toString('utf8', space + 1, offset + length - 1);
    const equals = record.indexOf('=');
    if (equals > 0) records.set(record.slice(0, equals), record.slice(equals + 1));
    offset += length;
  }
  return records;
}

function cString(bytes: Buffer): string {
  const end = bytes.indexOf(0);
  return bytes.toString('utf8', 0, end < 0 ? bytes.length : end);
}

function memberPath(name: string): string | null {
  const parts = name.split('/').filter((part) => part !== '' && part !== '.');
  return parts.length && !parts.includes('..') ? parts.join('/') : null;
}

export function resolveParts(root: string, guestPath: string, followLast = true): string[] {
  const parts: string[] = [];
  const pending = guestPath.split('/').filter((part) => part !== '' && part !== '.');
  let hops = 0;
  while (pending.length) {
    const name = pending.shift() as string;
    if (name === '..') {
      parts.pop();
      continue;
    }
    const host = path.join(root, ...parts, name);
    if ((pending.length || followLast) && isSymlink(host)) {
      if (++hops > 40) throw errno('ELOOP', `too many levels of symbolic links: ${guestPath}`);
      const target = fs.readlinkSync(host);
      if (target.startsWith('/')) parts.length = 0;
      pending.unshift(...target.split('/').filter((part) => part !== '' && part !== '.'));
      continue;
    }
    parts.push(name);
  }
  return parts;
}

export function resolveInRoot(root: string, guestPath: string, followLast = true): string {
  return path.join(root, ...resolveParts(root, guestPath, followLast));
}

export function remove(target: string, keepDirectory = false): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return;
  }
  if (!stat.isDirectory()) return fs.unlinkSync(target);
  if (keepDirectory) return;
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EACCES' && code !== 'EPERM') throw error;
    makeWritable(target);
    fs.rmSync(target, { recursive: true, force: true });
  }
}

function makeWritable(directory: string): void {
  fs.chmodSync(directory, 0o700);
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) makeWritable(path.join(directory, entry.name));
  }
}

function isSymlink(file: string): boolean {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

function writeAll(fd: number, data: Buffer): void {
  for (let offset = 0; offset < data.length; ) offset += fs.writeSync(fd, data, offset);
}

function errno(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}
