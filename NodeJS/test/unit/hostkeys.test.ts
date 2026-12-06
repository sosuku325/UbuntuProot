import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, it } from 'node:test';
import ssh2 from 'ssh2';
import { loadHostKeys, saveKey } from '../../src/ssh.ts';

let folder: string;
beforeEach(() => (folder = fs.mkdtempSync(path.join(os.tmpdir(), 'hostkeys-'))));
afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

const readable = (key: Buffer | string): boolean => !(ssh2.utils.parseKey(key) instanceof Error);

it('creates host keys, and replaces one that is unreadable', () => {
  const keys = path.join(folder, 'keys');
  const first = loadHostKeys(keys, path.join(folder, 'server.key'));
  assert.ok(first.every(readable));
  assert.equal(fs.statSync(path.join(keys, 'ssh_host_ed25519_key')).mode & 0o777, 0o600);
  fs.writeFileSync(path.join(keys, 'ssh_host_ed25519_key'), first[0].subarray(0, 100)); // cut short by a crash
  const second = loadHostKeys(keys, path.join(folder, 'server.key'));
  assert.ok(readable(second[0]) && !second[0].equals(first[0]));
  assert.ok(second[1].equals(first[1]));
});

it("reuses v2's key", () => {
  const legacy = path.join(folder, 'server.key');
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });
  fs.writeFileSync(legacy, privateKey);
  assert.equal(loadHostKeys(path.join(folder, 'keys'), legacy)[1].toString(), privateKey);
});

it('makes a key again when ssh2 cannot read it back', () => {
  const good = ssh2.utils.generateKeyPairSync('ed25519').private;
  const made = ['-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----', good];
  const file = path.join(folder, 'key');
  saveKey(file, () => made.shift() as string);
  assert.equal(fs.readFileSync(file, 'utf8'), good);
});
