import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, it, mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Guest } from '../../src/guest.ts';
import type { Processes } from '../../src/process.ts';
import * as templates from '../../src/templates.ts';

const PYTHON_TEMPLATES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../Python/ubuntuproot/templates');
let root: string;

beforeEach(() => (root = fs.mkdtempSync(path.join(os.tmpdir(), 'guest-'))));
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function put(relative: string, text: string, mode = 0o644): void {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  fs.chmodSync(file, mode);
}

function guest(shell = '/bin/bash', dns: string[] = []): Guest {
  put('etc/passwd', `root:x:0:0:root:/root:${shell}\n`);
  put(shell.slice(1), '');
  return new Guest('/bin/true', { os: 'ubuntu:24.04', hostname: 'my.box', password: 'password', port: 1, dns }, root);
}

const read = (relative: string): string => fs.readFileSync(path.join(root, relative), 'utf8');

it('applies the settings, and keeps doing so on every start', () => {
  put('etc/hosts', '127.0.0.1\tlocalhost\n\n10.0.0.5\tdb\n');
  put('etc/group', 'root:x:0:\n');
  fs.mkdirSync(path.join(root, 'etc/apt'));
  const vps = guest('/bin/bash', ['1.1.1.1']);
  vps.provision();
  vps.provision();
  assert.equal(read('etc/hostname'), 'my.box\n');
  assert.equal(read('etc/hosts'), '127.0.0.1\tlocalhost\n\n10.0.0.5\tdb\n::1\tlocalhost ip6-localhost ip6-loopback\n127.0.1.1\tmy.box my\t# added by UbuntuProot\n');
  assert.equal(read('etc/resolv.conf'), 'nameserver 1.1.1.1\n');
  assert.ok(read('etc/ubuntuproot/bashrc').includes('PS1=${PS1//\\\\h/my}'));
  assert.ok(read('usr/local/bin/hostname').includes("name='my.box'"));
  assert.equal(fs.statSync(path.join(root, 'usr/local/bin/hostname')).mode & 0o111, 0o111);
  assert.ok(read('etc/apt/apt.conf.d/99ubuntuproot').includes('APT::Sandbox::User "root";'));
  assert.ok(read('etc/apt/apt.conf.d/00ubuntuproot').includes('Acquire::Retries "3";'));
  assert.ok(read('etc/group').includes(`:x:${process.getgid?.()}:`));
});

it('writes the same files as the Python version', { skip: !fs.existsSync(PYTHON_TEMPLATES) }, () => {
  const python = (name: string): string => fs.readFileSync(path.join(PYTHON_TEMPLATES, name), 'utf8').replaceAll('@FULL@', 'my.box').replaceAll('@SHORT@', 'my');
  assert.equal(templates.bashrc('my', 'my.box'), python('bashrc'));
  assert.equal(templates.shrc('my', 'my.box'), python('shrc'));
  assert.equal(templates.hostname('my.box'), python('hostname'));
  assert.equal(templates.env(), python('env'));
  assert.equal(templates.aptDefaults(), python('apt-defaults.conf'));
  assert.equal(templates.aptConf(), python('apt.conf'));
});

it('replaces a symlink instead of writing through it', () => {
  const vps = guest();
  const outside = `${root}-outside`;
  fs.symlinkSync(outside, path.join(root, 'etc/resolv.conf'));
  vps.writeFile('/etc/resolv.conf', 'nameserver 9.9.9.9\n');
  assert.ok(!fs.existsSync(outside));
  assert.ok(!fs.lstatSync(path.join(root, 'etc/resolv.conf')).isSymbolicLink());
  fs.symlinkSync(outside, path.join(root, 'etc/hostname.ubuntuproot-new'));
  vps.writeFile('/etc/hostname', 'box\n');
  assert.ok(!fs.existsSync(outside));
  assert.equal(read('etc/hostname'), 'box\n');
});

it('starts the right kind of interactive shell', () => {
  assert.deepEqual(guest('/bin/bash').interactiveShell(true).slice(0, 2), ['/bin/bash', '--noediting']);
  assert.deepEqual(guest('/bin/sh').interactiveShell(), ['/usr/bin/env', 'ENV=/etc/ubuntuproot/shrc', '/bin/sh', '-l']);
  assert.deepEqual(guest('/bin/zsh').interactiveShell(), ['/bin/zsh', '-l']);
});

it('runs rc.local only when it does something and is executable', () => {
  const vps = guest();
  const spawn = mock.fn();
  const processes = { spawn } as unknown as Processes;
  const write = mock.method(process.stdout, 'write', () => true);
  try {
    put('etc/rc.local', '#!/bin/sh\n# comment\nexit 0\n', 0o755);
    vps.startRcLocal(processes);
    put('etc/rc.local', '#!/bin/sh\nstart-my-bot\n', 0o644);
    vps.startRcLocal(processes);
    assert.equal(spawn.mock.callCount(), 0);
    put('etc/rc.local', '#!/bin/sh\nstart-my-bot\n', 0o755);
    vps.startRcLocal(processes);
    assert.equal(spawn.mock.callCount(), 1);
  } finally {
    write.mock.restore();
  }
});

it('finds keys in authorized_keys', () => {
  const vps = guest();
  const key = Buffer.from('key-bytes');
  put('root/.ssh/authorized_keys', `# ssh-ed25519 ${key.toString('base64')} disabled\n`);
  assert.equal(vps.authorizedKey(key), undefined);
  put('root/.ssh/authorized_keys', `command="x" ssh-ed25519 ${key.toString('base64')} me@laptop\n`);
  assert.equal(vps.authorizedKey(key), `ssh-ed25519 ${key.toString('base64')}`);
});
