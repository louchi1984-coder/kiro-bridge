import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve, join } from 'node:path';
const root = resolve(import.meta.dirname, '../..');
const manifest = JSON.parse(readFileSync(join(import.meta.dirname, 'upstream/manifest.json')));
for (const [file, info] of Object.entries(manifest.files)) {
  const digest = createHash('sha256').update(readFileSync(join(import.meta.dirname, 'upstream', file))).digest('hex');
  if (digest !== info.sha256) throw new Error(`Upstream source changed: ${file}`);
}
const testing = process.argv.includes('--test');
execFileSync('cargo', [testing ? 'test' : 'build', '--offline', '--locked', ...(testing ? [] : ['--release']), '--manifest-path', join(import.meta.dirname, 'Cargo.toml')], {
  cwd: root, stdio: 'inherit', env: { ...process.env, CARGO_TARGET_DIR: join(root, 'work/cc-compat-build') }
});
