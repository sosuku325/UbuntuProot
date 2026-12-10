import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const BASE_DIR = path.dirname(fs.realpathSync(process.argv[1] ?? '.'));
export const ENV_FILE = path.join(BASE_DIR, '.env');
export const DATA_DIR = path.join(BASE_DIR, 'vps');
export const ROOTFS_DIR = path.join(DATA_DIR, 'rootfs');
export const BIN_DIR = path.join(DATA_DIR, 'bin');
export const KEY_DIR = path.join(DATA_DIR, 'keys');
export const RUN_DIR = path.join(DATA_DIR, 'run');
export const STATE_FILE = path.join(DATA_DIR, 'state.json');

export function socketPath(name: string): string {
  let folder = RUN_DIR;
  if (Buffer.byteLength(path.join(folder, `${name}.sock`)) > 100) { // UNIX socket paths are limited to 108 bytes
    const hash = crypto.createHash('sha1').update(BASE_DIR).digest('hex').slice(0, 8);
    folder = path.join(os.tmpdir(), `ubuntuproot-${process.getuid?.() ?? 0}-${hash}`);
  }
  // ttyd trusts whoever reaches its socket
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const info = fs.lstatSync(folder);
  if (!info.isDirectory() || info.uid !== process.getuid?.()) throw new Error(`${folder} is not a folder of this user`);
  fs.chmodSync(folder, 0o700);
  return path.join(folder, `${name}.sock`);
}
