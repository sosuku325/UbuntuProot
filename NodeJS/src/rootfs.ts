import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Arch } from './arch.ts';
import type { Config } from './config.ts';
import * as net from './net.ts';
import { Fatal, say, warn } from './output.ts';
import { BASE_DIR, DATA_DIR, ROOTFS_DIR, RUN_DIR, STATE_FILE } from './paths.ts';
import { formatImage, parseImage, pull } from './registry.ts';
import { extractTar, remove } from './unpack.ts';

const TARBALL_SUFFIXES = ['.tar', '.tar.gz', '.tgz', '.tar.xz', '.txz', '.tar.bz2', '.tbz2', '.tar.zst'];

interface State {
  os?: string;
  origin?: string;
  arch?: string;
  installed?: string;
}

export async function ensureRootfs(config: Config, arch: Arch): Promise<void> {
  if (!fs.existsSync(ROOTFS_DIR)) {
    if (fs.statSync(path.join(BASE_DIR, 'rootfs'), { throwIfNoEntry: false })?.isDirectory()) {
      throw new Fatal(
        'Found ./rootfs from UbuntuProot v2. Move it to ./vps/rootfs to keep your files, or delete it to install a fresh system.',
      );
    }
    return install(config.os, arch);
  }
  const state = readState();
  const installed = state.os;
  if (installed && normalize(installed) !== normalize(config.os)) {
    throw new Fatal(
      `This VPS was installed from ${installed}, but .env now says OS=${config.os}.\n` +
        '  To switch, delete the folder vps/rootfs (this erases everything inside the VPS).\n' +
        `  To keep the current system, set OS=${installed} again.`,
    );
  }
  if (!installed) writeState({ ...state, os: config.os });
}

async function install(osSpec: string, arch: Arch): Promise<void> {
  const staging = path.join(DATA_DIR, 'rootfs.partial');
  const download = path.join(RUN_DIR, 'rootfs.download');
  remove(staging);
  fs.mkdirSync(staging, { recursive: true });
  let origin: string;
  let skipped: number;
  try {
    if (/^https?:\/\//.test(osSpec)) {
      say(`Downloading ${osSpec}…`);
      try {
        await net.download(osSpec, download);
      } catch (error) {
        throw new Fatal(`Could not download OS=${osSpec}: ${net.reason(error)}`);
      }
      [origin, skipped] = [osSpec, await unpack(download, staging, osSpec)];
    } else if (/^(\/|\.\/|\.\.\/|~)/.test(osSpec) || TARBALL_SUFFIXES.some((suffix) => osSpec.toLowerCase().endsWith(suffix))) {
      const archive = path.resolve(BASE_DIR, osSpec.replace(/^~(?=\/|$)/, os.homedir()));
      if (!fs.statSync(archive, { throwIfNoEntry: false })?.isFile()) throw new Fatal(`OS=${osSpec}: ${archive} not found.`);
      say(`Installing ${path.basename(archive)}…`);
      [origin, skipped] = [archive, await unpack(archive, staging, osSpec)];
    } else {
      [origin, skipped] = await pull(parseImage(osSpec), arch, staging);
    }
    flattenSingleDirectory(staging);
    if (!['bin', 'usr', 'etc'].some((name) => fs.existsSync(path.join(staging, name)))) {
      throw new Fatal(`OS=${osSpec} does not contain a Linux system: no /bin, /usr or /etc.`);
    }
  } catch (error) {
    remove(staging);
    throw error;
  } finally {
    remove(download);
  }
  fs.renameSync(staging, ROOTFS_DIR);
  if (skipped) warn(`Skipped ${skipped} file${skipped === 1 ? '' : 's'} of the system image that could not be unpacked.`);
  writeState({ os: osSpec, origin, arch: arch.docker, installed: new Date().toISOString().replace(/\.\d+Z$/, '+00:00') });
}

async function unpack(archive: string, staging: string, osSpec: string): Promise<number> {
  try {
    return await extractTar(archive, staging);
  } catch (error) {
    if (error instanceof Fatal || /^E[A-Z]+$/.test((error as NodeJS.ErrnoException).code ?? '')) throw error;
    throw new Fatal(`OS=${osSpec} could not be unpacked as a tar archive: ${net.reason(error)}`);
  }
}

function normalize(spec: string): string {
  try {
    return formatImage(parseImage(spec));
  } catch {
    return spec.trim();
  }
}

function readState(): State {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) as State;
  } catch {
    return {};
  }
}

function writeState(state: State): void {
  const temporary = `${STATE_FILE}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(temporary, STATE_FILE);
}

function flattenSingleDirectory(root: string): void {
  const entries = fs.readdirSync(root, { withFileTypes: true });
  if (entries.length !== 1 || !entries[0].isDirectory()) return;
  const holder = path.join(root, '.ubuntuproot-flatten');
  fs.renameSync(path.join(root, entries[0].name), holder);
  for (const child of fs.readdirSync(holder)) fs.renameSync(path.join(holder, child), path.join(root, child));
  fs.rmdirSync(holder);
}
