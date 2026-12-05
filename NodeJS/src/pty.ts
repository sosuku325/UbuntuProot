import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { PassThrough } from 'node:stream';
import type { Guest } from './guest.ts';
import { sleep } from './net.ts';
import { socketPath } from './paths.ts';
import { children, foregroundGroup, kill, type Processes } from './process.ts';

// Node.js has no terminals of its own: each session runs under its own ttyd, reached over a private socket
const OUTPUT = 0x30;
const INPUT = '0';
const RESIZE = '1';
const MAX_FRAME = 32 * 1024;

export interface PtyOptions {
  term: string;
  columns: number;
  rows: number;
  env?: Record<string, string>;
}

export async function openPty(ttyd: string, guest: Guest, processes: Processes, argv: readonly string[], options: PtyOptions): Promise<PtySession> {
  const name = `pty-${randomBytes(6).toString('hex')}`;
  const file = socketPath(name);
  const nonce = randomBytes(8).toString('hex');
  // the exit status travels in the output, as ttyd passes no other channel to the command
  const wrapper = ['/bin/sh', '-c', `"$@"; s=$?; printf '\\033]5379;${nonce};%d\\007' "$s"; exit "$s"`, 'sh', ...argv];
  const child = processes.spawn(
    [ttyd, '--once', '--writable', '--interface', file, '--terminal-type', options.term, '--', ...guest.command(wrapper)],
    { env: { ...guest.environment(options.term), ...options.env }, stdio: 'ignore' },
  );
  try {
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(file)) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error('ttyd did not start');
      await sleep(5);
    }
    return new PtySession(child, await connect(file), file, nonce, options);
  } catch (error) {
    kill(child.pid, 'SIGKILL');
    fs.rmSync(file, { force: true });
    throw error;
  }
}

export class PtySession {
  readonly output = new PassThrough();
  readonly status: Promise<number>;
  private readonly ttyd: ChildProcess;
  private readonly socket: net.Socket;
  private readonly file: string;
  private readonly marker: Buffer;
  private resolveStatus!: (code: number) => void;
  private received: Buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private pending: Buffer = Buffer.alloc(0);
  private finished = false;
  private closed = false;

  constructor(ttyd: ChildProcess, socket: net.Socket, file: string, nonce: string, options: PtyOptions) {
    this.ttyd = ttyd;
    this.socket = socket;
    this.file = file;
    this.marker = Buffer.from(`\x1b]5379;${nonce};`);
    this.status = new Promise((resolve) => (this.resolveStatus = resolve));
    socket.on('data', (chunk: Buffer) => this.receive(chunk));
    socket.once('close', () => this.finish(255));
    socket.on('error', () => socket.destroy());
    this.send(0x2, Buffer.from(JSON.stringify({ AuthToken: '', columns: options.columns, rows: options.rows })));
    socket.resume();
  }

  write(data: Buffer | string): void {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
    for (let offset = 0; offset < bytes.length; offset += MAX_FRAME) {
      this.send(0x2, Buffer.concat([Buffer.from(INPUT), bytes.subarray(offset, offset + MAX_FRAME)]));
    }
  }

  resize(columns: number, rows: number): void {
    this.send(0x2, Buffer.from(RESIZE + JSON.stringify({ columns: Math.max(columns, 1), rows: Math.max(rows, 1) })));
  }

  hangUp(): void {
    // PRoot leads the session and ignores SIGHUP, so hang up the shell and its foreground job directly
    for (const proot of children(this.ttyd.pid)) {
      for (const wrapper of children(proot)) {
        for (const shell of children(wrapper)) {
          const group = foregroundGroup(shell);
          if (group > 0) kill(-group, 'SIGHUP');
          kill(shell, 'SIGHUP');
        }
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.socket.destroy();
    kill(this.ttyd.pid, 'SIGKILL'); // background jobs keep running, without the terminal
    fs.rmSync(this.file, { force: true });
    this.finish(255);
  }

  private send(opcode: number, payload: Buffer): void {
    if (this.socket.destroyed) return;
    const mask = randomBytes(4);
    const length = payload.length;
    const header = length < 126 ? Buffer.from([0x80 | opcode, 0x80 | length])
      : length < 65536 ? Buffer.from([0x80 | opcode, 0x80 | 126, length >> 8, length & 0xff])
        : Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | 127]), bigEndian64(length)]);
    const masked = Buffer.alloc(length);
    for (let index = 0; index < length; index++) masked[index] = payload[index] ^ mask[index & 3];
    this.socket.write(Buffer.concat([header, mask, masked]));
  }

  private receive(chunk: Buffer): void {
    this.received = this.received.length ? Buffer.concat([this.received, chunk]) : chunk;
    for (;;) {
      if (this.received.length < 2) return;
      const [first, second] = this.received;
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) [length, offset] = [this.received.length >= 4 ? this.received.readUInt16BE(2) : -1, 4];
      else if (length === 127) [length, offset] = [this.received.length >= 10 ? Number(this.received.readBigUInt64BE(2)) : -1, 10];
      if (length < 0 || this.received.length < offset + length) return;
      const payload = this.received.subarray(offset, offset + length);
      this.received = this.received.subarray(offset + length);
      const opcode = first & 0x0f;
      if (opcode === 0x8) return this.finish(payload.length >= 2 && payload.readUInt16BE(0) === 1000 ? 0 : 255);
      if (opcode === 0x9) this.send(0xa, payload);
      if (opcode >= 0x8) continue;
      this.fragments.push(payload);
      if (!(first & 0x80)) continue;
      const message = Buffer.concat(this.fragments);
      this.fragments = [];
      if (message[0] === OUTPUT) this.onOutput(message.subarray(1));
    }
  }

  private onOutput(data: Buffer): void {
    if (this.finished) return;
    const buffer = this.pending.length ? Buffer.concat([this.pending, data]) : data;
    const start = buffer.indexOf(this.marker);
    if (start >= 0) {
      const end = buffer.indexOf(0x07, start + this.marker.length);
      this.forward(buffer.subarray(0, start));
      if (end < 0) {
        this.pending = buffer.subarray(start);
        return;
      }
      return this.finish(Number(buffer.toString('latin1', start + this.marker.length, end)) || 0);
    }
    const keep = partialMatch(buffer, this.marker); // the end may be the start of the marker
    this.pending = buffer.subarray(buffer.length - keep);
    this.forward(buffer.subarray(0, buffer.length - keep));
  }

  private forward(data: Buffer): void {
    if (!data.length || this.output.write(data)) return;
    this.socket.pause();
    this.output.once('drain', () => this.socket.resume());
  }

  private finish(code: number): void {
    if (this.finished) return;
    this.finished = true;
    this.output.end();
    this.resolveStatus(code);
  }
}

function connect(file: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(file);
    let response = Buffer.alloc(0);
    const settle = (error?: Error): void => {
      socket.setTimeout(0).off('data', onData).off('error', settle).off('close', closed).off('timeout', closed);
      if (!error) return resolve(socket);
      socket.destroy();
      reject(error);
    };
    const closed = (): void => settle(new Error('ttyd did not answer'));
    const onData = (chunk: Buffer): void => {
      response = Buffer.concat([response, chunk]);
      const end = response.indexOf('\r\n\r\n');
      if (end < 0) return;
      socket.pause();
      if (!response.toString('latin1', 0, end).startsWith('HTTP/1.1 101')) return settle(new Error('ttyd refused the terminal'));
      if (response.length > end + 4) socket.unshift(response.subarray(end + 4));
      settle();
    };
    socket.setTimeout(5000).on('data', onData).once('error', settle).once('close', closed).once('timeout', closed);
    socket.write(
      'GET /ws HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n` +
        'Sec-WebSocket-Protocol: tty\r\n\r\n',
    );
  });
}

function partialMatch(buffer: Buffer, marker: Buffer): number {
  for (let length = Math.min(marker.length - 1, buffer.length); length > 0; length--) {
    if (buffer.subarray(buffer.length - length).equals(marker.subarray(0, length))) return length;
  }
  return 0;
}

function bigEndian64(value: number): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(BigInt(value));
  return bytes;
}
