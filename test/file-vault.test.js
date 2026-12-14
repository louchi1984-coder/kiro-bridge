import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, chmod, symlink, readFile, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFileVault } from '../src/desktop/file-vault.js';
import { createCredentials } from '../src/desktop/credentials.js';
import { migrateAccountStorage } from '../src/desktop/migrate-account-storage.mjs';

const id = 'a'.repeat(24), second = 'b'.repeat(24);
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'kb-file-vault-')); t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, 'work/data'); await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, 'config.json'), JSON.stringify({ apiKey: 'test-private', defaultEffort: 'high' }));
  await writeFile(join(dataDir, 'accounts.json'), JSON.stringify({ accounts: [{ id }, { id: second }] }));
  const dir = join(dataDir, 'account-credentials');
  return { root, dataDir, dir, files: createFileVault(dir) };
}
test('file vault is private, validates ids and never falls back to Keychain', async t => {
  const h = await fixture(t), snapshot = { version: 2, auth: [{ key: 'dummy', value: 'secret' }], state: [] };
  const c = createCredentials({ root: h.root, home: h.root, storage: async () => 'file', keychain: async () => { assert.fail('must not call Keychain'); } });
  await c.put(id, snapshot); assert.deepEqual(await c.get(id), snapshot);
  assert.equal((await stat(h.dir)).mode & 0o777, 0o700);
  assert.equal((await stat(join(h.dir, `${id}.json`))).mode & 0o777, 0o600);
  await assert.rejects(c.get('../escape'), /标识/);
  await c.remove(id); await assert.rejects(c.get(id), /无法读取/);
  await c.remove(id);
});
test('file vault rejects symlinks and overly broad file permissions', async t => {
  const h = await fixture(t); await h.files.put(id, { secret: 'dummy' });
  const file = join(h.dir, `${id}.json`);
  await chmod(file, 0o644); await assert.rejects(h.files.get(id), /权限/);
  await chmod(file, 0o600);
  await symlink(file, join(h.dir, `${second}.json`)); await assert.rejects(h.files.get(second), /权限/);
  await chmod(h.dir, 0o755); await assert.rejects(h.files.put(id, {}), /目录权限/);
});
test('migration copies and verifies all accounts before activation, keeping originals and other settings', async t => {
  const h = await fixture(t); let released = false;
  const credentials = { acquireLock: async () => async () => { released = true; }, get: async id => ({ version: 2, id, secret: 'test-only' }) };
  const result = await migrateAccountStorage({ ...h, credentials });
  assert.equal(result.migrated, 2); assert.equal(released, true);
  assert.deepEqual(await h.files.get(second), { version: 2, id: second, secret: 'test-only' });
  assert.deepEqual(JSON.parse(await readFile(join(h.dataDir, 'config.json'))), { apiKey: 'test-private', defaultEffort: 'high', accountStorage: 'file' });
});
test('denied migration leaves Keychain mode active and never changes current auth', async t => {
  const h = await fixture(t); let released = false;
  const credentials = { acquireLock: async () => async () => { released = true; }, get: async account => { if (account === second) throw new Error('denied'); return { test: true }; } };
  await assert.rejects(migrateAccountStorage({ ...h, credentials }), /denied/);
  assert.equal(released, true);
  assert.equal(JSON.parse(await readFile(join(h.dataDir, 'config.json'))).accountStorage, undefined);
});
