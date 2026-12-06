import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { Fatal, say, warn } from './output.ts';
import * as templates from './templates.ts';

export const KEYS = ['OS', 'HOSTNAME', 'PASSWORD', 'PORT', 'DNS'];
const LINE = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;
const HOSTNAME =
  /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

export interface Config {
  readonly os: string;
  readonly hostname: string;
  readonly password: string;
  readonly port: number;
  readonly dns: readonly string[];
}

export function loadConfig(file: string): Config {
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, templates.env(), { mode: 0o600, flag: 'wx' });
    say(`Created ${path.basename(file)} with every setting.`);
  }
  const env = readEnvFile(file);
  for (const key of [...env.keys()].filter((key) => !KEYS.includes(key)).sort()) {
    const guess = closestKey(key);
    warn(`.env: unknown setting ${key}${guess ? `. Did you mean ${guess}?` : ''}`);
  }

  const problems: string[] = [];
  const os = env.get('OS') ?? '';
  if (!os) problems.push('OS is empty. Example: OS=ubuntu:24.04');
  const hostname = env.get('HOSTNAME') ?? '';
  if (!HOSTNAME.test(hostname)) problems.push('HOSTNAME must be a valid host name. Example: HOSTNAME=myvps');
  const password = env.get('PASSWORD') ?? '';
  if (!password) problems.push('PASSWORD is empty');
  const portText = env.get('PORT') || process.env.SERVER_PORT || ''; // set by panels such as Pterodactyl
  const port = /^\d+$/.test(portText) ? Number(portText) : 0;
  if (port < 1 || port > 65535) {
    problems.push(portText ? `PORT=${portText} is not a valid port` : 'PORT is empty and the host does not provide SERVER_PORT');
  }
  const dns = (env.get('DNS') ?? '').split(/[\s,]+/).filter(Boolean);
  for (const address of dns) {
    if (!net.isIP(address)) problems.push(`DNS: ${address} is not an IP address`);
  }
  if (problems.length) throw new Fatal(`Please fix .env:\n  - ${problems.join('\n  - ')}`);
  if (password.length < 8) warn('PASSWORD is shorter than 8 characters; anyone who guesses it gets root.');
  return { os, hostname, password, port, dns };
}

export function readEnvFile(file: string): Map<string, string> {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file));
  } catch (error) {
    if (error instanceof TypeError) throw new Fatal(`${path.basename(file)} must be saved as UTF-8.`);
    throw error;
  }
  const values = new Map<string, string>();
  text.split(/\r\n|[\n\r\u2028\u2029]/).forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const match = LINE.exec(line);
    if (!match) throw new Fatal(`.env line ${index + 1} is not in the form KEY=VALUE`);
    const value = match[2].trim();
    const closing = value[0] === '"' || value[0] === "'" ? value.indexOf(value[0], 1) : -1;
    values.set(match[1], closing > 0 ? value.slice(1, closing) : value.split(/\s+#/, 1)[0]);
  });
  return values;
}

function closestKey(key: string): string | undefined {
  let best: string | undefined;
  let bestScore = 0.6;
  for (const candidate of KEYS) {
    const score = similarity(key.toUpperCase(), candidate);
    if (score >= bestScore) [best, bestScore] = [candidate, score];
  }
  return best;
}

function similarity(a: string, b: string): number {
  let previous = new Array<number>(b.length + 1).fill(0);
  for (const char of a) {
    const current = [0];
    for (let j = 0; j < b.length; j++) {
      current.push(char === b[j] ? previous[j] + 1 : Math.max(previous[j + 1], current[j]));
    }
    previous = current;
  }
  return (2 * previous[b.length]) / (a.length + b.length);
}
