import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { Guest } from '../../src/guest.ts';
import { aptDecider, mirrorKey, repairDeb822, repairOneLine, repairYum, type Decide } from '../../src/repos.ts';

const DEBIAN = 'http://deb.debian.org/debian';
const ARCHIVE = 'http://archive.debian.org/debian';

function exists(available: Record<string, boolean>) {
  return async (base: string, suite: string): Promise<boolean | undefined> => available[`${base.replace(/\/+$/, '')}/${suite}`];
}

it('moves a retired release to the archive', async () => {
  const decide = aptDecider(exists({ [`${DEBIAN}/stretch`]: false, [`${ARCHIVE}/stretch`]: true, [`${ARCHIVE}/stretch-updates`]: false }));
  assert.equal(await decide(DEBIAN, 'stretch'), ARCHIVE);
  assert.equal(await decide(DEBIAN, 'stretch-updates'), '');
});

it('leaves supported, unknown and offline releases alone', async () => {
  assert.equal(await aptDecider(exists({ [`${DEBIAN}/trixie`]: true }))(DEBIAN, 'trixie'), undefined);
  assert.equal(await aptDecider(exists({}))(DEBIAN, 'trixie'), undefined);
  assert.equal(await aptDecider(exists({}))('http://example.com/debian', 'stretch'), undefined);
});

it('disables Ubuntu Pro entries and treats country mirrors as official', async () => {
  assert.equal(await aptDecider(exists({}))('https://esm.ubuntu.com/ubuntu', 'trusty'), '');
  assert.equal(mirrorKey('http://jp.archive.ubuntu.com/ubuntu/'), 'archive.ubuntu.com/ubuntu');
});

const decide: Decide = async (_uri, suite) => ({ a: undefined, b: '', c: 'http://new/debian' } as Record<string, string | undefined>)[suite];

it('rewrites one-line sources', async () => {
  assert.equal(await repairOneLine('deb http://old/debian a main', decide), 'deb http://old/debian a main');
  assert.equal(await repairOneLine('deb http://old/debian b main', decide), '# deb http://old/debian b main  # disabled by UbuntuProot: no longer available');
  assert.equal(await repairOneLine('deb [arch=amd64] http://old/debian c main', decide), 'deb [arch=amd64] http://new/debian c main');
});

it('rewrites deb822 sources', async () => {
  const stanza = (suites: string): string => `Types: deb\nURIs: http://old/debian\nSuites: ${suites}\nComponents: main`;
  assert.equal(await repairDeb822(stanza('c b'), decide), 'Types: deb\nURIs: http://new/debian\nSuites: c\nComponents: main');
  assert.equal(await repairDeb822(stanza('b'), decide), `${stanza('b')}\nEnabled: no`);
  assert.equal(await repairDeb822(stanza('a c'), decide), stanza('a c'));
});

it('points CentOS at the vault and its mirror, once', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yum-'));
  try {
    const repo = path.join(root, 'etc/yum.repos.d/CentOS-Base.repo');
    fs.mkdirSync(path.dirname(repo), { recursive: true });
    fs.writeFileSync(repo, '[base]\nmirrorlist=http://mirrorlist.centos.org/?release=7\n#baseurl=http://mirror.centos.org/centos/$releasever/os/$basearch/\n');
    const guest = new Guest('/bin/true', { os: 'centos:7', hostname: 'box', password: 'password', port: 1, dns: [] }, root);
    assert.equal(repairYum(guest), 1);
    assert.equal(fs.readFileSync(repo, 'utf8'),
      '[base]\n#mirrorlist=http://mirrorlist.centos.org/?release=7\nbaseurl=http://vault.centos.org/centos/$releasever/os/$basearch/\n' +
      '        https://archive.kernel.org/centos-vault/centos/$releasever/os/$basearch/\n');
    assert.equal(repairYum(guest), 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
