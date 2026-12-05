import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HOSTNAME, PACKAGE_CHECK, Server, freePort, missingTools, run, sshKey } from './harness.ts';

const DISTROS = (process.env.UBUNTUPROOT_TEST_DISTROS ?? [
  'ubuntu:22.04', 'ubuntu:16.04', 'debian:13', 'debian:9', 'alpine', 'archlinux', 'fedora', 'rockylinux:9',
  'centos:7', 'opensuse/tumbleweed', 'kalilinux/kali-rolling',
].join(' ')).split(/\s+/).filter(Boolean);

describe('distributions', { skip: missingTools }, () => {
  for (const osSpec of DISTROS) {
    it(`installs ${osSpec}, logs in and installs a package`, async () => {
      const key = sshKey();
      const server = new Server('distro', osSpec, await freePort());
      try {
        assert.ok(await server.start(), server.output().slice(-2000));
        server.authorize(key);
        const login = run(`${server.ssh(key)} hostname`, { timeout: 60_000 });
        assert.equal(login.stdout.trim(), HOSTNAME, login.stderr);
        const packages = run(`${server.ssh(key)} sh -s`, { input: PACKAGE_CHECK, timeout: 1_500_000 });
        assert.equal(packages.status, 0, packages.stdout + packages.stderr);
      } finally {
        await server.delete();
      }
    });
  }
});
