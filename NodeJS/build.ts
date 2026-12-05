import { build, type Metafile, type Plugin } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const TARGET = path.join(HERE, 'UbuntuProot.js');
// first in the file and compiled for Node 12, so even old Node.js versions can show it
const VERSION_CHECK =
  "if (+process.versions.node.split('.')[0] < 18) { console.error('UbuntuProot needs Node.js 18 or newer (this is ' + process.version + ').'); process.exit(1); }";

// a server never uses ssh2's client half: leave it out of the file users download
const ssh2ServerOnly: Plugin = {
  name: 'ssh2-server-only',
  setup(context) {
    context.onResolve({ filter: /^ssh2$/ }, () => ({ path: 'ssh2', namespace: 'ssh2-server-only' }));
    context.onLoad({ filter: /.*/, namespace: 'ssh2-server-only' }, () => ({
      resolveDir: path.join(HERE, 'node_modules', 'ssh2', 'lib'),
      loader: 'js',
      contents: [
        "const { flagsToString, OPEN_MODE, STATUS_CODE, stringToFlags } = require('./protocol/SFTP.js');",
        "const utils = { parseKey: require('./protocol/keyParser.js').parseKey, ...require('./keygen.js') };",
        "module.exports = { Server: require('./server.js'), utils: { ...utils, sftp: { flagsToString, OPEN_MODE, STATUS_CODE, stringToFlags } } };",
      ].join('\n'),
    }));
  },
};

export async function bundle(): Promise<string> {
  const result = await build({
    entryPoints: [path.join(HERE, 'src', 'main.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node12',
    external: ['cpu-features', '*.node'], // optional native speed-ups of ssh2
    plugins: [ssh2ServerOnly],
    minify: true,
    keepNames: true, // readable stack traces in bug reports
    banner: { js: `#!/usr/bin/env node\n${VERSION_CHECK}` },
    legalComments: 'none',
    charset: 'utf8',
    metafile: true,
    write: false,
    logLevel: 'error',
  });
  return result.outputFiles[0].text + licenses(result.metafile);
}

function licenses(metafile: Metafile): string {
  const names = new Set<string>();
  for (const input of Object.keys(metafile.inputs)) {
    const match = /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input);
    if (match) names.add(match[1]);
  }
  const notices = [...names].sort().map((name) => {
    const folder = path.join(HERE, 'node_modules', name);
    const { version } = JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8')) as { version: string };
    const file = fs.readdirSync(folder).find((entry) => /^licen[cs]e/i.test(entry));
    return `${name} ${version}\n\n${file ? fs.readFileSync(path.join(folder, file), 'utf8').trim() : ''}`;
  });
  return `\n/*! Bundled packages and their licenses\n\n${notices.join('\n\n---\n\n').replaceAll('*/', '* /')}\n*/\n`;
}

async function main(): Promise<number> {
  const output = await bundle();
  if (fs.existsSync(TARGET) && fs.readFileSync(TARGET, 'utf8') === output) {
    console.log(`${path.basename(TARGET)} is up to date.`);
    return 0;
  }
  if (process.argv.includes('--check')) {
    console.log(`${path.basename(TARGET)} is out of date. Run: npm run build`);
    return 1;
  }
  fs.writeFileSync(TARGET, output);
  fs.chmodSync(TARGET, 0o755);
  console.log(`Built ${path.basename(TARGET)} (${Math.round(Buffer.byteLength(output) / 1024)} KB).`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
