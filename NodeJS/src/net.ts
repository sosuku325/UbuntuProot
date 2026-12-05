import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import type { Duplex, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { PROJECT_URL, VERSION } from './project.ts';

export const USER_AGENT = `UbuntuProot/${VERSION} (+${PROJECT_URL})`;

export class HttpError extends Error {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;

  constructor(status: number, url: string, headers: http.IncomingHttpHeaders) {
    super(`HTTP ${status} from ${url}`);
    this.status = status;
    this.headers = headers;
  }
}

export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  auth?: string;
  timeout?: number;
}

export function open(url: string, options: RequestOptions = {}, redirects = 0): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const headers: Record<string, string> = { 'user-agent': USER_AGENT, ...options.headers };
    if (options.auth) headers.authorization = options.auth;
    const client = target.protocol === 'http:' ? http : https;
    const request = client.request(target, { method: options.method ?? 'GET', headers, timeout: options.timeout ?? 30_000 });
    request.on('response', (response) => {
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400 && response.headers.location) {
        response.resume();
        if (redirects === 10) return reject(new Error(`too many redirects from ${url}`));
        // registries redirect downloads to CDNs, which must not get the credentials
        resolve(open(new URL(response.headers.location, target).href, { ...options, auth: undefined }, redirects + 1));
      } else if (status >= 400) {
        response.resume();
        reject(new HttpError(status, url, response.headers));
      } else {
        resolve(response);
      }
    });
    request.on('timeout', () => request.destroy(new Error(`timed out: ${url}`)));
    request.on('error', reject);
    request.end();
  });
}

export async function retry<T>(action: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await action();
    } catch (error) {
      const permanent = error instanceof HttpError && error.status < 500 && error.status !== 429;
      if (permanent || attempt === 3) throw error;
      await sleep(attempt * 3000 - 1000);
    }
  }
}

export function fetchBuffer(url: string, options: RequestOptions = {}): Promise<Buffer> {
  return retry(async () => readAll(await open(url, options)));
}

export async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

export async function download(url: string, dest: string, sha256?: string, auth?: string): Promise<void> {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const partial = `${dest}.part`;
  try {
    await retry(async () => {
      const hash = crypto.createHash('sha256');
      await pipeline(
        await open(url, { auth, timeout: 60_000 }),
        async function* (source: AsyncIterable<Buffer>) {
          for await (const chunk of source) {
            hash.update(chunk);
            yield chunk;
          }
        },
        fs.createWriteStream(partial),
      );
      if (sha256 && hash.digest('hex') !== sha256.toLowerCase()) throw new Error(`checksum mismatch for ${url}`);
      fs.renameSync(partial, dest);
    });
  } finally {
    fs.rmSync(partial, { force: true });
  }
}

export function reason(error: unknown): string {
  if (error instanceof HttpError) return `HTTP ${error.status}`;
  return error instanceof Error ? error.message : String(error);
}

export function relay(a: Duplex, b: Duplex): void {
  const close = (): void => {
    a.destroy();
    b.destroy();
  };
  for (const stream of [a, b]) stream.once('close', close).on('error', close);
  a.pipe(b);
  b.pipe(a);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
