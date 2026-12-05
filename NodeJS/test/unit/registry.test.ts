import assert from 'node:assert/strict';
import { it } from 'node:test';
import { ARCHES } from '../../src/arch.ts';
import { formatImage, listLayers, parseImage, platformManifest, type Manifest, type ManifestSource } from '../../src/registry.ts';

const [AMD64, ARM64] = ARCHES;
const RISCV64 = ARCHES.find((arch) => arch.machine === 'riscv64')!;

it('parses and shows image names', () => {
  const cases: Record<string, [string, string, string, string]> = {
    ubuntu: ['docker.io', 'library/ubuntu', 'latest', 'ubuntu:latest'],
    'Ubuntu:24.04': ['docker.io', 'library/ubuntu', '24.04', 'ubuntu:24.04'],
    'kalilinux/kali-rolling': ['docker.io', 'kalilinux/kali-rolling', 'latest', 'kalilinux/kali-rolling:latest'],
    'ghcr.io/owner/image:tag': ['ghcr.io', 'owner/image', 'tag', 'ghcr.io/owner/image:tag'],
    'localhost:5000/x:y': ['localhost:5000', 'x', 'y', 'localhost:5000/x:y'],
    'ubuntu@sha256:abc': ['docker.io', 'library/ubuntu', 'sha256:abc', 'ubuntu@sha256:abc'],
    'ubuntu:24.04@sha256:abc': ['docker.io', 'library/ubuntu', 'sha256:abc', 'ubuntu@sha256:abc'],
  };
  for (const [text, [registry, repository, tag, shown]] of Object.entries(cases)) {
    const ref = parseImage(text);
    assert.deepEqual([ref.registry, ref.repository, ref.tag], [registry, repository, tag], text);
    assert.equal(formatImage(ref), shown);
  }
});

it('rejects invalid names', () => {
  for (const text of ['bad name!', 'ubuntu:', '/', 'ubuntu:24 04', 'ubuntu:-rc', 'ubuntu@latest', `ubuntu:${'x'.repeat(129)}`]) {
    assert.throws(() => parseImage(text), /not a valid image name/, text);
  }
});

const INDEX: Manifest = { manifests: [
  { digest: 'amd64', platform: { os: 'linux', architecture: 'amd64' } },
  { digest: 'arm64', platform: { os: 'linux', architecture: 'arm64', variant: 'v8' } },
  { digest: 'attestation', platform: { os: 'unknown', architecture: 'unknown' } },
] };
const IMAGE: Manifest = { schemaVersion: 2, config: { digest: 'config' }, layers: [{ digest: 'l1', size: 10 }] };

function registry(manifests: Record<string, Manifest>, configs: Record<string, object> = {}): ManifestSource {
  return {
    manifest: async (reference) => [manifests[reference], `sha256:${reference}`],
    blob: async (digest) => Buffer.from(JSON.stringify(configs[digest])),
  };
}

it('picks the build for this CPU', async () => {
  const [, digest] = await platformManifest(registry({ latest: INDEX, arm64: IMAGE, amd64: IMAGE }), parseImage('ubuntu'), ARM64);
  assert.equal(digest, 'sha256:arm64');
});

it('lists the CPUs an image has when this one is missing', async () => {
  await assert.rejects(platformManifest(registry({ latest: INDEX }), parseImage('ubuntu'), RISCV64), /it has: amd64, arm64\./);
});

it('checks single-platform images', async () => {
  const source = registry({ latest: IMAGE }, { config: { architecture: 'amd64' } });
  assert.equal((await platformManifest(source, parseImage('x'), AMD64))[0], IMAGE);
  await assert.rejects(platformManifest(source, parseImage('x'), ARM64), /built for amd64/);
});

it('lists layers of both manifest versions', () => {
  assert.deepEqual(listLayers(IMAGE), [['l1', 10]]);
  assert.deepEqual(listLayers({ schemaVersion: 1, fsLayers: [{ blobSum: 'top' }, { blobSum: 'bottom' }] }), [['bottom', 0], ['top', 0]]);
});
