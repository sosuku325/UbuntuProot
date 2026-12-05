import fs from 'node:fs';
import path from 'node:path';
import ssh2 from 'ssh2';
import type { Attributes, FileEntry, SFTPWrapper } from 'ssh2';
import { GUEST_HOME } from './guest.ts';
import { resolveInRoot, resolveParts } from './unpack.ts';

const { OPEN_MODE, STATUS_CODE } = ssh2.utils.sftp;
const READDIR_BATCH = 100;
const SIX_MONTHS_S = 15_552_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

type Handle = { file: fs.promises.FileHandle } | { entries: FileEntry[] };

export function serveSftp(sftp: SFTPWrapper, root: string): void {
  const handles = new Map<number, Handle>();
  let nextHandle = 0;
  let closed = false;
  const host = (guestPath: string, follow = true): string => resolveInRoot(root, path.posix.resolve(GUEST_HOME, guestPath), follow);
  const open = (handle: Handle): Buffer => {
    const id = Buffer.alloc(4);
    id.writeUInt32BE(nextHandle);
    handles.set(nextHandle++, handle);
    return id;
  };
  const lookup = (id: Buffer): Handle | undefined => (id.length === 4 ? handles.get(id.readUInt32BE(0)) : undefined);
  const fileOf = (id: Buffer): fs.promises.FileHandle => {
    const handle = lookup(id);
    if (!handle || !('file' in handle)) throw Object.assign(new Error('invalid handle'), { code: 'EBADF' });
    return handle.file;
  };
  const respond = (request: number, work: () => Promise<void>): void => {
    work().catch((error: NodeJS.ErrnoException) => sftp.status(request, statusOf(error), error.message));
  };
  const ok = (request: number) => () => sftp.status(request, STATUS_CODE.OK);

  sftp.on('OPEN', (request, filename, flags, attrs) => respond(request, async () => {
    const file = await fs.promises.open(host(filename), openFlags(flags), modeOf(attrs, 0o644));
    if (closed) return void (await file.close()); // the client left while it was opening
    sftp.handle(request, open({ file }));
  }));
  sftp.on('READ', (request, id, offset, length) => respond(request, async () => {
    const buffer = Buffer.alloc(Math.min(length, 256 * 1024));
    const { bytesRead } = await fileOf(id).read(buffer, 0, buffer.length, offset);
    if (bytesRead) sftp.data(request, buffer.subarray(0, bytesRead));
    else sftp.status(request, STATUS_CODE.EOF);
  }));
  sftp.on('WRITE', (request, id, offset, data) => respond(request, async () => {
    for (let written = 0; written < data.length; ) {
      written += (await fileOf(id).write(data, written, data.length - written, offset + written)).bytesWritten;
    }
    sftp.status(request, STATUS_CODE.OK);
  }));
  sftp.on('FSTAT', (request, id) => respond(request, async () => sftp.attrs(request, attributes(await fileOf(id).stat()))));
  sftp.on('FSETSTAT', (request, id, attrs) => respond(request, () => applyAttributes(fileOf(id), attrs).then(ok(request))));
  sftp.on('CLOSE', (request, id) => respond(request, async () => {
    const handle = lookup(id);
    if (!handle) throw Object.assign(new Error('invalid handle'), { code: 'EBADF' });
    handles.delete(id.readUInt32BE(0));
    if ('file' in handle) await handle.file.close();
    sftp.status(request, STATUS_CODE.OK);
  }));
  sftp.on('OPENDIR', (request, guestPath) => respond(request, async () => {
    const folder = host(guestPath);
    const entries: FileEntry[] = [];
    for (const name of await fs.promises.readdir(folder)) {
      const stat = await fs.promises.lstat(path.join(folder, name)).catch(() => undefined);
      if (stat) entries.push({ filename: name, longname: longname(name, stat), attrs: attributes(stat) });
    }
    sftp.handle(request, open({ entries }));
  }));
  sftp.on('READDIR', (request, id) => respond(request, async () => {
    const handle = lookup(id);
    if (!handle || !('entries' in handle)) throw Object.assign(new Error('invalid handle'), { code: 'EBADF' });
    if (!handle.entries.length) return void sftp.status(request, STATUS_CODE.EOF);
    sftp.name(request, handle.entries.splice(0, READDIR_BATCH));
  }));
  sftp.on('STAT', (request, guestPath) => respond(request, async () => sftp.attrs(request, attributes(await fs.promises.stat(host(guestPath))))));
  sftp.on('LSTAT', (request, guestPath) => respond(request, async () => sftp.attrs(request, attributes(await fs.promises.lstat(host(guestPath, false))))));
  sftp.on('SETSTAT', (request, guestPath, attrs) => respond(request, () => applyAttributes(host(guestPath), attrs).then(ok(request))));
  sftp.on('REMOVE', (request, guestPath) => respond(request, () => fs.promises.unlink(host(guestPath, false)).then(ok(request))));
  sftp.on('RMDIR', (request, guestPath) => respond(request, () => fs.promises.rmdir(host(guestPath, false)).then(ok(request))));
  sftp.on('MKDIR', (request, guestPath, attrs) => respond(request, () => fs.promises.mkdir(host(guestPath, false), modeOf(attrs, 0o755)).then(ok(request))));
  sftp.on('RENAME', (request, from, to) => respond(request, () => fs.promises.rename(host(from, false), host(to, false)).then(ok(request))));
  sftp.on('SYMLINK', (request, link, target) => respond(request, () => fs.promises.symlink(target, host(link, false)).then(ok(request))));
  sftp.on('READLINK', (request, guestPath) => respond(request, async () => {
    const target = await fs.promises.readlink(host(guestPath, false));
    sftp.name(request, [{ filename: target, longname: target, attrs: {} as Attributes }]);
  }));
  sftp.on('REALPATH', (request, guestPath) => respond(request, async () => {
    const real = `/${resolveParts(root, path.posix.resolve(GUEST_HOME, guestPath)).join('/')}`;
    sftp.name(request, [{ filename: real, longname: real, attrs: {} as Attributes }]);
  }));
  sftp.on('end', () => {
    // ssh2 leaves closing to us; scp also treats a missing exit status as failure
    const channel = sftp as unknown as { _protocol: { exitStatus(id: number, code: number): void }; outgoing: { id: number } };
    channel._protocol.exitStatus(channel.outgoing.id, 0);
    sftp.end();
  });
  sftp.on('close', () => {
    closed = true;
    for (const handle of handles.values()) if ('file' in handle) void handle.file.close().catch(() => undefined);
    handles.clear();
  });
}

function openFlags(flags: number): number {
  const { O_RDONLY, O_WRONLY, O_RDWR, O_APPEND, O_CREAT, O_TRUNC, O_EXCL } = fs.constants;
  const read = flags & OPEN_MODE.READ;
  const write = flags & OPEN_MODE.WRITE;
  let result = read && write ? O_RDWR : write ? O_WRONLY : O_RDONLY;
  if (flags & OPEN_MODE.APPEND) result |= O_APPEND;
  if (flags & OPEN_MODE.CREAT) result |= O_CREAT;
  if (flags & OPEN_MODE.TRUNC) result |= O_TRUNC;
  if (flags & OPEN_MODE.EXCL) result |= O_EXCL;
  return result;
}

function modeOf(attrs: Attributes | undefined, fallback: number): number {
  return typeof attrs?.mode === 'number' ? attrs.mode & 0o7777 : fallback;
}

async function applyAttributes(target: string | fs.promises.FileHandle, attrs: Attributes): Promise<void> {
  const file = typeof target === 'string' ? undefined : target;
  if (typeof attrs.mode === 'number') await (file ? file.chmod(attrs.mode & 0o7777) : fs.promises.chmod(target as string, attrs.mode & 0o7777));
  if (typeof attrs.atime === 'number' && typeof attrs.mtime === 'number') {
    await (file ? file.utimes(attrs.atime, attrs.mtime) : fs.promises.utimes(target as string, attrs.atime, attrs.mtime));
  }
  if (typeof attrs.size === 'number') await (file ? file.truncate(attrs.size) : fs.promises.truncate(target as string, attrs.size));
}

function attributes(stat: fs.Stats): Attributes {
  return {
    mode: stat.mode,
    uid: asRoot(stat.uid, process.getuid?.()),
    gid: asRoot(stat.gid, process.getgid?.()),
    size: stat.size,
    atime: Math.floor(stat.atimeMs / 1000),
    mtime: Math.floor(stat.mtimeMs / 1000),
  };
}

function asRoot(id: number, own: number | undefined): number {
  return id === own ? 0 : id; // files belong to the host user, which is root inside the VPS
}

// the same "ls -l" line the Python version (paramiko) produces
function longname(name: string, stat: fs.Stats): string {
  const attrs = attributes(stat);
  const date = new Date(attrs.mtime * 1000);
  const two = (value: number): string => String(value).padStart(2, '0');
  const day = `${two(date.getDate())} ${MONTHS[date.getMonth()]}`;
  const when = Math.abs(Date.now() / 1000 - attrs.mtime) > SIX_MONTHS_S
    ? `${day} ${date.getFullYear()}`
    : `${day} ${two(date.getHours())}:${two(date.getMinutes())}`;
  return `${modeString(stat.mode)}   1 ${String(attrs.uid).padEnd(8)} ${String(attrs.gid).padEnd(8)} ${String(stat.size).padStart(8)} ${when.padEnd(12)} ${name}`;
}

function modeString(mode: number): string {
  const types: Record<number, string> = { 0o100000: '-', 0o040000: 'd', 0o120000: 'l', 0o020000: 'c', 0o060000: 'b', 0o010000: 'p', 0o140000: 's' };
  const type = types[mode & 0o170000] ?? '?';
  const bits = (shift: number, special: number, letter: string): string => {
    const r = mode & (0o4 << shift) ? 'r' : '-';
    const w = mode & (0o2 << shift) ? 'w' : '-';
    const executable = mode & (0o1 << shift);
    const x = mode & special ? (executable ? letter : letter.toUpperCase()) : executable ? 'x' : '-';
    return r + w + x;
  };
  return type + bits(6, 0o4000, 's') + bits(3, 0o2000, 's') + bits(0, 0o1000, 't');
}

function statusOf(error: NodeJS.ErrnoException): number {
  if (error.code === 'ENOENT') return STATUS_CODE.NO_SUCH_FILE;
  if (error.code === 'EACCES' || error.code === 'EPERM') return STATUS_CODE.PERMISSION_DENIED;
  return STATUS_CODE.FAILURE;
}
