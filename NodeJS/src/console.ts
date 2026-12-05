import { finished } from 'node:stream/promises';
import type { Guest } from './guest.ts';
import { reason, sleep } from './net.ts';
import { say, warn } from './output.ts';
import { runInGuest, type Processes } from './process.ts';
import { openPty } from './pty.ts';

interface Shell {
  write(data: Buffer): void;
  readonly done: Promise<unknown>;
  close(): void;
}

export class PanelConsole {
  private readonly guest: Guest;
  private readonly processes: Processes;
  private readonly ttyd: string | undefined;
  private shell: Shell | undefined;
  private pending: Buffer[] | undefined = []; // typed while the shell (re)starts
  private stopping = false;

  constructor(guest: Guest, processes: Processes, ttyd: string | undefined) {
    this.guest = guest;
    this.processes = processes;
    this.ttyd = ttyd;
  }

  static available(): boolean {
    return process.stdin.isTTY === true;
  }

  start(): void {
    process.stdin.setRawMode(true); // the shell echoes input itself
    process.stdin.on('data', (data: Buffer) => (this.shell ? this.shell.write(data) : this.pending?.push(data))).resume();
    void this.run();
  }

  stop(): void {
    this.stopping = true;
    this.shell?.close();
    process.stdin.setRawMode(false);
    process.stdin.pause();
  }

  private async run(): Promise<void> {
    while (!this.stopping) {
      try {
        this.shell = await this.open();
      } catch (error) {
        this.pending = undefined;
        warn(`Could not start the console shell: ${reason(error)}`);
        return;
      }
      for (const data of this.pending?.splice(0) ?? []) this.shell.write(data);
      await this.shell.done;
      this.shell.close();
      this.shell = undefined;
      await sleep(1000);
      if (this.stopping) return;
      say('The console shell exited; starting a new one.');
    }
  }

  // the panel sends whole lines and shows output line by line: no line editing, no pager
  private async open(): Promise<Shell> {
    const argv = this.guest.interactiveShell(true);
    const env = { PAGER: 'cat' };
    if (this.ttyd) {
      const pty = await openPty(this.ttyd, this.guest, this.processes, argv, {
        term: 'dumb', columns: process.stdout.columns || 80, rows: process.stdout.rows || 24, env,
      });
      pty.output.pipe(process.stdout, { end: false });
      const done = pty.status.then(() => finished(pty.output).catch(() => undefined));
      return { write: (data) => pty.write(data), done, close: () => pty.close() };
    }
    const run = runInGuest(this.guest, this.processes, argv, env);
    run.stdout.pipe(process.stdout, { end: false });
    run.stderr.pipe(process.stdout, { end: false });
    return {
      write: (data) => void run.child.stdin?.write(data),
      done: run.status,
      close: () => run.child.kill('SIGKILL'),
    };
  }
}
