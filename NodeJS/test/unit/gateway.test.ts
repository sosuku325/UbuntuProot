import assert from 'node:assert/strict';
import net from 'node:net';
import { after, before, it, mock } from 'node:test';
import { LOGIN_FAILURES, LoginGuard, MAX_CONNECTIONS, MAX_PER_ADDRESS, Slots, sniff, type Kind } from '../../src/gateway.ts';
import { sleep } from '../../src/net.ts';

let server: net.Server;
const accepted: net.Socket[] = [];

before(async () => {
  server = net.createServer((socket) => accepted.push(socket));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});
after(() => server.close());

async function classify(chunks: string[], { delay = 0, close = false } = {}): Promise<Kind> {
  const client = net.connect((server.address() as net.AddressInfo).port, '127.0.0.1');
  await new Promise((resolve) => client.once('connect', resolve));
  while (accepted.length === 0) await sleep(5);
  const socket = accepted.shift() as net.Socket;
  const result = sniff(socket, 500);
  for (const [index, chunk] of chunks.entries()) {
    if (index) await sleep(delay);
    client.write(chunk);
  }
  if (close) client.end();
  const kind = await result;
  client.destroy();
  socket.destroy();
  return kind;
}

it('recognises SSH, HTTP and other protocols', async () => {
  assert.equal(await classify(['SSH-2.0-OpenSSH_9.6\r\n']), 'ssh');
  assert.equal(await classify(['GET / HTTP/1.1\r\n']), 'http');
  assert.equal(await classify(['\x16\x03\x01\x02\x00']), 'unknown');
  assert.equal(await classify(['GE', 'T / HTTP/1.1\r\n'], { delay: 100 }), 'http');
});

it('treats silence as SSH and notices closed connections', async () => {
  assert.equal(await classify([]), 'ssh');
  assert.equal(await classify([], { close: true }), 'closed');
});

it('keeps what it read for the next reader', async () => {
  const client = net.connect((server.address() as net.AddressInfo).port, '127.0.0.1');
  await new Promise((resolve) => client.once('connect', resolve));
  while (accepted.length === 0) await sleep(5);
  const socket = accepted.shift() as net.Socket;
  client.write('SSH-2.0-test\r\n');
  assert.equal(await sniff(socket, 500), 'ssh');
  const received = new Promise<Buffer>((resolve) => socket.once('data', resolve));
  socket.resume(); // as ssh2 and pipe() do
  const data = await received;
  assert.equal(data.toString(), 'SSH-2.0-test\r\n');
  client.destroy();
  socket.destroy();
});

it('limits connections in all and per address', () => {
  const slots = new Slots();
  for (let count = 0; count < MAX_PER_ADDRESS; count++) assert.ok(slots.take('192.0.2.1'));
  assert.ok(!slots.take('192.0.2.1'));
  slots.release('192.0.2.1');
  assert.ok(slots.take('192.0.2.1'));
  for (let count = 0; count < MAX_CONNECTIONS - MAX_PER_ADDRESS; count++) assert.ok(slots.take(`198.51.100.${count}`));
  assert.ok(!slots.take('203.0.113.1'));
});

it('blocks an address after repeated failures, and forgets them after a success', () => {
  const write = mock.method(process.stdout, 'write', () => true);
  try {
    const guard = new LoginGuard();
    for (let attempt = 1; attempt < LOGIN_FAILURES; attempt++) guard.failed('192.0.2.1');
    assert.ok(!guard.isBanned('192.0.2.1'));
    guard.failed('192.0.2.1');
    assert.ok(guard.isBanned('192.0.2.1') && !guard.isBanned('192.0.2.2'));
    assert.equal(write.mock.callCount(), 1);

    const forgiving = new LoginGuard();
    for (let attempt = 1; attempt < LOGIN_FAILURES; attempt++) forgiving.failed('192.0.2.3');
    forgiving.succeeded('192.0.2.3');
    forgiving.failed('192.0.2.3');
    assert.ok(!forgiving.isBanned('192.0.2.3'));
  } finally {
    write.mock.restore();
  }
});
