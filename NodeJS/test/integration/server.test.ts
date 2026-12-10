import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import ssh2 from 'ssh2';
import { sleep } from '../../src/net.ts';
import { remove, resolveInRoot } from '../../src/unpack.ts';
import {
  HOSTNAME, PACKAGE_CHECK, PASSWORD, SSH_OPTIONS, Server, WORK_DIR, cpuLimit, freePort, memoryLimit, missingTools, pidsOf, run, runAsync, runningFrom, showing,
  sshKey, traced,
} from './harness.ts';

const OS = process.env.UBUNTUPROOT_TEST_OS ?? 'ubuntu:24.04';
const SHORT = HOSTNAME.split('.')[0];

class Terminal {
  readonly stream: ssh2.ClientChannel;
  private text = '';

  constructor(stream: ssh2.ClientChannel) {
    this.stream = stream;
    stream.on('data', (chunk: Buffer) => (this.text += chunk.toString()));
  }

  mark(): number {
    return this.text.length;
  }

  async until(needle: string, since = 0, timeout = 15_000): Promise<string> {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline && !this.text.slice(since).includes(needle)) await sleep(50);
    return this.text.slice(since);
  }

  exit(timeout = 10_000): Promise<number | undefined> {
    return Promise.race([
      new Promise<number>((resolve) => this.stream.once('exit', (code: number) => resolve(code))),
      sleep(timeout).then(() => undefined),
    ]);
  }
}

async function connect(port: number): Promise<{ client: ssh2.Client; hostKey: () => string }> {
  const client = new ssh2.Client();
  let hostKey = '';
  client.on('handshake', (negotiated) => (hostKey = negotiated.serverHostKey));
  await new Promise<void>((resolve, reject) => {
    client.once('ready', resolve).once('error', reject).connect({ host: '127.0.0.1', port, username: 'root', password: PASSWORD });
  });
  return { client, hostKey: () => hostKey };
}

function shell(client: ssh2.Client, window: ssh2.PseudoTtyOptions = {}): Promise<Terminal> {
  return new Promise((resolve, reject) => client.shell(window, (error, stream) => (error ? reject(error) : resolve(new Terminal(stream)))));
}

function wsFrame(payload: Buffer): Buffer {
  const mask = crypto.randomBytes(4);
  const length = payload.length < 126 ? Buffer.from([0x80 | payload.length]) : Buffer.from([0x80 | 126, payload.length >> 8, payload.length & 0xff]);
  return Buffer.concat([Buffer.from([0x82]), length, mask, Buffer.from(payload.map((byte, index) => byte ^ mask[index % 4]))]);
}

async function wsOutputUntil(socket: net.Socket, needle: string, timeout = 15_000): Promise<string> {
  let buffer = Buffer.alloc(0);
  let output = '';
  const deadline = Date.now() + timeout;
  socket.on('data', (chunk: Buffer) => (buffer = Buffer.concat([buffer, chunk])));
  while (Date.now() < deadline && !output.includes(needle)) {
    while (buffer.length >= 2) {
      let length = buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) [length, offset] = [buffer.length >= 4 ? buffer.readUInt16BE(2) : Infinity, 4];
      if (buffer.length < offset + length) break;
      const payload = buffer.subarray(offset, offset + length);
      buffer = buffer.subarray(offset + length);
      if (payload[0] === 0x30) output += payload.subarray(1).toString(); // ttyd: terminal output
    }
    await sleep(50);
  }
  socket.removeAllListeners('data');
  return output;
}

describe('server', { skip: missingTools }, () => {
  let server: Server;
  let key: string;
  let ssh: string;

  before(async () => {
    key = sshKey();
    server = new Server('server', OS, await freePort());
    if (!(await server.start())) {
      const output = server.output();
      await server.delete();
      throw new Error(`the server did not start:\n${output.slice(-2000)}`);
    }
    server.authorize(key);
    ssh = server.ssh(key);
  });
  after(() => server?.delete());

  it('runs commands with a public key', () => {
    const result = run(`${ssh} 'id -u; hostname; hostname -s; echo $HOSTNAME; pwd; cat /etc/hostname; echo to-stderr >&2; exit 7'`);
    assert.equal(result.status, 7, result.stderr);
    assert.deepEqual(result.stdout.split(/\s+/).filter(Boolean), ['0', HOSTNAME, SHORT, HOSTNAME, '/root', HOSTNAME]);
    assert.ok(result.stderr.includes('to-stderr'));
    const groups = run(`${ssh} 'groups; id'`);
    assert.ok(!(groups.stdout + groups.stderr).includes('cannot find'));
    const data = crypto.randomBytes(200_000);
    const upload = run(`${ssh} 'cat > /root/blob && sha256sum /root/blob'`, { input: data, timeout: 60_000 });
    assert.ok(upload.stdout.includes(crypto.createHash('sha256').update(data).digest('hex')));
  });

  it('accepts the password and refuses anything else', () => {
    const askpass = path.join(WORK_DIR, 'askpass.sh');
    fs.writeFileSync(askpass, '#!/bin/sh\necho "$TEST_PASSWORD"\n', { mode: 0o755 });
    const login = (user: string, password: string): string => run(
      `setsid -w ssh -o PubkeyAuthentication=no -o NumberOfPasswordPrompts=1 -p ${server.port} ${SSH_OPTIONS} ${user}@127.0.0.1 'echo logged-in'`,
      { env: { ...process.env, SSH_ASKPASS: askpass, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: ':0', TEST_PASSWORD: password }, timeout: 30_000 },
    ).stdout.trim();
    assert.equal(login('root', PASSWORD), 'logged-in');
    assert.equal(login('root', 'wrong-password'), '');
    assert.equal(login('admin', PASSWORD), '');
  });

  it('gives an interactive shell a real terminal', async () => {
    const { client, hostKey } = await connect(server.port);
    const terminal = await shell(client, { term: 'xterm-256color', cols: 80, rows: 24 });
    const banner = await terminal.until('# ');
    assert.ok(banner.includes(SHORT) && !banner.includes('cannot') && !banner.toLowerCase().includes('warning'), banner);
    let since = terminal.mark();
    terminal.stream.write('stty size\n');
    assert.ok((await terminal.until('24 80', since)).includes('24 80'));
    terminal.stream.setWindow(43, 132, 0, 0);
    await sleep(300);
    since = terminal.mark();
    terminal.stream.write('stty size\n');
    assert.ok((await terminal.until('43 132', since)).includes('43 132'));
    terminal.stream.write('sleep 100\n');
    await sleep(1000);
    since = terminal.mark();
    terminal.stream.write('\x03');
    terminal.stream.write('echo after-$((40+2))\n');
    assert.ok((await terminal.until('after-42', since)).includes('after-42'), 'Ctrl+C did not interrupt');
    terminal.stream.write('sleep 444 &\n');
    await sleep(500);
    terminal.stream.write('exit\n');
    assert.equal(await terminal.exit(), 0);
    await sleep(1000);
    assert.ok(pidsOf('sleep', '444').length, 'a background job ended with the session');
    assert.equal(hostKey(), 'ssh-ed25519');
    client.end();
  });

  it('hangs up the foreground job when the client disconnects', async () => {
    const { client } = await connect(server.port);
    const terminal = await shell(client);
    await terminal.until('# ');
    terminal.stream.write('sleep 555\n');
    await sleep(1000);
    client.end();
    await sleep(2000);
    assert.deepEqual(pidsOf('sleep', '555'), []);
  });

  it('returns from a command while its nohup job keeps running', () => {
    const result = run(`${ssh} 'nohup sleep 333 >/dev/null 2>&1 & echo started'`, { timeout: 20_000 });
    assert.equal(result.stdout.trim(), 'started');
    const jobs = pidsOf('sleep', '333');
    assert.ok(jobs.length && traced(jobs[0]), 'the job escaped PRoot');
  });

  it('serves SFTP and scp', () => {
    const local = path.join(WORK_DIR, 'transfer');
    remove(local);
    fs.mkdirSync(local, { recursive: true });
    const batch = path.join(local, 'batch');
    fs.writeFileSync(batch, `${[
      'put /etc/hostname up.txt', `get up.txt ${local}/down.txt`, 'mkdir dir1', 'rename up.txt dir1/moved.txt',
      'chmod 600 dir1/moved.txt', 'symlink dir1/moved.txt link.txt', 'ls -l', `get /etc/os-release ${local}/os-release`,
      'ls /bin/sh', 'rm link.txt', 'rm dir1/moved.txt', 'rmdir dir1', 'pwd',
    ].join('\n')}\n`);
    const result = run(`sftp -i ${key} -b ${batch} -P ${server.port} ${SSH_OPTIONS} root@127.0.0.1`);
    assert.equal(result.status, 0, result.stdout.slice(-500) + result.stderr);
    assert.ok(result.stdout.includes('Remote working directory: /root') && result.stdout.includes('/bin/sh'), result.stdout);
    assert.deepEqual(fs.readFileSync(path.join(local, 'os-release')), fs.readFileSync(resolveInRoot(server.rootfs, '/etc/os-release')));
    const copied = run(`scp -s -i ${key} -P ${server.port} ${SSH_OPTIONS} /etc/hostname root@127.0.0.1:/root/scp.txt && ${ssh} 'cat /root/scp.txt'`);
    assert.equal(copied.stdout.trim(), fs.readFileSync('/etc/hostname', 'utf8').trim(), copied.stderr);
  });

  it('forwards ports', async () => {
    const web = http.createServer((_request, response) => response.end('forwarded\n'));
    await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', resolve));
    const target = (web.address() as net.AddressInfo).port;
    const local = await freePort();
    const tunnel = await runAsync(`${ssh} -f -o ExitOnForwardFailure=yes -N -L ${local}:127.0.0.1:${target}; sleep 1; curl -s --max-time 5 http://127.0.0.1:${local}/; pkill -f '[N] -L ${local}:'`, 30_000);
    web.close();
    assert.equal(tunnel.stdout.trim(), 'forwarded', tunnel.stderr);
  });

  it('serves the web terminal', async () => {
    const address = `127.0.0.1:${server.port}`;
    const status = "curl -s -o /dev/null -w '%{http_code}' --max-time 5";
    assert.equal(run(`${status} http://${address}/`).stdout, '401');
    const page = run(`curl -s -u root:${PASSWORD} http://${address}/`).stdout.toLowerCase();
    assert.ok(page.includes('<html') || page.includes('<!doctype'), page.slice(0, 200));
    const token = JSON.parse(run(`curl -s -u root:${PASSWORD} http://${address}/token`).stdout || '{}').token ?? '';
    const socket = net.connect(server.port, '127.0.0.1');
    await new Promise((resolve) => socket.once('connect', resolve));
    socket.write(`GET /ws HTTP/1.1\r\nHost: ${address}\r\nOrigin: http://${address}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
      `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: tty\r\n` +
      `Authorization: Basic ${Buffer.from(`root:${PASSWORD}`).toString('base64')}\r\n\r\n`);
    const response = await new Promise<Buffer>((resolve) => socket.once('data', resolve));
    assert.ok(response.toString().split('\r\n')[0].includes(' 101 '));
    socket.write(wsFrame(Buffer.from(JSON.stringify({ AuthToken: token, columns: 100, rows: 30 }))));
    assert.ok((await wsOutputUntil(socket, SHORT)).includes(SHORT));
    socket.write(wsFrame(Buffer.from('0echo web-$((20+3))\r')));
    assert.ok((await wsOutputUntil(socket, 'web-23')).includes('web-23'));
    socket.destroy();
    const crossSite = run(`${status} -u root:${PASSWORD} -H 'Origin: http://evil.example' -H 'Upgrade: websocket' -H 'Connection: Upgrade' ` +
      `-H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Protocol: tty' -H 'Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}' http://${address}/ws`);
    assert.notEqual(crossSite.stdout, '101');
    assert.deepEqual(showing(PASSWORD), [], 'PASSWORD shows in the process list');
  });

  it('blocks password guessing in the web terminal', async () => {
    const address = `127.0.0.1:${server.port}`;
    const guess = "curl -s -o /dev/null -w '%{http_code}' --max-time 5 --interface 127.0.0.2";
    const answers = Array.from({ length: 10 }, (_, number) => run(`${guess} -u root:guess-${number} http://${address}/`).stdout);
    assert.deepEqual(answers, [...Array(9).fill('401'), '000']);
    assert.equal(run(`${guess} -u root:${PASSWORD} http://${address}/`).stdout, '000');
    assert.ok(await server.waitFor('Blocked 127.0.0.2', 10_000), server.output().slice(-500));
    assert.equal(run(`curl -s -o /dev/null -w '%{http_code}' -u root:${PASSWORD} http://${address}/`).stdout, '200');
  });

  it('is a root shell on the panel console', async () => {
    const since = server.mark();
    server.console('echo console-$((6*7))');
    assert.ok(await server.waitFor('console-42', 10_000, since), server.output(since));
    await sleep(500);
    assert.equal(server.output(since).split('echo console-$((6*7))').length - 1, 1, 'input must be echoed once');
    server.console('exit');
    assert.ok(await server.waitFor('starting a new one', 10_000, since));
    server.console('echo again-$((1+1))');
    assert.ok(await server.waitFor('again-2', 10_000, since));
  });

  const [limit, cpus] = [memoryLimit(), cpuLimit()];
  it('shows its limits inside the VPS', { skip: limit === undefined && cpus === undefined && 'no limits (run inside systemd-run -p MemoryMax=... taskset -c 0-1)' }, () => {
    const result = run(`${ssh} 'cat /proc/meminfo; top -bn1 | head -5; `
      + 'echo cpus $(nproc) $(getconf _NPROCESSORS_CONF) $(grep -c ^processor /proc/cpuinfo) '
      + '$(ls -d /sys/devices/system/cpu/cpu[0-9]* | wc -l) $(cat /sys/devices/system/cpu/online); '
      + "ls /sys/devices/system/cpu/cpu0/topology'");
    if (limit !== undefined) {
      assert.equal(Number(/^MemTotal:\s+(\d+) kB/m.exec(result.stdout)?.[1]), Math.floor(limit / 1024));
      assert.ok(result.stdout.includes(`${(limit / 1048576).toFixed(1)} total`), result.stdout);
    }
    if (cpus !== undefined) {
      assert.ok(result.stdout.includes(`cpus ${cpus} ${cpus} ${cpus} ${cpus} ${cpus === 1 ? '0' : `0-${cpus - 1}`}\n`), result.stdout);
      assert.ok(result.stdout.includes('core_id'), result.stdout); // the host's files behind the shown CPUs
    }
  });

  it('installs packages', () => {
    const result = run(`${ssh} sh -s`, { input: PACKAGE_CHECK, timeout: 1_200_000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.ok(!result.stdout.includes('W:'), result.stdout);
  });

  it('stops cleanly, restarts and runs rc.local', async () => {
    const rcLocal = resolveInRoot(server.rootfs, '/etc/rc.local', false);
    remove(rcLocal);
    fs.writeFileSync(rcLocal, '#!/bin/sh\necho ran > /root/rc-local.txt\nsleep 777 &\n', { mode: 0o755 });
    try {
      run(`${ssh} 'nohup sleep 888 >/dev/null 2>&1 &'`, { timeout: 20_000 });
      const took = await server.stop();
      assert.ok(took !== undefined && took < 10_000, `stopping took ${took} ms`);
      assert.deepEqual([...pidsOf('sleep', '888'), ...runningFrom(server.folder)], []);
      assert.ok(!server.output().includes('Hangup'));
      const since = server.mark();
      assert.ok(await server.start(120_000), server.output(since));
      assert.ok(await server.waitFor('Started /etc/rc.local', 10_000, since));
      await sleep(1000);
      assert.ok(fs.existsSync(resolveInRoot(server.rootfs, '/root/rc-local.txt')));
      assert.ok(pidsOf('sleep', '777').length);
      await server.stop();
      assert.deepEqual([...pidsOf('sleep', '777'), ...runningFrom(server.folder)], []);
    } finally {
      remove(rcLocal);
      if (server.process?.exitCode !== null) await server.start(120_000);
    }
  });
});
