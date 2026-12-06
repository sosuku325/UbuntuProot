import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, it, mock } from 'node:test';
import { KEYS, loadConfig, readEnvFile, type Config } from '../../src/config.ts';
import { Fatal } from '../../src/output.ts';

let folder: string;
beforeEach(() => (folder = fs.mkdtempSync(path.join(os.tmpdir(), 'config-'))));
afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

function envFile(content: string | Buffer): string {
  const file = path.join(folder, '.env');
  fs.writeFileSync(file, content);
  return file;
}

function load(content: string, serverPort?: string): { config: Config; warnings: string[] } {
  const saved = process.env.SERVER_PORT;
  if (serverPort) process.env.SERVER_PORT = serverPort;
  else delete process.env.SERVER_PORT;
  const output: string[] = [];
  const write = mock.method(process.stdout, 'write', (text: string) => output.push(text) > 0);
  try {
    return { config: loadConfig(envFile(content)), warnings: output.map((line) => line.replace(/^\S*\[vps\]\S* /, '').trim()) };
  } finally {
    write.mock.restore();
    if (saved === undefined) delete process.env.SERVER_PORT;
    else process.env.SERVER_PORT = saved;
  }
}

it('reads quotes, comments, export, a BOM and CRLF', () => {
  const values = readEnvFile(envFile('﻿export PASSWORD="pa ss # word"  # note\r\nDNS=1.1.1.1 # note\nHOSTNAME=\'my#host\'\nOS=a#b\n\n# comment\n'));
  assert.deepEqual(Object.fromEntries(values), { PASSWORD: 'pa ss # word', DNS: '1.1.1.1', HOSTNAME: 'my#host', OS: 'a#b' });
});

it('reports other encodings', () => {
  assert.throws(() => readEnvFile(envFile(Buffer.from([0x50, 0x3d, 0x83, 0x70]))), /UTF-8/);
});

it('reports a malformed line without its content', () => {
  assert.throws(() => readEnvFile(envFile('OS=ubuntu\nPASSWORD secret\n')), (error: Error) =>
    error instanceof Fatal && error.message.includes('line 2') && !error.message.includes('secret'));
});

it('loads a valid file', () => {
  const { config, warnings } = load('OS=ubuntu:24.04\nHOSTNAME=my.box\nPASSWORD=longpassword\nPORT=2222\nDNS=1.1.1.1, 8.8.8.8\n');
  assert.deepEqual(config, { os: 'ubuntu:24.04', hostname: 'my.box', password: 'longpassword', port: 2222, dns: ['1.1.1.1', '8.8.8.8'] });
  assert.deepEqual(warnings, []);
});

it('takes the port from Pterodactyl', () => {
  assert.equal(load('OS=alpine\nHOSTNAME=box\nPASSWORD=longpassword\n', '25565').config.port, 25565);
});

it('reports every problem at once', () => {
  assert.throws(() => load('OS=\nHOSTNAME=bad_name\nPASSWORD=\nPORT=70000\nDNS=1.1.1.1,nope\n'), (error: Error) =>
    ['OS is empty', 'HOSTNAME must be', 'PASSWORD is empty', 'PORT=70000', 'DNS: nope'].every((part) => error.message.includes(part)));
  assert.throws(() => load('OS=alpine\nHOSTNAME=box\nPASSWORD=longpassword\n'), /SERVER_PORT/);
  for (const port of ['²', '２２２２']) {
    assert.throws(() => load(`OS=alpine\nHOSTNAME=box\nPASSWORD=longpassword\nPORT=${port}\n`), new RegExp(`PORT=${port} is not a valid port`));
  }
});

it('warns about typos and short passwords', () => {
  const { warnings } = load('OS=alpine\nHOSTNAME=box\nhostnam=x\nPASSWORD=short\nPORT=1\n');
  assert.ok(warnings.includes('.env: unknown setting hostnam. Did you mean HOSTNAME?'), warnings.join('|'));
  assert.ok(warnings.some((warning) => warning.includes('shorter than 8')));
});

it('creates a missing .env with every setting', () => {
  const file = path.join(folder, '.env');
  const write = mock.method(process.stdout, 'write', () => true);
  try {
    assert.throws(() => loadConfig(file), /PASSWORD is empty/);
  } finally {
    write.mock.restore();
  }
  assert.deepEqual([...readEnvFile(file).keys()].sort(), [...KEYS].sort());
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});
