import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, it } from 'node:test';
import zlib from 'node:zlib';
import { extractTar, resolveInRoot } from '../../src/unpack.ts';
import { pax, tar, tarGz, type Entry } from '../tar.ts';

let base: string;
let root: string;
let outside: string;
let counter = 0;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'unpack-'));
  root = path.join(base, 'root');
  outside = path.join(base, 'outside');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

function extract(entries: Entry[], whiteouts = false): Promise<number> {
  const archive = path.join(base, `layer${counter++}.tar.gz`);
  fs.writeFileSync(archive, tarGz(entries));
  return extractTar(archive, root, whiteouts);
}

const exists = (relative: string): boolean => fs.existsSync(path.join(root, relative));

it('unpacks files, directories and absolute symlinks', async () => {
  await extract([
    { name: 'etc', type: '5', mode: 0o755 }, { name: 'etc/hostname', data: 'box\n' },
    { name: 'usr/bin/tool', data: '#!/bin/sh\n', mode: 0o755 },
    { name: 'etc/alternatives/awk', type: '2', linkname: '/usr/bin/mawk' },
  ]);
  assert.equal(fs.readFileSync(path.join(root, 'etc/hostname'), 'utf8'), 'box\n');
  assert.equal(fs.statSync(path.join(root, 'usr/bin/tool')).mode & 0o777, 0o755);
  assert.equal(fs.readlinkSync(path.join(root, 'etc/alternatives/awk')), '/usr/bin/mawk');
});

it('keeps names inside the root', async () => {
  const skipped = await extract([{ name: '../escape', data: 'x' }, { name: 'a/../../escape2', data: 'x' }, { name: '/abs/file', data: 'x' }]);
  assert.ok(!fs.existsSync(path.join(base, 'escape')) && !fs.existsSync(path.join(base, 'escape2')));
  assert.ok(exists('abs/file'));
  assert.equal(skipped, 0);
});

it('does not let links in the archive redirect writes', async () => {
  await extract([
    { name: 'absolute', type: '2', linkname: outside }, { name: 'absolute/owned', data: 'x' },
    { name: 'relative', type: '2', linkname: '../outside' }, { name: 'relative/owned2', data: 'x' },
  ]);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.ok(exists(`${outside.slice(1)}/owned`) && exists('outside/owned2'));
});

it('handles hard links, and skips bad ones without losing what follows', async () => {
  const secret = path.join(outside, 'secret');
  fs.writeFileSync(secret, 'secret');
  const skipped = await extract([
    { name: 'a', data: 'data' }, { name: 'b', type: '1', linkname: 'a' },
    { name: 'c', type: '1', linkname: '../outside/secret' },
    { name: 's', type: '2', linkname: secret }, { name: 't', type: '1', linkname: 's' },
    { name: 'missing', type: '1', linkname: 'nothing' }, { name: 'after', data: 'still unpacked' },
  ]);
  assert.equal(fs.statSync(path.join(root, 'a')).ino, fs.statSync(path.join(root, 'b')).ino);
  assert.ok(!fs.existsSync(path.join(root, 'c')));
  assert.ok(fs.lstatSync(path.join(root, 't')).isSymbolicLink());
  assert.equal(fs.statSync(secret).nlink, 1);
  assert.ok(exists('after'));
  assert.equal(skipped, 2);
});

it('skips device files', async () => {
  await extract([{ name: 'dev/null', type: '3' }, { name: 'dev/fifo', type: '6' }]);
  assert.ok(!exists('dev/null') && !exists('dev/fifo'));
});

it('fills read-only directories and leaves them usable', async () => {
  await extract([{ name: 'ro', type: '5', mode: 0o555 }, { name: 'ro/inner', data: 'x' }]);
  assert.ok(exists('ro/inner'));
  assert.equal(fs.statSync(path.join(root, 'ro')).mode & 0o777, 0o755);
});

it('applies whiteouts to lower layers only', async () => {
  await extract([{ name: 'a/file1', data: '1' }, { name: 'b/file2', data: '2' }, { name: 'c/file3', data: '3' }, { name: 'd/old', data: 'o' }]);
  await extract([
    { name: 'a/.wh.file1' }, { name: 'b/.wh..wh..opq' }, { name: 'b/new', data: 'n' }, { name: '.wh.c' },
    { name: 'd/new', data: 'n' }, { name: 'd/.wh..wh..opq' }, // this layer's own entries may come first
  ], true);
  assert.ok(!exists('a/file1') && !exists('b/file2') && !exists('c') && !exists('d/old'));
  assert.ok(exists('b/new') && exists('d/new'));
  assert.ok(!exists('a/.wh.file1'));
});

it('reads PAX names', async () => {
  const long = `${'x'.repeat(120)}/file`;
  await extract([pax({ path: long }), { name: 'ignored', data: 'long' }]);
  assert.equal(fs.readFileSync(path.join(root, long), 'utf8'), 'long');
});

it('reads zstd layers', { skip: !('zstdCompressSync' in zlib) }, async () => {
  const archive = path.join(base, 'layer.tar.zst');
  const compress = (zlib as unknown as { zstdCompressSync(data: Buffer): Buffer }).zstdCompressSync;
  fs.writeFileSync(archive, compress(tar([{ name: 'etc/hostname', data: 'box\n' }])));
  assert.equal(await extractTar(archive, root), 0);
  assert.equal(fs.readFileSync(path.join(root, 'etc/hostname'), 'utf8'), 'box\n');
});

it('explains zstd on Node.js without it', { skip: 'createZstdDecompress' in zlib }, async () => {
  const archive = path.join(base, 'layer.zst');
  fs.writeFileSync(archive, Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.alloc(16)]));
  await assert.rejects(extractTar(archive, root), /zstd/);
});

it('detects symlink loops', () => {
  fs.symlinkSync('b', path.join(root, 'a'));
  fs.symlinkSync('a', path.join(root, 'b'));
  assert.throws(() => resolveInRoot(root, 'a/file'), { code: 'ELOOP' });
});
