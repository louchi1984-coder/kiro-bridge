import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAccounts, accountIdentity } from '../src/desktop/accounts.js';
import { kiroDataDirectory } from '../src/kiro/auth-home.js';
import { createCredentials } from '../src/desktop/credentials.js';
import { SessionStore } from '../src/conv/session-store.js';
import { loadConfig } from '../src/config.js';
import { execFileSync } from 'node:child_process';
import { parseAccountJson } from '../src/desktop/import-account.js';

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'kb-accounts-')); t.after(() => rm(dataDir, { recursive: true, force: true }));
  await writeFile(join(dataDir, 'config.json'), JSON.stringify({ apiKey: 'test-local-key', maxProcesses: 1 }), { mode: 0o600 });
  const a = accountIdentity({ email: 'a@example.test', accountType: 'BuilderId' });
  const b = accountIdentity({ email: 'b@example.test', accountType: 'BuilderId' });
  const h = { dataDir, a, b, live: { identity: a, token: 'a-refresh-1' }, running: true, locked: false, vault: new Map(), restores: [], events: [], failTarget: false, failLogin: false };
  const copy = value => structuredClone(value);
  const credentials = {
    async capture() { h.events.push('capture'); if (h.denyCapture) throw new Error('读取凭据失败'); return copy(h.live); },
    async restore(value) { h.restores.push(copy(value)); h.live = copy(value); if (h.failTarget && value.identity?.id === b.id) throw new Error('partial restore failed'); },
    async clear() { h.live = { identity: null, token: null }; },
    async put(id, value) { h.vault.set(id, copy(value)); },
    async get(id) { if (!h.vault.has(id)) throw new Error('missing credentials'); return copy(h.vault.get(id)); },
    async remove(id) { h.vault.delete(id); },
    async acquireLock() { if (h.locked) throw new Error('另一个操作'); h.locked = true; return async () => { h.locked = false; }; },
    async isLocked() { return h.locked; }
  };
  h.identityCalls = 0;
  h.usageSnapshots = [];
  h.homes = new Map();
  const accountHomes = {
    home: id => join(dataDir, 'accounts', id, 'home'),
    empty: async id => { h.homes.set(id, null); },
    adopt: async (from, a) => { if (h.homes.has(a.id)) throw new Error('已存在'); h.homes.set(a.id, copy(h.live)); h.homes.delete(from); return { home: accountHomes.home(a.id), loginState: 'ready' }; },
    available: async a => a?.loginState === 'ready' && h.homes.has(a.id),
    create: async (a, s) => { if (h.failVerify) throw new Error('身份验证失败'); h.homes.set(a.id, copy(s)); return { home: accountHomes.home(a.id), loginState: 'ready' }; },
    capture: async id => copy(h.homes.get(id) ?? h.live),
    restore: async (id, snapshot) => { h.homes.set(id, copy(snapshot)); },
    check: async () => { if (h.failVerify) throw new Error('身份验证失败'); },
    remove: async id => { h.homes.delete(id); }
  };
  h.manager = createAccounts({ dataDir, credentials, accountHomes, accountInUse: async id => h.inUse === id, identity: async () => { h.identityCalls++; if (h.identityUnavailable) throw new Error('身份接口不可用'); return h.live.identity; },
    queryUsage: async snapshot => { h.usageSnapshots.push(copy(snapshot)); if (h.failUsage) throw new Error('额度查询失败'); return { summary: '积分：已用 10 · 套餐额度 1000', checkedAt: '2026-10-18T00:00:00Z' }; },
    refreshImport: async imported => { h.refreshCalls = (h.refreshCalls ?? 0) + 1; if (h.failRefresh) throw new Error('刷新失败'); return h.refreshedImport ?? imported; },
    suspend: async () => { if (h.active) throw new Error('任务进行中'); h.events.push('stop'); const before = h.running; h.running = false; return before; },
    resume: async () => { h.events.push('start'); h.running = true; },
    launchLogin: async () => { h.events.push('terminal'); },
    login: async () => { if (h.failLogin) throw new Error('cancelled'); h.live = { identity: b, token: 'b-refresh-1' }; },
    logout: async () => { h.events.push('logout'); h.live = { identity: null, token: null }; }
  });
  return h;
}
test('per-account import validates before registration; switch is local and never suspends or overwrites credentials', async t => {
  const h = await fixture(t);
  await writeFile(join(h.dataDir, 'config.json'), JSON.stringify({ apiKey: 'test', perAccountAuth: true, activeAccount: h.a.id, kiroAccountId: h.a.id }));
  const imported = importedAccount(); h.failVerify = true;
  await assert.rejects(h.manager.import(imported), /身份/);
  assert.equal(h.homes.size, 0); assert.equal(h.vault.size, 0);
  h.failVerify = false; await h.manager.import(imported);
  h.active = true; h.identityUnavailable = true;
  const before = structuredClone(h.live);
  const switched = await h.manager.switch(imported.account.id);
  assert.equal(switched.currentAccount.id, imported.account.id);
  assert.deepEqual(h.live, before); assert.deepEqual(h.events, []); assert.equal(h.restores.length, 0);
  assert.equal(JSON.parse(await readFile(join(h.dataDir, 'config.json'))).activeAccount, imported.account.id);
});

test('per-account quota uses saved credentials without running CLI identity checks', async t => {
  const h = await fixture(t);
  await writeFile(join(h.dataDir, 'config.json'), JSON.stringify({ perAccountAuth: true, activeAccount: h.a.id }));
  const imported = importedAccount(); await h.manager.import(imported);
  h.failVerify = true; h.identityUnavailable = true;
  const before = structuredClone(h.live);
  const rotated = { snapshot: { ...structuredClone(imported.snapshot), rotated: true } }; h.refreshedImport = rotated;
  const result = await h.manager.usage(imported.account.id);
  assert.equal(result.accountId, imported.account.id);
  assert.equal(h.usageSnapshots.at(-1).rotated, true);
  assert.equal(h.homes.get(imported.account.id).rotated, true);
  assert.equal(h.vault.get(imported.account.id).rotated, true);
  assert.deepEqual(h.live, before); assert.equal(h.identityCalls, 0); assert.deepEqual(h.events, []);
});

test('per-account quota refresh failure preserves the previous native login and snapshot', async t => {
  const h = await fixture(t);
  await writeFile(join(h.dataDir, 'config.json'), JSON.stringify({ perAccountAuth: true }));
  const imported = importedAccount(); await h.manager.import(imported);
  const before = structuredClone(h.homes.get(imported.account.id));
  h.failRefresh = true;
  await assert.rejects(h.manager.usage(imported.account.id), /刷新失败/);
  assert.deepEqual(h.homes.get(imported.account.id), before);
  assert.deepEqual(h.vault.get(imported.account.id), before);
  assert.equal(h.usageSnapshots.length, 0);
});
test('saving preserves refreshed login in vault and writes no tokens to metadata', async t => {
  const h = await fixture(t); await h.manager.save();
  assert.equal(h.vault.get(h.a.id).token, 'a-refresh-1');
  assert.equal(h.live.identity.id, h.a.id); assert.equal(h.running, true);
  const metadata = await readFile(join(h.dataDir, 'accounts.json'), 'utf8');
  assert.ok(!metadata.includes('refresh')); assert.equal(JSON.parse(metadata).accounts.length, 1);
  assert.equal(JSON.parse(await readFile(join(h.dataDir, 'config.json'))).kiroAccountId, h.a.id);
});
test('account list is local even before an account was selected', async t => {
  const h = await fixture(t);
  const accounts = Array.from({ length: 50 }, (_, i) => ({ id: String(i).padStart(24, '0'), email: `saved-${i}@example.test`, provider: 'Google' }));
  await writeFile(join(h.dataDir, 'accounts.json'), JSON.stringify({ accounts }));
  h.identityUnavailable = true;
  const result = await h.manager.status();
  assert.deepEqual(result.accounts, accounts); assert.equal(result.currentAccount, null);
  assert.equal(h.identityCalls, 0); assert.equal(h.refreshCalls ?? 0, 0); assert.deepEqual(h.usageSnapshots, []);
});
test('saving and preparing another login reuse one credential capture for the account and recovery', async t => {
  const saved = await fixture(t); await saved.manager.save();
  assert.equal(saved.events.filter(event => event === 'capture').length, 1, 'saving must not ask for the same protected credentials twice');
  const added = await fixture(t); await added.manager.add();
  assert.equal(added.events.filter(event => event === 'capture').length, 1, 'account and recovery must share the authorized snapshot');
  assert.deepEqual(added.vault.get('recovery'), added.vault.get(added.a.id));
  assert.equal(added.vault.get('recovery').token, 'a-refresh-1');
});
test('denied capture stops before changing login and is not retried', async t => {
  const h = await fixture(t); h.denyCapture = true;
  await assert.rejects(h.manager.add(), /读取凭据失败/);
  assert.equal(h.events.filter(event => event === 'capture').length, 1);
  assert.equal(h.live.identity.id, h.a.id); assert.equal(h.running, true);
  assert.equal(h.vault.size, 0); assert.ok(!h.events.includes('terminal'));
  assert.equal((await h.manager.status()).accountOperation, null);
});
test('native credential errors expose only the status code and service, never returned secret data', { skip: process.platform !== 'darwin' }, async t => {
  const h = await fixture(t), dir = join(h.dataDir, 'work/desktop-build');
  await mkdir(dir, { recursive: true });
  const binary = join(dir, 'KiroBridgeCredentials');
  await writeFile(binary, `#!${process.execPath}\nprocess.stdin.resume(); process.stdin.on('end', () => { console.log(JSON.stringify({ok:false,code:-128,data:'private-test-secret',error:'private-test-secret'})); process.exitCode=1; });\n`, { mode: 0o700 });
  const c = createCredentials({ root: h.dataDir, home: h.dataDir });
  await assert.rejects(c.get('private-account'), error => error.message.includes('-128') && error.message.includes('local.kirobridge.accounts') && !error.message.includes('private'));
});
test('adding a second account and switching back preserves both logins without logout', async t => {
  const h = await fixture(t); await h.manager.add();
  assert.equal(h.running, false); assert.equal(h.live.identity, null);
  assert.equal((await h.manager.status()).accountOperation, 'login');
  await h.manager.completeLogin();
  assert.equal(h.running, true); assert.equal(h.live.identity.id, h.b.id);
  h.live.token = 'b-refreshed';
  await h.manager.switch(h.a.id);
  assert.equal(h.live.identity.id, h.a.id); assert.equal(h.vault.get(h.b.id).token, 'b-refreshed');
  assert.equal((await h.manager.status()).accounts.length, 2); assert.ok(!h.events.includes('logout'));
});
test('selecting current account cannot replace a refreshed token with a stale snapshot', async t => {
  const h = await fixture(t); await h.manager.save(); h.live.token = 'fresh-new-token';
  await h.manager.switch(h.a.id); assert.equal(h.live.token, 'fresh-new-token'); assert.equal(h.restores.length, 0);
});
test('switch and account display work locally even when the identity service is unavailable', async t => {
  const h = await fixture(t); await h.manager.add(); await h.manager.completeLogin();
  h.identityCalls = 0; h.identityUnavailable = true; h.live.token = 'b-refreshed';
  const result = await h.manager.switch(h.a.id);
  assert.equal(h.identityCalls, 0);
  assert.equal(result.currentAccount.id, h.a.id);
  assert.deepEqual(new Set(result.accounts.map(item => item.id)), new Set([h.a.id, h.b.id]));
  assert.equal(result.accountOperation, null); assert.equal(result.accountBusy, false);
  assert.equal(h.live.identity.id, h.a.id); assert.equal(h.running, true);
  assert.equal(h.vault.get(h.b.id).token, 'b-refreshed');
  assert.equal((await h.manager.status()).currentAccount.id, h.a.id);
  await h.manager.switch(h.b.id);
  assert.equal(h.live.token, 'b-refreshed');
  assert.equal(h.identityCalls, 0);
});
test('failed source capture stops the switch before writing target credentials', async t => {
  const h = await fixture(t); await h.manager.add(); await h.manager.completeLogin();
  const saved = structuredClone(h.vault.get(h.b.id));
  h.denyCapture = true; h.identityUnavailable = true; h.identityCalls = 0;
  await assert.rejects(h.manager.switch(h.a.id), /读取凭据失败/);
  assert.equal(h.restores.length, 0); assert.equal(h.running, true);
  assert.deepEqual(h.vault.get(h.b.id), saved);
  assert.equal(h.identityCalls, 0);
});
test('failed local write restores the source without an online identity check', async t => {
  const h = await fixture(t); await h.manager.add(); await h.manager.completeLogin(); await h.manager.switch(h.a.id);
  h.failTarget = true; h.identityUnavailable = true; h.identityCalls = 0;
  await assert.rejects(h.manager.switch(h.b.id), /已恢复/);
  assert.equal(h.live.identity.id, h.a.id); assert.equal(h.running, true);
  assert.equal((await h.manager.status()).accountOperation, null);
  assert.equal(h.identityCalls, 0);
});
test('cancelled login restores previous credentials and service', async t => {
  const h = await fixture(t); await h.manager.add(); h.failLogin = true;
  await h.manager.completeLogin(); assert.equal(h.live.identity.id, h.a.id); assert.equal(h.running, true);
  assert.equal((await h.manager.status()).accountOperation, null);
});
test('failed target restore rolls back even if the first credential store was changed', async t => {
  const h = await fixture(t); await h.manager.add(); await h.manager.completeLogin(); await h.manager.switch(h.a.id);
  h.failTarget = true;
  await assert.rejects(h.manager.switch(h.b.id), /已恢复/);
  assert.equal(h.live.identity.id, h.a.id); assert.equal(h.running, true);
});
test('unfinished add survives app restart and can be recovered; start is blocked', async t => {
  const h = await fixture(t); await h.manager.add();
  await assert.rejects(loadConfig({ KB_DATA_DIR: h.dataDir }), /unfinished/);
  await assert.rejects(h.manager.add(), /恢复/);
  await h.manager.recover(); assert.equal(h.live.identity.id, h.a.id); assert.equal(h.running, true);
});
test('active tasks and concurrent account operations cannot alter credentials', async t => {
  const h = await fixture(t); h.active = true;
  await assert.rejects(h.manager.add(), /任务/); assert.equal(h.live.identity.id, h.a.id); assert.equal(h.vault.size, 0);
  h.active = false; h.locked = true;
  await assert.rejects(h.manager.save(), /另一个/); assert.equal(h.vault.size, 0);
});
test('logout removes only the current saved login and leaves bridge stopped', async t => {
  const h = await fixture(t); await h.manager.add(); await h.manager.completeLogin(); await h.manager.logout();
  assert.equal(h.live.identity, null); assert.equal(h.running, false);
  assert.equal(h.vault.has(h.b.id), false); assert.equal(h.vault.has(h.a.id), true);
  assert.deepEqual((await h.manager.status()).accounts.map(x => x.id), [h.a.id]);
});
test('missing target does not stop service; removing current requires logout', async t => {
  const h = await fixture(t); await h.manager.save();
  await assert.rejects(h.manager.switch('../../other'), /请选择/); assert.equal(h.running, true);
  await assert.rejects(h.manager.remove(h.a.id), /退出/);
});
test('account-scoped checkpoints cannot load another account session', async t => {
  const h = await fixture(t); const a = new SessionStore(h.dataDir, h.a.id), b = new SessionStore(h.dataDir, h.b.id);
  await mkdir(a.dir, { recursive: true }); await writeFile(a.path('same-desktop-session'), '{}');
  assert.notEqual(a.path('same-desktop-session'), b.path('same-desktop-session'));
  assert.equal(await b.read('same-desktop-session', {}, 'claude-sonnet-5.5'), undefined);
});
test('native advisory lock excludes a second process and releases without auth access', { skip: process.platform !== 'darwin' }, async t => {
  const h = await fixture(t);
  const root = new URL('..', import.meta.url).pathname;
  const c = createCredentials({ root, home: join(h.dataDir, 'fake-home') }), path = join(h.dataDir, 'native.lock');
  const release = await c.acquireLock(path);
  assert.equal(await c.isLocked(path), true);
  await assert.rejects(c.acquireLock(path), /另一个/);
  await release(); assert.equal(await c.isLocked(path), false);
});

test('credential SQLite roundtrip preserves binary state, unrelated settings and conversations', { skip: process.platform !== 'darwin' }, async t => {
  const h = await fixture(t), home = join(h.dataDir, 'isolated-home');
  const db = join(home, 'Library/Application Support/kiro-cli/data.sqlite3');
  await mkdir(join(db, '..'), { recursive: true });
  execFileSync('/usr/bin/sqlite3', [db], { input: `
    CREATE TABLE auth_kv(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE state(key TEXT PRIMARY KEY,value BLOB);
    CREATE TABLE conversations(id TEXT);
    INSERT INTO auth_kv VALUES('kirocli:odic:token','dummy-only'),('unrelated','keep');
    INSERT INTO state VALUES('telemetryClientId',X'00FF0102'),('unrelated',X'ABCD');
    INSERT INTO conversations VALUES('keep-history');
  ` });
  const memory = new Map(), calls = [];
  const keychain = async (operation, service, account, data) => {
    calls.push(operation);
    const rows = memory.get(service) ?? [];
    if (operation === 'read') return structuredClone(rows);
    if (operation === 'delete') memory.set(service, rows.filter(x => x.account !== account));
    if (operation === 'write') memory.set(service, [...rows.filter(x => x.account !== account), { account, data }]);
  };
  memory.set('kirocli:odic:token', [{ account: '', data: Buffer.from('dummy-keychain-value').toString('base64') }]);
  const c = createCredentials({ root: h.dataDir, home, keychain });
  const snapshot = await c.capture();
  assert.equal(snapshot.version, 2);
  await c.clear();
  const query = sql => JSON.parse(execFileSync('/usr/bin/sqlite3', ['-json', db, sql], { encoding: 'utf8' }) || '[]');
  assert.equal(query("SELECT * FROM auth_kv WHERE key LIKE 'kirocli:%'").length, 0);
  assert.equal(query('SELECT * FROM conversations')[0].id, 'keep-history');
  await c.restore(snapshot);
  assert.equal(query("SELECT hex(value) AS hex FROM state WHERE key='telemetryClientId'")[0].hex, '00FF0102');
  assert.equal(query("SELECT value FROM auth_kv WHERE key='unrelated'")[0].value, 'keep');
  assert.equal(query("SELECT hex(value) AS hex FROM state WHERE key='unrelated'")[0].hex, 'ABCD');
  assert.deepEqual(await c.capture(), snapshot);
  await c.restore({ ...snapshot, version: 1, keychain: { 'kirocli:odic:token': [{ account: '', data: 'legacy' }] } });
  assert.deepEqual(await c.capture(), snapshot);
  assert.deepEqual(calls, [], 'capture, clear and both snapshot versions must never access Kiro Keychain items');
  const before = calls.length;
  await assert.rejects(c.restore({ ...snapshot, auth: [{ key: 'kirocli:token', type: 'text', value: "'; DELETE FROM conversations;" }] }), /无效/);
  assert.equal(calls.length, before, 'reject invalid snapshot before mutating either store');
});

function importedAccount(email = 'import@example.test') {
  return parseAccountJson(JSON.stringify({ authMethod: 'IdC', provider: 'BuilderId', email, region: 'us-east-1',
    accessToken: 'test-access', refreshToken: 'test-refresh', clientId: 'test-client', clientSecret: 'test-secret', expiresAt: '2099-01-01T00:00:00Z' }));
}
async function isolatedStore(root, home) {
  const dir = kiroDataDirectory(home), dbPath = join(dir, 'data.sqlite3');
  await mkdir(dir, { recursive: true });
  const schema = 'CREATE TABLE auth_kv(key TEXT PRIMARY KEY,value TEXT); CREATE TABLE state(key TEXT PRIMARY KEY,value TEXT);';
  if (process.platform === 'win32') {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath); db.exec(schema); db.close();
  } else execFileSync('/usr/bin/sqlite3', [dbPath, schema]);
  return createCredentials({ root, home: root, authHome: async () => home, dbPath, storage: async () => 'file' });
}

test('external CLI credential writes cannot change the isolated account, and switching leaves external login intact', async t => {
  const h = await fixture(t);
  const external = await isolatedStore(h.dataDir, join(h.dataDir, 'external'));
  const bridge = await isolatedStore(h.dataDir, join(h.dataDir, 'private'));
  const a = importedAccount('a@example.test').snapshot, b = importedAccount('b@example.test').snapshot;
  a.auth[0].value = Buffer.from('external-credential').toString('hex');
  b.auth[0].value = Buffer.from('bridge-credential').toString('hex');
  for (const snapshot of [a, b]) for (const row of snapshot.auth) row.value = row.value.toUpperCase();
  await bridge.restore(b);
  await external.restore(a);
  assert.deepEqual(await bridge.capture(), b, 'simulate launcher restoring the old account to the shared DB');
  await bridge.clear();
  assert.deepEqual(await external.capture(), a, 'Bridge logout must not log the external CLI out');
  await bridge.restore(b);
  assert.deepEqual(await external.capture(), a, 'Bridge switching must not replace external credentials');
});
test('restoring an imported Google token also installs the CLI auth profile without reimport', async t => {
  const h = await fixture(t);
  const c = await isolatedStore(h.dataDir, h.dataDir);
  const imported = parseAccountJson(JSON.stringify({ authMethod: 'social', provider: 'Google', email: 'google@example.test',
    region: 'us-east-1', accessToken: 'fake-access', refreshToken: 'fake-refresh', expiresAt: '2099-01-01T00:00:00Z', profileArn: 'test-profile' }));
  const original = structuredClone(imported.snapshot);
  await c.restore(imported.snapshot);
  const captured = await c.capture();
  const profile = captured.state.find(row => row.key === 'api.codewhisperer.profile');
  assert.ok(profile, 'CLI needs its state profile as well as the token profile_arn');
  assert.deepEqual(JSON.parse(Buffer.from(profile.value, 'hex').toString()), { arn: 'test-profile', profile_name: '' });
  assert.deepEqual(imported.snapshot, original, 'do not rewrite saved input');
  const named = { ...captured, state: [{ ...profile, value: Buffer.from(JSON.stringify({ arn: 'test-profile', profile_name: 'existing-name' })).toString('hex') }] };
  await c.restore(named);
  const preserved = (await c.capture()).state.find(row => row.key === 'api.codewhisperer.profile');
  assert.deepEqual(JSON.parse(Buffer.from(preserved.value, 'hex').toString()), { arn: 'test-profile', profile_name: 'existing-name' }, 'preserve the existing profile name on later switches');
});
test('import saves only into vault without stopping bridge or replacing current login', async t => {
  const h = await fixture(t), imported = importedAccount();
  await h.manager.import(imported);
  assert.equal(h.running, true); assert.equal(h.live.identity.id, h.a.id);
  assert.deepEqual(h.events, []); assert.equal(h.restores.length, 0);
  assert.deepEqual(h.vault.get(imported.account.id), imported.snapshot);
  const state = await h.manager.status();
  assert.equal(state.accounts[0].warning, imported.warning);
  const metadata = await readFile(join(h.dataDir, 'accounts.json'), 'utf8');
  for (const secret of ['test-access', 'test-refresh', 'test-client', 'test-secret']) assert.ok(!metadata.includes(secret));
  await assert.rejects(h.manager.import(imported), /已存在/);
  await assert.rejects(h.manager.import(importedAccount('a@example.test')), /已存在/);
  assert.equal(h.vault.size, 1);
  assert.equal(h.refreshCalls, 1, 'reject duplicate account before refreshing/rotating its token');
});
test('new imports appear first and report the saved account without switching login', async t => {
  const h = await fixture(t);
  const first = importedAccount('first@example.test'), second = importedAccount('second@example.test');
  await h.manager.import(first);
  const result = await h.manager.import(second);
  assert.match(result.message, /已导入 second@example\.test/);
  const state = await h.manager.status();
  assert.deepEqual(state.accounts.map(account => account.id), [second.account.id, first.account.id]);
  assert.equal(h.live.identity.id, h.a.id);
  assert.equal(h.restores.length, 0);
});
test('usage reads imported account without switching; current usage reads refreshed CLI credentials', async t => {
  const h = await fixture(t), imported = importedAccount();
  await h.manager.import(imported);
  const callsBefore = h.identityCalls;
  const result = await h.manager.usage(imported.account.id);
  assert.equal(result.accountId, imported.account.id);
  assert.deepEqual(h.usageSnapshots[0], imported.snapshot);
  assert.equal(h.live.identity.id, h.a.id);
  assert.equal(h.identityCalls, callsBefore);
  assert.equal(h.restores.length, 0);
  await h.manager.save();
  await h.manager.switch(h.a.id);
  h.live.token = 'fresh-cli-token';
  await h.manager.usage(h.a.id);
  assert.equal(h.usageSnapshots[1].token, 'fresh-cli-token');
  h.failUsage = true;
  await assert.rejects(h.manager.usage(imported.account.id), /额度查询失败/);
  assert.equal(h.live.identity.id, h.a.id);
  assert.ok(h.vault.has(imported.account.id));
  assert.equal(h.running, true);
});
test('refresh rejection saves nothing and leaves current login and bridge unchanged', async t => {
  const h = await fixture(t); h.failRefresh = true;
  await assert.rejects(h.manager.import(importedAccount()), /刷新失败/);
  assert.equal(h.vault.size, 0); assert.equal(h.live.identity.id, h.a.id); assert.equal(h.running, true);
  assert.deepEqual(h.events, []); assert.deepEqual((await h.manager.status()).accounts, []);
});
test('import persists the refreshed snapshot and actual expiry returned by refresh', async t => {
  const h = await fixture(t), original = importedAccount();
  h.refreshedImport = { ...original, expiresAt: '2099-02-01T00:00:00Z', snapshot: { identity: original.account, token: 'rotated-secret' } };
  await h.manager.import(original);
  assert.deepEqual(h.vault.get(original.account.id), h.refreshedImport.snapshot);
  assert.equal((await h.manager.status()).accounts[0].expiresAt, h.refreshedImport.expiresAt);
});
test('failed switch restores an untracked login without assigning it to an account', async t => {
  const h = await fixture(t), imported = importedAccount();
  await h.manager.import({ ...imported, snapshot: { identity: h.b, token: 'target' } });
  h.failTarget = true; h.identityUnavailable = true; h.identityCalls = 0;
  await assert.rejects(h.manager.switch(imported.account.id), /已恢复/);
  assert.equal(h.running, true); assert.equal(h.live.identity.id, h.a.id);
  assert.equal(h.vault.size, 1); assert.equal(h.identityCalls, 0);
  assert.equal(JSON.parse(await readFile(join(h.dataDir, 'config.json'))).kiroAccountId, undefined);
});
test('imported account switches locally and keeps renewal warning', async t => {
  const h = await fixture(t), imported = importedAccount('b@example.test');
  await h.manager.import({ ...imported, snapshot: { identity: h.b, token: 'imported-refresh' } });
  await h.manager.switch(imported.account.id);
  assert.equal(h.live.identity.id, h.b.id); assert.equal(h.running, true);
  assert.equal((await h.manager.status()).accounts.find(a => a.id === imported.account.id).warning, imported.warning);
});
test('Google import switches locally and can switch back', async t => {
  const h = await fixture(t);
  await h.manager.save();
  const imported = parseAccountJson(JSON.stringify({ authMethod: 'social', provider: 'Google', email: 'google@example.test',
    region: 'us-east-1', accessToken: 'fake-access', refreshToken: 'fake-refresh', expiresAt: '2099-01-01T00:00:00Z', profileArn: 'test-profile' }));
  const actual = accountIdentity({ accountType: 'Social', provider: 'Google', email: imported.account.email });
  await h.manager.import({ ...imported, snapshot: { identity: actual, token: 'google-refresh' } });
  await h.manager.switch(imported.account.id);
  const state = await h.manager.status();
  assert.equal(state.currentAccount.provider, 'Google');
  assert.equal(state.currentAccount.id, imported.account.id);
  assert.equal(state.accounts.length, 2); assert.equal(h.running, true);
  assert.equal(h.vault.get(imported.account.id).token, 'google-refresh');
  await h.manager.switch(h.a.id);
  assert.equal(h.live.identity.id, h.a.id); assert.equal(h.running, true);
});
test('GitHub import switches using the native CLI identity spelling and can switch back', async t => {
  const h = await fixture(t);
  await h.manager.save();
  const imported = parseAccountJson(JSON.stringify({ authMethod: 'social', provider: 'Github', email: 'github@example.test',
    accessToken: 'fake-access', refreshToken: 'fake-refresh', expiresAt: '2099-01-01T00:00:00Z', profileArn: 'test-profile' }));
  const actual = accountIdentity({ accountType: 'Social', provider: 'GitHub', email: imported.account.email });
  assert.equal(imported.account.id, actual.id);
  await h.manager.import({ ...imported, snapshot: { identity: actual, token: 'github-refresh' } });
  await h.manager.switch(imported.account.id);
  assert.equal((await h.manager.status()).currentAccount.provider, 'GitHub');
  assert.equal(h.live.identity.id, actual.id);
  await h.manager.switch(h.a.id); assert.equal(h.live.identity.id, h.a.id);
});
test('social identity normalization never substitutes an unverified email or a different provider', () => {
  assert.equal(accountIdentity({ accountType: 'Social', provider: 'Google', email: null }), null);
  assert.equal(accountIdentity({ accountType: 'Social', email: 'google@example.test' }), null);
  const google = accountIdentity({ accountType: 'Social', provider: 'Google', email: 'google@example.test' });
  assert.notEqual(google.id, accountIdentity({ accountType: 'Social', provider: 'Github', email: 'google@example.test' }).id);
  assert.notEqual(google.id, accountIdentity({ accountType: 'Social', provider: 'Google', email: 'another@example.test' }).id);
});
test('switch keeps the imported local account ID stable regardless of CLI identity formatting', async t => {
  const h = await fixture(t), imported = importedAccount('b@example.test');
  await h.manager.save();
  const actual = accountIdentity({ email: 'b@example.test', accountType: 'BuilderId', region: 'us-west-2' });
  await h.manager.import({ ...imported, snapshot: { identity: actual, token: 'imported-refresh' } });
  h.identityUnavailable = true; h.identityCalls = 0;
  await h.manager.switch(imported.account.id);
  const state = await h.manager.status();
  assert.equal(state.accounts.length, 2); assert.equal(state.currentAccount.id, imported.account.id);
  assert.equal(state.accounts.find(a => a.id === imported.account.id).warning, imported.warning);
  assert.equal(h.vault.has(imported.account.id), true); assert.equal(h.vault.has(actual.id), false);
  await h.manager.switch(h.a.id); assert.equal(h.live.identity.id, h.a.id);
  assert.equal(h.identityCalls, 0);
});

test('saving and logging out a locally selected import retain its ID and remove the correct account', async t => {
  const h = await fixture(t), imported = importedAccount('b@example.test');
  const actual = accountIdentity({ email: 'b@example.test', accountType: 'BuilderId', region: 'us-west-2' });
  await h.manager.save();
  await h.manager.import({ ...imported, snapshot: { identity: actual, token: 'imported-refresh' } });
  await h.manager.switch(imported.account.id);
  await h.manager.save();
  assert.equal((await h.manager.status()).currentAccount.id, imported.account.id);
  assert.equal((await h.manager.status()).accounts.length, 2);
  await h.manager.logout();
  assert.equal(h.vault.has(imported.account.id), false);
  assert.deepEqual((await h.manager.status()).accounts.map(item => item.id), [h.a.id]);
});

test('failed logout stays stopped and recovery never restores potentially revoked tokens', async t => {
  const h = await fixture(t); await h.manager.save();
  const path = join(h.dataDir, 'accounts.json');
  // Simulate a crash after official logout, before finishing metadata cleanup.
  const state = JSON.parse(await readFile(path));
  state.pending = { kind: 'logout', previous: h.a.id, restart: true };
  await writeFile(path, JSON.stringify(state)); h.live = { identity: null, token: null }; h.running = false;
  await h.manager.recover();
  assert.equal(h.restores.length, 0); assert.equal(h.running, false);
  assert.equal(h.vault.has(h.a.id), false); assert.equal((await h.manager.status()).accountOperation, null);
});

test('usage refreshes an expired saved account and stores the rotated tokens; refresh failure keeps the old login', async t => {
  const h = await fixture(t), imported = importedAccount();
  await h.manager.import(imported);
  const rotated = { ...imported, snapshot: { ...structuredClone(imported.snapshot), rotated: true } };
  h.refreshedImport = rotated;
  await h.manager.usage(imported.account.id);
  assert.equal(h.usageSnapshots.at(-1).rotated, true);
  assert.equal(h.vault.get(imported.account.id).rotated, true);
  h.refreshedImport = undefined; h.failRefresh = true;
  const before = structuredClone(h.vault.get(imported.account.id));
  await assert.rejects(h.manager.usage(imported.account.id), /刷新失败/);
  assert.deepEqual(h.vault.get(imported.account.id), before);
  assert.equal(h.live.identity.id, h.a.id); assert.equal(h.restores.length, 0);
});

test('per-account official login cancel and recovery preserve the selected login and its home', async t => {
  const h = await fixture(t);
  await writeFile(join(h.dataDir, 'config.json'), JSON.stringify({ perAccountAuth: true, activeAccount: h.a.id, kiroAccountId: h.a.id }));
  await writeFile(join(h.dataDir, 'accounts.json'), JSON.stringify({ accounts: [{ ...h.a, home: join(h.dataDir, 'accounts', h.a.id, 'home'), loginState: 'ready' }] }));
  h.homes.set(h.a.id, structuredClone(h.live));
  const before = structuredClone(h.homes.get(h.a.id));
  await h.manager.add(); assert.equal(h.homes.size, 2);
  assert.deepEqual(h.live, before); assert.equal(h.restores.length, 0);
  h.failLogin = true; await assert.rejects(h.manager.completeLogin(), /登录未完成/);
  assert.deepEqual(h.homes.get(h.a.id), before); assert.equal(h.homes.size, 1);
  assert.equal(h.running, true); assert.equal((await h.manager.status()).currentAccount.id, h.a.id);
  await h.manager.add();
  // Simulate an interrupted commit that already changed config, but left pending metadata.
  await writeFile(join(h.dataDir, 'config.json'), JSON.stringify({ perAccountAuth: true, activeAccount: h.b.id, kiroAccountId: h.b.id }));
  await h.manager.recover();
  assert.equal(JSON.parse(await readFile(join(h.dataDir, 'config.json'))).activeAccount, h.a.id);
  assert.deepEqual(h.homes.get(h.a.id), before); assert.equal(h.homes.size, 1);
});

test('per-account removal only removes an inactive non-selected account', async t => {
  const h = await fixture(t), imported = importedAccount();
  await writeFile(join(h.dataDir, 'config.json'), JSON.stringify({ perAccountAuth: true, activeAccount: h.a.id, kiroAccountId: h.a.id }));
  await h.manager.import(imported); h.inUse = imported.account.id;
  await assert.rejects(h.manager.remove(imported.account.id), /任务/);
  assert.ok(h.homes.has(imported.account.id));
  h.inUse = null; await h.manager.remove(imported.account.id);
  assert.equal(h.homes.size, 0); assert.equal(h.vault.size, 0); assert.deepEqual(h.events, []);
  assert.equal(h.live.identity.id, h.a.id);
});

test('per-account official login commits a separate home and keeps the previous account', async t => {
  const h = await fixture(t);
  await writeFile(join(h.dataDir, 'config.json'), JSON.stringify({ perAccountAuth: true, activeAccount: h.a.id, kiroAccountId: h.a.id }));
  await writeFile(join(h.dataDir, 'accounts.json'), JSON.stringify({ accounts: [{ ...h.a, home: join(h.dataDir, 'accounts', h.a.id, 'home'), loginState: 'ready' }] }));
  h.homes.set(h.a.id, structuredClone(h.live));
  const before = structuredClone(h.homes.get(h.a.id));
  await h.manager.add(); await h.manager.completeLogin();
  assert.deepEqual(h.homes.get(h.a.id), before);
  assert.equal(h.homes.get(h.b.id).identity.id, h.b.id);
  assert.equal(h.homes.size, 2); assert.equal((await h.manager.status()).currentAccount.id, h.b.id);
  assert.equal(h.restores.length, 0); assert.equal(h.running, true);
});
