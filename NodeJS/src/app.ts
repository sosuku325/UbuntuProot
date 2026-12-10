import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { detect } from './arch.ts';
import { ensureProot, ensureTtyd } from './binaries.ts';
import { loadConfig } from './config.ts';
import { PanelConsole } from './console.ts';
import { Gateway, LoginGuard } from './gateway.ts';
import { Guest } from './guest.ts';
import { Fatal, say, warn } from './output.ts';
import { DATA_DIR, ENV_FILE, ROOTFS_DIR, RUN_DIR } from './paths.ts';
import { Processes } from './process.ts';
import { PROJECT_URL } from './project.ts';
import { repairRepos } from './repos.ts';
import { ResourceView } from './resources.ts';
import { ensureRootfs } from './rootfs.ts';
import { SSHServer } from './ssh.ts';
import { UNAVAILABLE, WebTerminal } from './web.ts';

export async function run(): Promise<number> {
  const config = loadConfig(ENV_FILE);
  await lockDataDir();
  fs.mkdirSync(RUN_DIR, { recursive: true });
  for (const name of fs.readdirSync(RUN_DIR)) { // PRoot's loader copies and sockets, left behind if we were killed
    if (name.startsWith('prooted-') || name.endsWith('.sock')) fs.rmSync(path.join(RUN_DIR, name), { force: true });
  }
  const cpu = detect();
  const proot = await ensureProot(cpu);
  await ensureRootfs(config, cpu);
  const view = new ResourceView();
  view.start();
  const guest = new Guest(proot, config, ROOTFS_DIR, view);
  guest.probe();
  guest.provision();
  await repairRepos(guest);
  const ttyd = await ensureTtyd(cpu);

  const processes = new Processes(proot);
  const guard = new LoginGuard();
  const ssh = new SSHServer(guest, processes, guard, config.password, ttyd);
  const web = ttyd ? new WebTerminal(ttyd, guest, config, processes, guard) : undefined;
  const gateway = new Gateway(config.port, {
    ssh: (socket) => ssh.handle(socket),
    http: (socket, ip) => (web ? web.handle(socket, ip) : void socket.end(UNAVAILABLE)),
  }, guard);
  await gateway.listen();
  const stopped = new Promise<void>((resolve) => {
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => resolve());
  });
  process.on('uncaughtException', unexpected).on('unhandledRejection', unexpected);
  web?.start();

  const address = displayAddress();
  if (view.files.size) say(`Inside the VPS, free, top and similar tools show its limits: ${view.summary()}.`);
  say(`Ready: ${guest.prettyName()}. SSH/SFTP: ssh root@${address} -p ${config.port}${web ? `  Web: http://${address}:${config.port}` : ''}`);
  guest.startRcLocal(processes);
  const panel = PanelConsole.available() ? new PanelConsole(guest, processes, ttyd) : undefined;
  if (panel) {
    panel.start();
    say('This console is a root shell of the VPS: type commands here.');
  }

  await stopped;
  say('Stopping…');
  gateway.stop();
  panel?.stop();
  web?.stop();
  await processes.stopAll();
  say('Stopped.');
  return 0;
}

async function lockDataDir(): Promise<void> {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  // abstract socket shared with the Python version; freed when the process ends
  const name = `\0ubuntuproot-${crypto.createHash('sha1').update(DATA_DIR).digest('hex')}`;
  const lock = net.createServer();
  try {
    await new Promise<void>((resolve, reject) => lock.once('error', reject).listen(name, resolve));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') throw new Fatal('UbuntuProot is already running from this folder.');
    throw error;
  }
  lock.unref();
}

function unexpected(error: unknown): void {
  warn(`Unexpected error. Please report it at ${PROJECT_URL}/issues\n${error instanceof Error ? error.stack : String(error)}`);
}

function displayAddress(): string {
  const address = process.env.SERVER_IP ?? '';
  const version = net.isIP(address);
  if (!version || NOT_GLOBAL.check(address, version === 4 ? 'ipv4' : 'ipv6')) return '<address>';
  return version === 4 ? address : `[${address}]`;
}

const NOT_GLOBAL = new net.BlockList();
for (const subnet of ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12',
  '192.0.0.0/24', '192.0.2.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '240.0.0.0/4']) {
  const [network, prefix] = subnet.split('/');
  NOT_GLOBAL.addSubnet(network, Number(prefix), 'ipv4');
}
for (const subnet of ['::/127', '::ffff:0:0/96', '100::/64', '2001:db8::/32', 'fc00::/7', 'fe80::/10']) {
  const [network, prefix] = subnet.split('/');
  NOT_GLOBAL.addSubnet(network, Number(prefix), 'ipv6');
}
