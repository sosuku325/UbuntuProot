import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import ssh2 from 'ssh2';
import type { AcceptConnection, AuthContext, ClientInfo, Connection, PseudoTtyInfo, RejectConnection, ServerChannel, Session, TcpipRequestInfo } from 'ssh2';
import type { LoginGuard } from './gateway.ts';
import type { Guest } from './guest.ts';
import { reason, relay } from './net.ts';
import { BASE_DIR, KEY_DIR } from './paths.ts';
import { runInGuest, type Processes } from './process.ts';
import { openPty } from './pty.ts';
import { serveSftp } from './sftp.ts';

const METHODS: Array<'publickey' | 'password'> = ['publickey', 'password'];
const LOGIN_GRACE_MS = 120_000; // like OpenSSH's LoginGraceTime

interface Terminal {
  info: PseudoTtyInfo;
  resize?: (columns: number, rows: number) => void;
}

export class SSHServer {
  private readonly guest: Guest;
  private readonly processes: Processes;
  private readonly guard: LoginGuard;
  private readonly password: Buffer;
  private readonly ttyd: string | undefined;
  private readonly server: ssh2.Server;
  private readonly graces = new Map<string, NodeJS.Timeout>(); // connections that have not logged in yet

  constructor(guest: Guest, processes: Processes, guard: LoginGuard, password: string, ttyd: string | undefined) {
    this.guest = guest;
    this.processes = processes;
    this.guard = guard;
    this.password = digest(password);
    this.ttyd = ttyd;
    this.server = new ssh2.Server({ hostKeys: loadHostKeys() }, (client, info) => this.connected(client, info));
  }

  handle(socket: net.Socket): void {
    const key = `${socket.remoteAddress} ${socket.remotePort}`;
    this.graces.set(key, setTimeout(() => socket.destroy(), LOGIN_GRACE_MS));
    socket.once('close', () => this.endGrace(key));
    this.server.injectSocket(socket);
  }

  private endGrace(key: string): void {
    clearTimeout(this.graces.get(key));
    this.graces.delete(key);
  }

  private connected(client: Connection, info: ClientInfo): void {
    const ip = info.ip.replace(/^::ffff:/, '');
    const hangUps = new Set<() => void>(); // live terminals, hung up if the client vanishes
    client.once('ready', () => this.endGrace(`${info.ip} ${info.port}`));
    client.on('authentication', (context) => this.authenticate(context, ip));
    client.on('session', (accept) => this.session(accept(), hangUps));
    client.on('tcpip', forward);
    client.on('request', (_accept, reject) => reject?.());
    client.on('error', () => client.end());
    client.on('close', () => {
      for (const hangUp of hangUps) hangUp();
    });
  }

  private authenticate(context: AuthContext, ip: string): void {
    if (context.method === 'password') {
      if (!this.guard.isBanned(ip) && context.username === 'root' && crypto.timingSafeEqual(digest(context.password), this.password)) {
        this.guard.succeeded(ip);
        return context.accept();
      }
      this.guard.failed(ip);
      return context.reject(METHODS);
    }
    if (context.method === 'publickey' && context.username === 'root') {
      const line = this.guest.authorizedKey(context.key.data);
      if (line && !context.signature) return context.accept(); // the client only asks whether the key would do
      const key = line ? ssh2.utils.parseKey(line) : undefined;
      if (key && !(key instanceof Error) && context.blob && context.signature
        && key.verify(context.blob, context.signature, context.hashAlgo) === true) {
        return context.accept();
      }
    }
    context.reject(METHODS);
  }

  private session(session: Session, hangUps: Set<() => void>): void {
    let terminal: Terminal | undefined;
    session.on('pty', (accept, _reject, info) => {
      terminal = { info };
      accept?.();
    });
    session.on('window-change', (accept, _reject, info) => {
      if (terminal) terminal.info = { ...terminal.info, cols: info.cols, rows: info.rows };
      terminal?.resize?.(info.cols, info.rows);
      accept?.();
    });
    session.on('env', (_accept, reject) => reject?.());
    session.on('shell', (accept) => void this.start(accept(), this.guest.interactiveShell(), terminal, hangUps));
    session.on('exec', (accept, _reject, info) => void this.start(accept(), [this.guest.shell, '-c', info.command], terminal, hangUps));
    session.on('sftp', (accept) => serveSftp(accept(), this.guest.root));
  }

  private async start(channel: ServerChannel, argv: string[], terminal: Terminal | undefined, hangUps: Set<() => void>): Promise<void> {
    try {
      const code = terminal && this.ttyd
        ? await this.runInTerminal(this.ttyd, channel, argv, terminal, hangUps)
        : await this.runWithPipes(channel, argv);
      channel.exit(code);
    } catch (error) {
      if (channel.writable) channel.stderr.write(`Could not start: ${reason(error)}\r\n`);
      channel.exit(255);
    }
    channel.end();
  }

  private async runInTerminal(ttyd: string, channel: ServerChannel, argv: string[], terminal: Terminal, hangUps: Set<() => void>): Promise<number> {
    const { term, cols, rows } = terminal.info;
    const pty = await openPty(ttyd, this.guest, this.processes, argv, { term: term || 'xterm-256color', columns: cols || 80, rows: rows || 24 });
    const hangUp = (): void => {
      pty.hangUp();
      pty.close();
    };
    hangUps.add(hangUp);
    terminal.resize = (columns, lines) => pty.resize(columns, lines);
    if (terminal.info.cols !== cols || terminal.info.rows !== rows) pty.resize(terminal.info.cols, terminal.info.rows); // changed while starting
    channel.on('data', (data: Buffer) => pty.write(data));
    channel.once('close', hangUp); // a terminal has no end of input: only a closed channel ends it early
    pty.output.pipe(channel, { end: false });
    const code = await pty.status;
    await finished(pty.output).catch(() => undefined);
    channel.off('close', hangUp);
    hangUps.delete(hangUp);
    pty.close();
    return code;
  }

  private async runWithPipes(channel: ServerChannel, argv: string[]): Promise<number> {
    const run = runInGuest(this.guest, this.processes, argv);
    const stdin = run.child.stdin;
    stdin?.on('error', () => undefined);
    if (stdin) channel.pipe(stdin);
    run.stdout.pipe(channel, { end: false });
    run.stderr.pipe(channel.stderr, { end: false });
    const release = (): void => {
      for (const stream of [run.stdout, run.stderr, stdin]) stream?.destroy();
    };
    channel.once('close', release);
    const code = await run.status;
    await settled([run.stdout, run.stderr]);
    release();
    return code;
  }
}

function forward(accept: AcceptConnection, reject: RejectConnection, info: TcpipRequestInfo): void { // ssh -L
  const target = net.connect(info.destPort, info.destIP);
  target.setTimeout(10_000, () => target.destroy());
  target.once('error', () => reject());
  target.once('connect', () => {
    target.setTimeout(0);
    target.removeAllListeners('error');
    relay(accept(), target);
  });
}

// doesn't wait for the output of background jobs
function settled(streams: Readable[], idleMs = 200): Promise<void> {
  return new Promise((resolve) => {
    let open = streams.filter((stream) => !stream.readableEnded).length;
    let timer: NodeJS.Timeout | undefined;
    const done = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const wait = (): void => {
      clearTimeout(timer);
      timer = setTimeout(done, idleMs);
    };
    if (!open) return done();
    for (const stream of streams) {
      stream.on('data', wait).once('end', () => --open || done());
    }
    wait();
  });
}

function digest(secret: string): Buffer {
  return crypto.createHash('sha256').update(secret).digest();
}

export function loadHostKeys(folder = KEY_DIR, legacy = path.join(BASE_DIR, 'server.key')): Buffer[] {
  fs.mkdirSync(folder, { recursive: true });
  const ed25519 = path.join(folder, 'ssh_host_ed25519_key');
  const rsa = path.join(folder, 'ssh_host_rsa_key');
  if (!readable(ed25519)) saveKey(ed25519, () => ssh2.utils.generateKeyPairSync('ed25519').private);
  if (!readable(rsa)) { // v2's key, so clients keep trusting this server
    saveKey(rsa, () => (readable(legacy) ? fs.readFileSync(legacy, 'utf8') : ssh2.utils.generateKeyPairSync('rsa', { bits: 3072 }).private));
  }
  return [fs.readFileSync(ed25519), fs.readFileSync(rsa)];
}

function readable(file: string): boolean {
  try {
    return !(ssh2.utils.parseKey(fs.readFileSync(file)) instanceof Error);
  } catch {
    return false;
  }
}

// ssh2 writes about 1 in 256 ed25519 keys that it cannot read back: those are made again
export function saveKey(file: string, make: () => string): void {
  let key = make();
  for (let attempt = 1; attempt < 10 && ssh2.utils.parseKey(key) instanceof Error; attempt++) key = make();
  const temporary = `${file}.new`;
  fs.writeFileSync(temporary, key, { mode: 0o600 });
  fs.chmodSync(temporary, 0o600);
  fs.renameSync(temporary, file); // whole or not at all
}
