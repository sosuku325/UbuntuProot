import zlib from 'node:zlib';

export interface Entry {
  name: string;
  type?: string;
  data?: string | Buffer;
  mode?: number;
  linkname?: string;
}

export function tarGz(entries: Entry[]): Buffer {
  return zlib.gzipSync(tar(entries));
}

export function tar(entries: Entry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.data ?? '');
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, 100);
    header.write(octal(entry.mode ?? 0o644, 7), 100);
    header.write(octal(0, 7), 108);
    header.write(octal(0, 7), 116);
    header.write(octal(data.length, 11), 124);
    header.write(octal(0, 11), 136);
    header.write(' '.repeat(8), 148);
    header.write(entry.type ?? '0', 156);
    header.write(entry.linkname ?? '', 157, 100);
    header.write('ustar\u000000', 257);
    header.write(`${octal(header.reduce((sum, byte) => sum + byte, 0), 6)}\u0000 `, 148);
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

export function pax(records: Record<string, string>): Entry {
  const body = Object.entries(records).map(([key, value]) => {
    const text = ` ${key}=${value}\n`;
    let length = text.length;
    while (`${length}${text}`.length !== length) length = `${length}${text}`.length;
    return `${length}${text}`;
  }).join('');
  return { name: 'PaxHeader', type: 'x', data: body };
}

function octal(value: number, width: number): string {
  return value.toString(8).padStart(width, '0');
}
