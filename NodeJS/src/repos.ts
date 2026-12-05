import fs from 'node:fs';
import path from 'node:path';
import type { Guest } from './guest.ts';
import * as net from './net.ts';
import { say } from './output.ts';

const APT_RELEASES: Record<string, [string, string]> = {
  debian: ['http://deb.debian.org/debian', 'http://archive.debian.org/debian'],
  ubuntu: ['http://archive.ubuntu.com/ubuntu', 'http://old-releases.ubuntu.com/ubuntu'],
};
const APT_ARCHIVES: Record<string, string> = {
  'deb.debian.org/debian': 'http://archive.debian.org/debian',
  'ftp.debian.org/debian': 'http://archive.debian.org/debian',
  'httpredir.debian.org/debian': 'http://archive.debian.org/debian',
  'deb.debian.org/debian-security': 'http://archive.debian.org/debian-security',
  'security.debian.org/debian-security': 'http://archive.debian.org/debian-security',
  'security.debian.org': 'http://archive.debian.org/debian-security',
  'archive.ubuntu.com/ubuntu': 'http://old-releases.ubuntu.com/ubuntu',
  'security.ubuntu.com/ubuntu': 'http://old-releases.ubuntu.com/ubuntu',
  'ports.ubuntu.com/ubuntu-ports': 'http://old-releases.ubuntu.com/ubuntu',
};
const APT_LINE = /^(\s*deb(?:-src)?\s+(?:\[[^\]]*\]\s+)?)(\S+)(\s+)(\S+)(.*)$/;

export type ReleaseCheck = (base: string, suite: string) => Promise<boolean | undefined>;
export type Decide = (uri: string, suite: string) => Promise<string | undefined>; // undefined: keep, '': disable, else: the archive

export async function repairRepos(guest: Guest): Promise<void> {
  let changed: number;
  try {
    changed = (await repairApt(guest)) + repairYum(guest);
  } catch {
    return; // never stop the server because of this
  }
  if (changed) say('This release has reached its end of life; adjusted its package sources so installing still works.');
}

async function repairApt(guest: Guest): Promise<number> {
  const files = [guest.path('/etc/apt/sources.list')];
  try {
    const directory = guest.path('/etc/apt/sources.list.d');
    files.push(...fs.readdirSync(directory).sort().map((name) => path.join(directory, name)));
  } catch {
    // no sources.list.d
  }
  const sources = files.filter((file) => /\.(list|sources)$/.test(file) && fs.statSync(file, { throwIfNoEntry: false })?.isFile());
  if (!sources.length) return 0;
  const decide = aptDecider(releaseChecker());
  let changed = 0;
  let moved = false;
  for (const file of sources) {
    const text = fs.readFileSync(file, 'utf8');
    const updated = file.endsWith('.sources')
      ? (await mapSequential(text.split('\n\n'), (stanza) => repairDeb822(stanza, decide))).join('\n\n')
      : (await mapSequential(text.split('\n'), (line) => repairOneLine(line, decide))).join('\n');
    if (updated !== text) {
      guest.writeFile(`/${path.relative(guest.root, file)}`, updated);
      changed++;
      moved ||= updated.includes('archive.debian.org') || updated.includes('old-releases.ubuntu.com');
    }
  }
  if (moved) { // archived Release files are past their Valid-Until date
    guest.writeFile('/etc/apt/apt.conf.d/99ubuntuproot-archive', 'Acquire::Check-Valid-Until "false";\n');
  }
  return changed;
}

function releaseChecker(): ReleaseCheck {
  const known = new Map<string, boolean | undefined>();
  return async (base, suite) => {
    const url = `${base.replace(/\/+$/, '')}/dists/${suite}/Release`;
    if (!known.has(url)) {
      if ([...known.values()].includes(undefined)) return undefined; // offline: stop asking
      try { // retried: a missed answer would leave an end-of-life release unrepaired
        (await net.retry(() => net.open(url, { method: 'HEAD', timeout: 10_000 }))).resume();
        known.set(url, true);
      } catch (error) {
        known.set(url, error instanceof net.HttpError && [404, 410].includes(error.status) ? false : undefined);
      }
    }
    return known.get(url);
  };
}

export function aptDecider(exists: ReleaseCheck): Decide {
  return async (uri, suite) => {
    if (uri.includes('esm.ubuntu.com')) return ''; // needs an Ubuntu Pro subscription
    const key = mirrorKey(uri);
    const archive = APT_ARCHIVES[key];
    if (!archive || suite.endsWith('/')) return undefined;
    const [supported, archived] = APT_RELEASES[key.includes('ubuntu') ? 'ubuntu' : 'debian'];
    const release = suite.split(/[-/]/)[0];
    if ((await exists(supported, release)) !== false || !(await exists(archived, release))) return undefined;
    return (await exists(archive, suite)) ? archive : '';
  };
}

export function repairYum(guest: Guest): number {
  let changed = 0;
  let files: string[];
  try {
    const directory = guest.path('/etc/yum.repos.d');
    files = fs.readdirSync(directory).filter((name) => name.endsWith('.repo')).sort().map((name) => path.join(directory, name));
  } catch {
    return 0;
  }
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    if (text.includes('archive.kernel.org') || !/mirror(list)?\.centos\.org/.test(text)) continue; // already repaired, or not CentOS
    const updated = text
      .replace(/^mirrorlist=/gm, '#mirrorlist=')
      .replace(/^#\s*baseurl=/gm, 'baseurl=')
      .replace(/mirror\.centos\.org/g, 'vault.centos.org')
      // kernel.org's copy as a fallback: vault.centos.org answers 403 when busy
      .replace(/^baseurl=(https?:\/\/vault\.centos\.org\/(\S+))$/gm, 'baseurl=$1\n        https://archive.kernel.org/centos-vault/$2');
    if (updated !== text) {
      guest.writeFile(`/${path.relative(guest.root, file)}`, updated);
      changed++;
    }
  }
  return changed;
}

export function mirrorKey(uri: string): string {
  try {
    const parsed = new URL(uri);
    return parsed.host.toLowerCase().replace(/^[a-z]{2}\.(archive\.ubuntu\.com)$/, '$1') + parsed.pathname.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export async function repairOneLine(line: string, decide: Decide): Promise<string> {
  const match = APT_LINE.exec(line);
  if (!match) return line;
  const [, head, uri, gap, suite, tail] = match;
  const choice = await decide(uri, suite);
  if (choice === undefined) return line;
  if (choice === '') return `# ${line}  # disabled by UbuntuProot: no longer available`;
  return `${head}${choice}${gap}${suite}${tail}`;
}

export async function repairDeb822(stanza: string, decide: Decide): Promise<string> {
  const uris = /^URIs:[ \t]*(\S+)[ \t]*$/m.exec(stanza);
  const suites = /^Suites:[ \t]*(.+)$/m.exec(stanza);
  if (!uris || !suites || /^Enabled:\s*no/im.test(stanza)) return stanza;
  const choices = new Map<string, string | undefined>();
  for (const suite of suites[1].trim().split(/\s+/)) choices.set(suite, await decide(uris[1], suite));
  if ([...choices.values()].includes(undefined)) return stanza;
  const kept = [...choices].filter(([, choice]) => choice).map(([suite]) => suite);
  if (!kept.length) return `${stanza}\nEnabled: no`;
  return stanza.replace(uris[0], `URIs: ${choices.get(kept[0])}`).replace(suites[0], `Suites: ${kept.join(' ')}`);
}

async function mapSequential<T>(items: T[], action: (item: T) => Promise<T>): Promise<T[]> {
  const results: T[] = [];
  for (const item of items) results.push(await action(item));
  return results;
}
