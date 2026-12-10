import assert from 'node:assert/strict';
import { afterEach, beforeEach, it, mock } from 'node:test';
import { LOGIN_FAILURES, LoginGuard } from '../../src/gateway.ts';
import { BAD_REQUEST, PasswordCheck, Refused, TOO_LARGE, UNAUTHORIZED } from '../../src/web.ts';

const TOKEN = Buffer.from('root:ttyds-own').toString('base64');
const UPGRADE = 'GET /ws HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n';
let guard: LoginGuard;
let restore: () => void;

beforeEach(() => {
  guard = new LoginGuard();
  const write = mock.method(process.stdout, 'write', () => true);
  restore = () => write.mock.restore();
});
afterEach(() => restore());

const basic = (password: string): string => `Authorization: Basic ${Buffer.from(`root:${password}`).toString('base64')}\r\n`;
const check = (password = 'secret'): PasswordCheck => new PasswordCheck(password, TOKEN, guard, '192.0.2.1');
const feed = (target: PasswordCheck, text: string): string => target.feed(Buffer.from(text, 'latin1')).toString('latin1');
const refusal = (action: () => unknown): string => {
  try {
    action();
  } catch (error) {
    if (error instanceof Refused) return error.answer;
    throw error;
  }
  throw new Error('not refused');
};

it('passes requests without a password', () => {
  assert.equal(feed(check(), 'GET / HTTP/1.1\r\nHost: box\r\n\r\n'), 'GET / HTTP/1.1\r\nHost: box\r\n\r\n');
});

it("swaps the right password for ttyd's own", () => {
  assert.equal(feed(check(), `GET / HTTP/1.1\r\n${basic('secret')}Host: box\r\n\r\n`),
    `GET / HTTP/1.1\r\nHost: box\r\nAuthorization: Basic ${TOKEN}\r\n\r\n`);
});

it('counts wrong passwords and blocks the address', () => {
  const target = check();
  for (let attempt = 1; attempt < LOGIN_FAILURES; attempt++) {
    assert.equal(feed(target, `GET / HTTP/1.1\r\n${basic('guess')}\r\n`), 'GET / HTTP/1.1\r\n\r\n');
  }
  assert.equal(refusal(() => feed(target, `GET / HTTP/1.1\r\n${basic('guess')}\r\n`)), '');
  assert.ok(guard.isBanned('192.0.2.1'));
  assert.equal(refusal(() => feed(check(), `GET / HTTP/1.1\r\n${basic('secret')}\r\n`)), '');
});

it('lets the WebSocket through only with the password, then as it is', () => {
  assert.equal(refusal(() => feed(check(), `${UPGRADE}\r\n`)), UNAUTHORIZED);
  const target = check();
  assert.ok(feed(target, `${UPGRADE}${basic('secret')}\r\n\x81\x05frame`).endsWith(`Authorization: Basic ${TOKEN}\r\n\r\n\x81\x05frame`));
  assert.equal(feed(target, '\x81\x02\r\n\r\n'), '\x81\x02\r\n\r\n');
});

it('waits for whole requests and takes several at once', () => {
  const target = check();
  assert.equal(feed(target, `GET / HTTP/1.1\r\n${basic('secret').slice(0, 10)}`), '');
  const passed = feed(target, `${basic('secret').slice(10)}\r\nGET /token HTTP/1.1\r\n\r\nGET /x`);
  assert.equal(passed.split('HTTP/1.1\r\n').length - 1, 2);
  assert.equal(passed.split(TOKEN).length - 1, 1);
});

it('refuses what could carry a hidden request', () => {
  for (const request of [
    'GET / HTTP/1.1\r\nContent-Length: 5\r\n\r\n',
    'POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n',
    'GET / HTTP/1.1\r\n folded: x\r\n\r\n',
    'GET / HTTP/1.1\r\nX: a\nAuthorization: Basic eA==\r\n\r\n',
    'PRI * HTTP/2.0\r\n\r\n',
    'GET / HTTP/1.1\r\nUpgrade: h2c\r\n\r\n',
  ]) {
    assert.equal(refusal(() => feed(check(), request)), BAD_REQUEST, request);
  }
  assert.equal(refusal(() => feed(check(), `GET / HTTP/1.1\r\nX: ${'x'.repeat(20_000)}`)), TOO_LARGE);
});

it('takes long passwords', () => {
  const password = 'p'.repeat(300);
  assert.ok(feed(check(password), `GET / HTTP/1.1\r\n${basic(password)}\r\n`).includes(TOKEN));
});
