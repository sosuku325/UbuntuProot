import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Arch } from './arch.ts';
import * as net from './net.ts';
import { Fatal, say } from './output.ts';
import { RUN_DIR } from './paths.ts';
import { extractTar, remove } from './unpack.ts';

const MIRRORS: Record<string, string[]> = { 'docker.io': ['registry-1.docker.io', 'mirror.gcr.io'] };
const TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const DIGEST = /^[a-z0-9]+(?:[.+_-][a-z0-9]+)*:[A-Za-z0-9=_-]+$/;
const MANIFEST_TYPES = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.docker.distribution.manifest.v1+prettyjws',
].join(', ');

export interface ImageRef {
  readonly registry: string;
  readonly repository: string;
  readonly tag: string;
}

export interface Manifest {
  schemaVersion?: number;
  manifests?: Array<{ digest: string; platform?: { os?: string; architecture?: string; variant?: string } }>;
  config?: { digest: string };
  layers?: Array<{ digest: string; size?: number }>;
  fsLayers?: Array<{ blobSum: string }>;
  architecture?: string;
}

export interface ManifestSource {
  manifest(reference: string): Promise<[Manifest, string]>;
  blob(digest: string): Promise<Buffer>;
}

export function parseImage(text: string): ImageRef {
  let name = text.trim();
  let tag = 'latest';
  let valid = TAG;
  const hasTag = (): boolean => name.lastIndexOf(':') > name.lastIndexOf('/');
  if (name.includes('@')) {
    [name, tag, valid] = [name.slice(0, name.indexOf('@')), name.slice(name.indexOf('@') + 1), DIGEST];
    if (hasTag()) name = name.slice(0, name.lastIndexOf(':')); // name:tag@digest: the digest decides
  } else if (hasTag()) {
    [name, tag] = [name.slice(0, name.lastIndexOf(':')), name.slice(name.lastIndexOf(':') + 1)];
  }
  const slash = name.indexOf('/');
  const first = slash < 0 ? name : name.slice(0, slash);
  const rest = slash < 0 ? '' : name.slice(slash + 1);
  let registry = 'docker.io';
  let repository = name.toLowerCase();
  if (rest && (first.includes('.') || first.includes(':') || first === 'localhost')) {
    registry = first.toLowerCase();
    repository = rest.toLowerCase();
  }
  if (registry === 'docker.io' && !repository.includes('/')) repository = `library/${repository}`;
  if (!valid.test(tag) || !/^[a-z0-9][a-z0-9._/-]*$/.test(repository)) {
    throw new Fatal(`OS=${text} is not a valid image name. Examples: ubuntu:24.04, debian:13, alpine`);
  }
  return { registry, repository, tag };
}

export function formatImage(ref: ImageRef): string {
  const official = ref.registry === 'docker.io';
  const repository = official && ref.repository.startsWith('library/') ? ref.repository.slice('library/'.length) : ref.repository;
  return `${official ? '' : `${ref.registry}/`}${repository}${ref.tag.includes(':') ? '@' : ':'}${ref.tag}`;
}

class Registry implements ManifestSource {
  readonly base: string;
  readonly repository: string;
  auth: string | undefined;
  private challenge = '';

  constructor(host: string, repository: string) {
    this.base = `https://${host}/v2/${repository}/`;
    this.repository = repository;
  }

  async manifest(reference: string): Promise<[Manifest, string]> {
    const response = await this.open(`manifests/${reference}`, MANIFEST_TYPES);
    const body = await net.readAll(response);
    const digest = String(response.headers['docker-content-digest'] ?? '') || `sha256:${crypto.createHash('sha256').update(body).digest('hex')}`;
    try {
      return [JSON.parse(body.toString('utf8')) as Manifest, digest];
    } catch {
      throw new Error('the registry sent an unexpected answer (not an image manifest)');
    }
  }

  async blob(digest: string): Promise<Buffer> {
    return net.readAll(await this.open(`blobs/${digest}`));
  }

  async downloadBlob(digest: string, dest: string): Promise<void> {
    const [algorithm, expected] = digest.split(':');
    const checksum = algorithm === 'sha256' ? expected : undefined;
    try {
      await net.download(`${this.base}blobs/${digest}`, dest, checksum, this.auth);
    } catch (error) {
      if (!(error instanceof net.HttpError && error.status === 401)) throw error;
      await this.login(''); // the token expired during a long download
      await net.download(`${this.base}blobs/${digest}`, dest, checksum, this.auth);
    }
  }

  private async open(resource: string, accept?: string) {
    const attempt = () => net.retry(() => net.open(this.base + resource, { headers: accept ? { accept } : {}, auth: this.auth }));
    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof net.HttpError && error.status === 401)) throw error;
      await this.login(String(error.headers['www-authenticate'] ?? ''));
      return attempt();
    }
  }

  private async login(challenge: string): Promise<void> {
    this.challenge = challenge || this.challenge;
    const fields = new Map([...this.challenge.matchAll(/(\w+)="([^"]*)"/g)].map((match) => [match[1], match[2]]));
    const realm = fields.get('realm');
    if (!realm) throw new Error('the registry asked for an unsupported kind of login');
    const query = new URLSearchParams({ service: fields.get('service') ?? '', scope: `repository:${this.repository}:pull` });
    const data = JSON.parse((await net.fetchBuffer(`${realm}?${query}`)).toString('utf8')) as { token?: string; access_token?: string };
    this.auth = `Bearer ${data.token ?? data.access_token}`;
  }
}

export async function pull(ref: ImageRef, arch: Arch, root: string): Promise<[string, number]> {
  const blob = path.join(RUN_DIR, 'layer.download');
  const problems: string[] = [];
  for (const host of MIRRORS[ref.registry] ?? [ref.registry]) {
    const registry = new Registry(host, ref.repository);
    try {
      const [manifest, digest] = await platformManifest(registry, ref, arch);
      const layers = listLayers(manifest);
      const total = layers.reduce((sum, [, size]) => sum + size, 0);
      say(`Downloading ${formatImage(ref)} (${arch.docker}${total ? `, ${Math.round(total / 1e6)} MB` : ''})…`);
      let skipped = 0;
      for (const [index, [layer]] of layers.entries()) {
        await registry.downloadBlob(layer, blob);
        skipped += await extractTar(blob, root, index > 0);
      }
      return [`${host}/${ref.repository}@${digest}`, skipped];
    } catch (error) {
      if (error instanceof Fatal) throw error;
      if (error instanceof net.HttpError && [401, 403, 404].includes(error.status)) {
        throw new Fatal(`Image ${formatImage(ref)} was not found or is private. Check OS= in .env.`);
      }
      problems.push(`${host}: ${net.reason(error)}`);
    } finally {
      remove(blob);
    }
    for (const child of fs.readdirSync(root)) remove(path.join(root, child));
  }
  throw new Fatal(`Could not download ${formatImage(ref)}:\n  ${problems.join('\n  ')}`);
}

export async function platformManifest(registry: ManifestSource, ref: ImageRef, arch: Arch): Promise<[Manifest, string]> {
  const [manifest, digest] = await registry.manifest(ref.tag);
  if (manifest.manifests) {
    const candidates = manifest.manifests.filter(
      (entry) => entry.platform?.os === 'linux' && entry.platform.architecture === arch.docker,
    );
    if (!candidates.length) {
      const available = [...new Set(manifest.manifests.map((entry) => entry.platform?.architecture ?? '?'))]
        .filter((name) => name !== 'unknown')
        .sort();
      throw new Fatal(`${formatImage(ref)} has no build for this CPU, ${arch.docker}; it has: ${available.join(', ')}.`);
    }
    const exact = candidates.filter((entry) => (entry.platform?.variant ?? arch.variant) === arch.variant);
    return registry.manifest((exact[0] ?? candidates[0]).digest);
  }
  const builtFor =
    manifest.schemaVersion === 1
      ? manifest.architecture
      : (JSON.parse((await registry.blob(manifest.config?.digest ?? '')).toString('utf8')) as { architecture?: string }).architecture;
  if (builtFor && builtFor !== arch.docker) {
    throw new Fatal(`${formatImage(ref)} is built for ${builtFor}, but this server is ${arch.docker}.`);
  }
  return [manifest, digest];
}

export function listLayers(manifest: Manifest): Array<[string, number]> {
  if (manifest.schemaVersion === 1) return (manifest.fsLayers ?? []).map((layer) => [layer.blobSum, 0] as [string, number]).reverse();
  if (!manifest.layers) throw new Error('the image manifest lists no layers');
  return manifest.layers.map((layer) => [layer.digest, Number(layer.size ?? 0)]);
}
