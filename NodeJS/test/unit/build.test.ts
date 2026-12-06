import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { bundle, TARGET } from '../../build.ts';

it('matches the committed UbuntuProot.js', async () => {
  assert.ok((await bundle()) === fs.readFileSync(TARGET, 'utf8'), 'run: npm run build');
});

it('keeps its data next to UbuntuProot.js', () => {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-')));
  try {
    fs.copyFileSync(TARGET, path.join(folder, 'UbuntuProot.js'));
    let output = '';
    try {
      execFileSync(process.execPath, [path.join(folder, 'UbuntuProot.js')], { cwd: os.tmpdir(), encoding: 'utf8', stdio: 'pipe' });
    } catch (error) {
      output = (error as { stdout: string }).stdout;
    }
    assert.ok(output.includes('Created .env') && fs.existsSync(path.join(folder, '.env')), output);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
