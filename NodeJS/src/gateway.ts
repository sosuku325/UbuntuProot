import net from 'node:net';
import { Fatal, warn } from './output.ts';
import { PROJECT_URL } from './project.ts';

export const MAX_CONNECTIONS = 64;
export const MAX_PER_ADDRESS = 16;
export const LOGIN_FAILURES = 10;
const LOGIN_WINDOW_MS = 600_000;
const BAN_MS = 900_000;
const SNIFF_MS = 3000;
const HTTP_METHODS = ['GET ', 'HEAD ', 'POST ', 'PUT ', 'DELETE ', 'OPTIONS ', 'PATCH ', 'CONNECT ', 'TRACE ', 'PRI '];
const KNOWN_STARTS = [...HTTP_METHODS, 'SSH-'];
const LISTEN_ERRORS: Record<string, string> = { EADDRINUSE: 'the port is already in use', EACCES: 'permission denied' };

export type Kind = 'ssh' | 'http' | 'unknown' | 'closed';
export type Handler = (socket: net.Socket, ip: string) => void;

export class LoginGuard {
  private failures = new Map<string, number[]>();
  private readonly bannedUntil = new Map<string, number>();

  isBanned(ip: string): boolean {
    return (this.bannedUntil.get(ip) ?? 0) > performance.now();
  }

  failed(ip: string): void {
    const now = performance.now();
    if (this.failures.size > 10_000) { // forget old entries from scanners
      this.failures = new Map([...this.failures].filter(([, times]) => now - times[times.length - 1] < LOGIN_WINDOW_MS));
    }
    const recent = [...(this.failures.get(ip) ?? []).filter((moment) => now - moment < LOGIN_WINDOW_MS), now];
    if (recent.length < LOGIN_FAILURES) {
      this.failures.set(ip, recent);
      return;
    }
    this.failures.delete(ip);
    this.bannedUntil.set(ip, now + BAN_MS);
    warn(`Blocked ${ip} for ${BAN_MS / 60_000} minutes after ${LOGIN_FAILURES} failed logins.`);
  }

  succeeded(ip: string): void {
    this.failures.delete(ip);
  }
}

export class Slots { // open connections, in all and per address
  private total = 0;
  private readonly open = new Map<string, number>();

  take(ip: string): boolean {
    const mine = this.open.get(ip) ?? 0;
    if (this.total >= MAX_CONNECTIONS || mine >= MAX_PER_ADDRESS) return false;
    this.total++;
    this.open.set(ip, mine + 1);
    return true;
  }

  release(ip: string): void {
    this.total--;
    const left = (this.open.get(ip) ?? 1) - 1;
    if (left) this.open.set(ip, left);
    else this.open.delete(ip);
  }
}

export class Gateway {
  private readonly port: number;
  private readonly handlers: { ssh: Handler; http: Handler };
  private readonly guard: LoginGuard;
  private readonly server = net.createServer((socket) => this.accept(socket));
  private readonly slots = new Slots();

  constructor(port: number, handlers: { ssh: Handler; http: Handler }, guard: LoginGuard) {
    this.port = port;
    this.handlers = handlers;
    this.guard = guard;
  }

  async listen(): Promise<void> {
    let problem: NodeJS.ErrnoException | undefined;
    for (const options of [{ host: '::', ipv6Only: false }, { host: '0.0.0.0' }]) {
      try {
        await new Promise<void>((resolve, reject) => {
          this.server.once('error', reject).listen({ port: this.port, ...options }, () => {
            this.server.off('error', reject);
            resolve();
          });
        });
        this.server.on('error', (error) => warn(`Connection error: ${error.message}`));
        return;
      } catch (error) {
        problem = error as NodeJS.ErrnoException;
        if (problem.code === 'EADDRINUSE' || problem.code === 'EACCES') break;
      }
    }
    throw new Fatal(`Cannot listen on port ${this.port}: ${LISTEN_ERRORS[problem?.code ?? ''] ?? problem?.message}.`);
  }

  stop(): void {
    this.server.close();
  }

  private accept(socket: net.Socket): void {
    const ip = (socket.remoteAddress ?? '').replace(/^::ffff:/, '');
    if (this.guard.isBanned(ip) || !this.slots.take(ip)) return void socket.destroy();
    socket.once('close', () => this.slots.release(ip)).on('error', () => socket.destroy());
    socket.setKeepAlive(true, 60_000);
    socket.setNoDelay(true);
    sniff(socket)
      .then((kind) => {
        if (kind === 'ssh') this.handlers.ssh(socket, ip);
        else if (kind === 'http') this.handlers.http(socket, ip);
        else socket.destroy();
      })
      .catch((error: Error) => {
        warn(`Unexpected error while serving ${ip}. Please report it at ${PROJECT_URL}/issues\n${error.stack}`);
        socket.destroy();
      });
  }
}

export function sniff(socket: net.Socket, timeout = SNIFF_MS): Promise<Kind> {
  return new Promise((resolve) => {
    let head = Buffer.alloc(0);
    const finish = (kind: Kind): void => {
      clearTimeout(timer);
      socket.off('data', onData).off('end', onEnd).off('close', onEnd);
      socket.pause();
      if (head.length) socket.unshift(head);
      resolve(kind);
    };
    const onData = (chunk: Buffer): void => {
      head = Buffer.concat([head, chunk]);
      const start = head.toString('latin1', 0, 16);
      if (start.startsWith('SSH-')) finish('ssh');
      else if (HTTP_METHODS.some((method) => start.startsWith(method))) finish('http');
      else if (!KNOWN_STARTS.some((known) => known.startsWith(start))) finish('unknown');
    };
    const onEnd = (): void => finish('closed');
    const timer = setTimeout(() => finish('ssh'), timeout); // some SSH clients wait for the server to speak first
    socket.on('data', onData).once('end', onEnd).once('close', onEnd);
  });
}
