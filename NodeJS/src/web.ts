import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { Config } from './config.ts';
import type { Guest } from './guest.ts';
import { reason, relay, sleep } from './net.ts';
import { warn } from './output.ts';
import { RUN_DIR, socketPath } from './paths.ts';
import { kill, type Processes } from './process.ts';

export const UNAVAILABLE = Buffer.from(
  'HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n' +
    'The web terminal is not running. Use SSH or the server console.\n',
);

export class WebTerminal {
  private readonly ttyd: string;
  private readonly guest: Guest;
  private readonly config: Config;
  private readonly processes: Processes;
  private readonly file = socketPath('ttyd');
  private process: ChildProcess | undefined;
  private stopping = false;

  constructor(ttyd: string, guest: Guest, config: Config, processes: Processes) {
    this.ttyd = ttyd;
    this.guest = guest;
    this.config = config;
    this.processes = processes;
  }

  start(): void {
    void this.supervise();
  }

  stop(): void {
    this.stopping = true;
    kill(this.process?.pid, 'SIGKILL');
  }

  handle(client: net.Socket): void {
    const upstream = net.connect(this.file);
    const unavailable = (): void => void client.end(UNAVAILABLE);
    upstream.once('error', unavailable).once('connect', () => {
      upstream.off('error', unavailable);
      relay(client, upstream);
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
        warn(`The web terminal keeps stopping; giving up (details: ${path.join(RUN_DIR, 'ttyd.log')}).`);
        return;
      }
      warn('The web terminal stopped; restarting it.');
      await sleep(2000 * crashes);
    }
  }

  private launch(): ChildProcess {
    fs.rmSync(this.file, { force: true });
    fs.mkdirSync(RUN_DIR, { recursive: true });
    const log = fs.openSync(path.join(RUN_DIR, 'ttyd.log'), 'w');
    try {
      return this.processes.spawn([
        this.ttyd, '--interface', this.file, '--writable', '--check-origin',
        '--credential', `root:${this.config.password}`, '--terminal-type', 'xterm-256color',
        '--client-option', `titleFixed=root@${this.config.hostname}`,
        '--', // ttyd 1.7 crashes when the command ends with an option such as -i
        ...this.guest.command(this.guest.interactiveShell()),
      ], { env: this.guest.environment('xterm-256color'), stdio: ['ignore', log, log] });
    } finally {
      fs.closeSync(log);
    }
  }
}
