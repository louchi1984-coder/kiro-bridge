import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

test('desktop build rejects an unsigned CLI before creating an app', { skip: process.platform !== 'darwin' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-build-signature-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cli = join(dir, 'kiro-cli'), app = join(dir, 'candidate.app');
  await writeFile(cli, '#!/bin/sh\necho kiro-cli 1.2.3\n', { mode: 0o755 });
  const result = spawnSync(process.execPath, [resolve('src/desktop/build.mjs'), app], {
    encoding: 'utf8', env: { ...process.env, KB_KIRO_BUNDLE_SOURCE: cli }
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /签名校验失败/);
  await assert.rejects(access(app), { code: 'ENOENT' });
});
