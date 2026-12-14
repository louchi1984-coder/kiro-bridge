import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { windowsPaths, windowsDataDirectory, initializeWindowsData, windowsEnvironment } from '../src/windows/environment.js';
import { migrateWindowsData } from '../src/windows/migrate-data.mjs';
import { atomicWrite, readObject } from '../src/desktop/profiles.js';

const id = 'a'.repeat(24);
async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), 'kb-win-data-')); t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, '旧 应用'), home = join(base, '用户'), source = join(root, 'work/data');
  const privateFiles = { directory: path => mkdir(path, { recursive: true, mode: 0o700 }), check: async () => {} };
  const options = { root, home, env: {}, privateFiles, processRunning: async () => false, acquireLock: async () => async () => {} };
  return { base, root, home, source, privateFiles, options, target: windowsDataDirectory(home, {}) };
}
async function savedData(h) {
  const accountHome = join(h.source, 'accounts', id, 'home');
  await atomicWrite(join(h.source, 'config.json'), JSON.stringify({ apiKey: 'dummy-key', perAccountAuth: true, activeAccount: id, maxProcesses: null }));
  await atomicWrite(join(h.source, 'accounts.json'), JSON.stringify({ accounts: [{ id, email: 'dummy@example.test', provider: 'Google', home: accountHome, loginState: 'ready' }] }));
  const database = join(accountHome, 'AppData/Local/kiro-cli/data.sqlite3'); await mkdir(join(database, '..'), { recursive: true }); await writeFile(database, Buffer.from([0, 1, 2, 3, 255]));
  const native = join(accountHome, '.kiro/sessions/cli/session.json');
  await atomicWrite(native, JSON.stringify({ cwd: join(h.source, 'workspace'), title: 'keep title', nested: { text: h.source } }));
  const checkpoint = join(h.source, 'sessions', 'checkpoint.json'); await atomicWrite(checkpoint, '{"version":1,"sessionId":"keep-native-id","historyHashes":["dummy"]}');
  const old = new Date('2026-10-01T00:00:00Z'); await utimes(checkpoint, old, old);
  await atomicWrite(join(h.source, 'account-credentials', `${id}.json`), JSON.stringify({ version: 2, auth: [{ value: 'dummy' }], state: [] }));
  await atomicWrite(join(h.source, 'usage-cache.json'), JSON.stringify({ [id]: { summary: 'dummy balance' } }));
  return { accountHome, database, native, checkpoint };
}

test('Windows application copies share a stable user data directory and explicit override stays isolated', async t => {
  const h = await fixture(t), other = join(h.base, '新 应用');
  assert.equal(windowsPaths(h.root, h.home, {}).data, h.target);
  assert.equal(windowsPaths(other, h.home, {}).data, h.target);
  const isolated = join(h.base, '独立测试');
  assert.equal(windowsPaths(h.root, h.home, { KB_DATA_DIR: isolated }).data, isolated);
  const result = await initializeWindowsData(h.root, { home: h.home, env: { KB_DATA_DIR: isolated }, privateFiles: h.privateFiles });
  assert.equal(result, isolated); assert.equal((await readObject(join(isolated, 'config.json'))).perAccountAuth, true);
  await assert.rejects(stat(h.target), { code: 'ENOENT' });
});

test('Windows legacy fallback ends once canonical config exists, including when all accounts were removed', async t => {
  const h = await fixture(t); await savedData(h);
  assert.equal(windowsPaths(h.root, h.home, {}).data, h.source);
  await atomicWrite(join(h.target, 'config.json'), '{"apiKey":"canonical"}');
  await atomicWrite(join(h.target, 'accounts.json'), '{"accounts":[]}');
  assert.equal(windowsPaths(h.root, h.home, {}).data, h.target);
  assert.equal(windowsPaths(h.root, h.home, { KB_DATA_DIR: h.source }).data, h.source);
});

test('Windows environment and initialization honor the same isolated override', async t => {
  const h = await fixture(t), isolated = join(h.base, 'explicit');
  await atomicWrite(join(h.root, 'runtime/kiro/version.json'), '{"version":"2.34.2","executable":"kiro-cli-chat.exe"}');
  await writeFile(join(h.root, 'runtime/kiro/kiro-cli-chat.exe'), 'dummy executable');
  await initializeWindowsData(h.root, { home: h.home, env: { KB_DATA_DIR: isolated }, privateFiles: h.privateFiles });
  const env = await windowsEnvironment(h.root, { home: h.home, env: { KB_DATA_DIR: isolated, HTTPS_PROXY: 'http://127.0.0.1:7890' }, run: () => assert.fail('no external process needed') });
  assert.equal(env.KB_DATA_DIR, isolated); assert.equal(env.HOME, join(isolated, 'signed-out-home'));
  await assert.rejects(stat(h.target), { code: 'ENOENT' });
});

test('Windows data migration copies dummy credentials, native database and checkpoints without touching the source', async t => {
  const h = await fixture(t), saved = await savedData(h), beforeAccounts = await readFile(join(h.source, 'accounts.json'));
  await atomicWrite(join(h.source, 'service.json'), '{"pid":99999,"token":"dummy"}');
  await atomicWrite(join(h.source, 'runtime/transient.json'), '{"generated":true}');
  let released = false;
  const result = await migrateWindowsData({ ...h.options, acquireLock: async path => { assert.equal(path, join(h.source, 'accounts.lock')); return async () => { released = true; }; } });
  assert.equal(released, true); assert.equal(result.target, h.target); assert.equal(result.rollbackDataDir, h.source);
  assert.deepEqual(await readFile(join(h.source, 'accounts.json')), beforeAccounts);
  assert.deepEqual(await readFile(join(result.backup, 'accounts.json')), beforeAccounts);
  const account = (await readObject(join(h.target, 'accounts.json'))).accounts[0];
  assert.equal(account.home, join(h.target, 'accounts', id, 'home'));
  const database = join(account.home, 'AppData/Local/kiro-cli/data.sqlite3');
  assert.deepEqual(await readFile(database), await readFile(saved.database));
  assert.deepEqual(await readFile(join(h.target, 'sessions/checkpoint.json')), await readFile(saved.checkpoint));
  assert.equal((await stat(join(h.target, 'sessions/checkpoint.json'))).mtimeMs, (await stat(saved.checkpoint)).mtimeMs);
  const native = await readObject(join(account.home, '.kiro/sessions/cli/session.json'));
  assert.equal(native.cwd, join(h.target, 'workspace')); assert.equal(native.nested.text, h.source, 'history content is not replaced');
  assert.equal((await readObject(join(h.target, 'config.json'))).apiKey, 'dummy-key');
  for (const name of ['service.json', 'accounts.lock', 'runtime']) await assert.rejects(stat(join(h.target, name)), { code: 'ENOENT' });
  assert.equal(windowsPaths(join(h.base, 'another copy'), h.home, {}).data, h.target);
});

test('Windows data migration refuses live services, unfinished account operations and existing targets', async t => {
  const h = await fixture(t); await savedData(h);
  await atomicWrite(join(h.source, 'service.json'), '{"pid":123}');
  await assert.rejects(migrateWindowsData({ ...h.options, processRunning: async pid => pid === 123 }), /仍在运行/);
  await atomicWrite(join(h.source, 'service.json'), '{"pid":123,"supervisorPid":456}');
  await assert.rejects(migrateWindowsData({ ...h.options, processRunning: async pid => pid === 456 }), /守护进程仍在运行/);
  await atomicWrite(join(h.source, 'accounts.json'), '{"accounts":[],"pending":{"kind":"login"}}');
  await assert.rejects(migrateWindowsData(h.options), /账号操作/);
  await atomicWrite(join(h.source, 'accounts.json'), '{"accounts":[]}');
  await mkdir(h.target, { recursive: true });
  await assert.rejects(migrateWindowsData(h.options), /已存在/);
  assert.equal((await readObject(join(h.source, 'config.json'))).apiKey, 'dummy-key');
});
