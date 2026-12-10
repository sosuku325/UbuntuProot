import type { ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { Config } from './config.ts';
import type { LoginGuard } from './gateway.ts';
import type { Guest } from './guest.ts';
import { reason, sleep } from './net.ts';
import { warn } from './output.ts';
import { RUN_DIR, socketPath } from './paths.ts';
import { kill, type Processes } from './process.ts';

export const UNAVAILABLE = Buffer.from(
  'HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n' +
    'The web terminal is not running. Use SSH or the server console.\n',
);
export const MAX_HEAD = 16384;
export const BAD_REQUEST = 'HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n';
export const UNAUTHORIZED =
  'HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm="ttyd"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n';
export const TOO_LARGE = 'HTTP/1.1 431 Request Header Fields Too Large\r\nContent-Length: 0\r\nConnection: close\r\n\r\n';
const REQUEST_LINE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+ [\x21-\x7e\x80-\xff]+ HTTP\/1\.[01]$/;
const FIELD_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const FIELD_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;

export class WebTerminal {
  private readonly ttyd: string;
  private readonly guest: Guest;
  private readonly config: Config;
  private readonly processes: Processes;
  private readonly guard: LoginGuard;
  private readonly credential = `root:${crypto.randomBytes(16).toString('hex')}`; // ttyd's own, so the process list never shows PASSWORD
  private file: string | undefined;
  private process: ChildProcess | undefined;
  private stopping = false;

  constructor(ttyd: string, guest: Guest, config: Config, processes: Processes, guard: LoginGuard) {
    this.ttyd = ttyd;
    this.guest = guest;
    this.config = config;
    this.processes = processes;
    this.guard = guard;
  }

  start(): void {
    void this.supervise();
  }

  stop(): void {
    this.stopping = true;
    kill(this.process?.pid, 'SIGKILL');
  }

  handle(client: net.Socket, ip: string): void {
    if (!this.file) return void client.end(UNAVAILABLE);
    const upstream = net.connect(this.file);
    const unavailable = (): void => void client.end(UNAVAILABLE);
    upstream.once('error', unavailable).once('connect', () => {
      upstream.off('error', unavailable);
      const token = Buffer.from(this.credential).toString('base64');
      relayChecked(client, upstream, new PasswordCheck(this.config.password, token, this.guard, ip));
    });
  }

  private async supervise(): Promise<void> {
    let crashes = 0;
    while (!this.stopping) {
      const started = Date.now();
      let child: ChildProcess;
      try {
        child = this.process = this.launch();
      } catch (error) {
        warn(`Could not start the web terminal: ${reason(error)}`);
        return;
      }
      await new Promise<void>((resolve) => child.once('exit', () => resolve()).once('error', () => resolve()));
      if (this.stopping) return;
      crashes = Date.now() - started < 60_000 ? crashes + 1 : 1;
      if (crashes >= 5) {
        warn(`The web terminal keeps stopping; giving up. Details: ${path.join(RUN_DIR, 'ttyd.log')}`);
        return;
      }
      warn('The web terminal stopped; restarting it.');
      await sleep(2000 * crashes);
    }
  }

  private launch(): ChildProcess {
    const file = (this.file = socketPath('ttyd'));
    fs.rmSync(file, { force: true });
    fs.mkdirSync(RUN_DIR, { recursive: true });
    const log = fs.openSync(path.join(RUN_DIR, 'ttyd.log'), 'w');
    try {
      return this.processes.spawn([
        this.ttyd, '--interface', file, '--writable', '--check-origin',
        '--credential', this.credential, '--terminal-type', 'xterm-256color',
        '--client-option', `titleFixed=root@${this.config.hostname}`,
        '--', // ttyd 1.7 crashes when the command ends with an option such as -i
        ...this.guest.command(this.guest.interactiveShell()),
      ], { env: this.guest.environment('xterm-256color'), stdio: ['ignore', log, log] });
    } finally {
      fs.closeSync(log);
    }
  }
}

export class Refused extends Error { // ends the connection after sending the answer
  readonly answer: string;

  constructor(answer = '') {
    super('refused');
    this.answer = answer;
  }
}

// checks web terminal logins like SSH's; ttyd only sees its own password, on requests that had PASSWORD
export class PasswordCheck {
  private readonly password: Buffer;
  private readonly token: string;
  private readonly guard: LoginGuard;
  private readonly ip: string;
  private pending = Buffer.alloc(0);
  private upgraded = false;

  constructor(password: string, token: string, guard: LoginGuard, ip: string) {
    this.password = Buffer.from(`root:${password}`);
    this.token = token;
    this.guard = guard;
    this.ip = ip;
  }

  feed(data: Buffer): Buffer {
    if (this.upgraded) return data;
    this.pending = Buffer.concat([this.pending, data]);
    const passed: Buffer[] = [];
    while (!this.upgraded) {
      const end = this.pending.indexOf('\r\n\r\n');
      if (end < 0) {
        if (this.pending.length > MAX_HEAD) throw new Refused(TOO_LARGE);
        break;
      }
      const head = this.pending.subarray(0, end);
      this.pending = this.pending.subarray(end + 4);
      passed.push(this.request(head));
    }
    if (this.upgraded) { // the rest is the terminal's WebSocket traffic
      passed.push(this.pending);
      this.pending = Buffer.alloc(0);
    }
    return Buffer.concat(passed);
  }

  private request(head: Buffer): Buffer {
    if (head.length > MAX_HEAD) throw new Refused(TOO_LARGE);
    if (this.guard.isBanned(this.ip)) throw new Refused();
    const [requestLine, ...fields] = head.toString('latin1').split('\r\n');
    if (!REQUEST_LINE.test(requestLine)) throw new Refused(BAD_REQUEST);
    const kept = [requestLine];
    const given: string[] = [];
    let upgrade = false;
    for (const line of fields) {
      const colon = line.indexOf(':');
      const name = line.slice(0, Math.max(colon, 0));
      const value = line.slice(colon + 1);
      const key = name.toLowerCase();
      // a body, a folded line or a stray line break could carry a request past this check
      if (colon < 0 || !FIELD_NAME.test(name) || !FIELD_VALUE.test(value) || key === 'transfer-encoding'
        || (key === 'content-length' && value.trim() !== '0')) throw new Refused(BAD_REQUEST);
      if (key === 'authorization') {
        given.push(value.trim());
        continue;
      }
      if (key === 'upgrade') {
        if (value.trim().toLowerCase() !== 'websocket') throw new Refused(BAD_REQUEST);
        upgrade = true;
      }
      kept.push(line);
    }
    const accepted = given.length === 1 && this.accepts(given[0]);
    if (given.length && !accepted) {
      this.guard.failed(this.ip);
      if (this.guard.isBanned(this.ip)) throw new Refused();
    }
    if (accepted) {
      this.guard.succeeded(this.ip);
      kept.push(`Authorization: Basic ${this.token}`);
    } else if (upgrade) {
      throw new Refused(UNAUTHORIZED);
    }
    this.upgraded = upgrade;
    return Buffer.from(`${kept.join('\r\n')}\r\n\r\n`, 'latin1');
  }

  private accepts(authorization: string): boolean {
    const space = authorization.indexOf(' ');
    const scheme = space < 0 ? authorization : authorization.slice(0, space);
    const encoded = space < 0 ? '' : authorization.slice(space + 1).trim();
    if (scheme.toLowerCase() !== 'basic' || encoded.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return false;
    const given = Buffer.from(encoded, 'base64');
    return given.length === this.password.length && crypto.timingSafeEqual(given, this.password);
  }
}

function relayChecked(client: net.Socket, upstream: net.Socket, check: PasswordCheck): void {
  const close = (): void => {
    client.destroy();
    upstream.destroy();
  };
  for (const stream of [client, upstream]) stream.once('close', close).on('error', close);
  upstream.pipe(client);
  client.on('data', (data: Buffer) => {
    let passed: Buffer;
    try {
      passed = check.feed(data);
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      upstream.off('close', close).destroy();
      client.removeAllListeners('data').end(error.answer);
      return;
    }
    if (passed.length && !upstream.write(passed)) {
      client.pause();
      upstream.once('drain', () => client.resume());
    }
  });
  client.once('end', () => upstream.end());
  client.resume();
}
