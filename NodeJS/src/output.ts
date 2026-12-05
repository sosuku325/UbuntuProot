const color = process.stdout.isTTY === true;

export class Fatal extends Error {}

export function say(message: string): void {
  print('1;36', message);
}

export function warn(message: string): void {
  print('1;33', message);
}

export function error(message: string): void {
  print('1;31', message);
}

function print(code: string, message: string): void {
  process.stdout.write(`${color ? `\x1b[${code}m[vps]\x1b[0m` : '[vps]'} ${message}\n`);
}
