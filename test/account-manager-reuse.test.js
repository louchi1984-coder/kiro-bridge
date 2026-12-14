import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createController } from '../src/desktop/control.mjs';
import { createAccounts } from '../src/desktop/accounts.js';
import { parseAccountJson, refreshImportedAccount } from '../src/desktop/import-account.js';
import { usageSummary } from '../src/desktop/usage-limits.js';

const google = { id: 'upstream-id', email: 'social@example.test', idp: 'Google',
  credentials: { accessToken: 'private-access', refreshToken: 'private-refresh', expiresAt: 1,
    authMethod: 'social', provider: 'Google', profileArn: 'arn:aws:codewhisperer:us-east-1:123:profile/test' } };
const builder = { email: 'builder@example.test', idp: 'BuilderId', credentials: {
  accessToken: 'private-builder', refreshToken: 'private-refresh-b', clientId: 'private-client', clientSecret: 'private-secret',
  expiresAt: 1, authMethod: 'IdC', provider: 'BuilderId', region: 'us-east-1' } };
const github = { ...google.credentials, email: 'github@example.test', provider: 'Github', password: 'never-save', sessionSnapshot: { private: true } };
const token = imported => JSON.parse(Buffer.from(imported.snapshot.auth[0].value, 'hex').toString());

test('KAM account records preserve CLI fields instead of treating credentials as top-level', () => {
  for (const input of [google, builder]) {
    const actual = parseAccountJson(JSON.stringify(input));
    const flat = parseAccountJson(JSON.stringify({ ...input.credentials, email: input.email }));
    assert.deepEqual(actual, flat);
    assert.notEqual(actual.account.id, input.id);
  }
  const fallback = structuredClone(google);
  delete fallback.credentials.provider; delete fallback.credentials.authMethod;
  fallback.profileArn = fallback.credentials.profileArn; delete fallback.credentials.profileArn;
  assert.deepEqual(parseAccountJson(JSON.stringify(fallback)), parseAccountJson(JSON.stringify(google)));
});

test('KAM refresh routes IdC/social correctly and preserves rotated tokens and CLI profile', async () => {
  for (const input of [google, builder]) {
    const imported = parseAccountJson(JSON.stringify(input));
    const result = await refreshImportedAccount(imported, async (region, body, method) => {
      assert.equal(region, 'us-east-1');
      assert.equal(method === 'social', input === google);
      assert.equal(body.refreshToken, input.credentials.refreshToken);
      if (input === builder) assert.equal(body.clientId, input.credentials.clientId);
      return { status: 200, body: { accessToken: 'new-access', refreshToken: 'new-refresh', expiresIn: 3600, profileArn: 'new-profile' } };
    }, () => 1000);
    assert.equal(token(result).refresh_token, 'new-refresh');
    if (input === google) assert.equal(token(result).profile_arn, 'new-profile');
  }
});

test('KAM export imports through controller and saved snapshots switch to the chosen CLI account', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'kb-kam-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await writeFile(join(dataDir, 'config.json'), JSON.stringify({ kiroAccountId: 'old' }));
  const vault = new Map(); let live = { auth: [], state: [] }; const events = [];
  const accounts = createAccounts({ dataDir, credentials: {
    acquireLock: async () => async () => {}, isLocked: async () => false,
    put: async (id, value) => vault.set(id, structuredClone(value)), get: async id => structuredClone(vault.get(id)),
    remove: async id => vault.delete(id), capture: async () => structuredClone(live),
    restore: async value => { live = structuredClone(value); events.push('restore'); }
  }, identity: async () => null, suspend: async () => { events.push('stop'); return true; },
    resume: async () => events.push('start'),
    refreshImport: imported => refreshImportedAccount(imported, async () => ({ status: 200, body: { accessToken: 'fresh-access', expiresIn: 3600 } })) });
  const controller = createController({ root: '/unused', accountStore: accounts });
  const input = { version: '1.6.1', exportedAt: Date.now(), accounts: [google, builder], groups: [], tags: [] };
  const imported = await controller('importAccountText', JSON.stringify(input));
  assert.equal(imported.accountIds.length, 2); assert.equal(imported.failedImports, 0);
  assert.deepEqual(events, [], 'import must not switch login or restart service');
  const list = await accounts.status(); assert.equal(list.accounts.length, 2);
  const social = list.accounts.find(account => account.provider === 'Google');
  await controller('switchAccount', social.id);
  assert.equal(JSON.parse(Buffer.from(live.auth[0].value, 'hex').toString()).provider, 'google');
  assert.deepEqual(events, ['stop', 'restore', 'start']);
  assert.equal(JSON.parse(await readFile(join(dataDir, 'config.json'))).kiroAccountId, social.id);
  assert.ok(!(await readFile(join(dataDir, 'accounts.json'), 'utf8')).includes('private-refresh'));
  const again = await controller('importAccountText', JSON.stringify(input));
  assert.equal(again.accountIds.length, 0); assert.equal(again.failedImports, 2);
  assert.equal((await accounts.status()).accounts.length, 2);
});

test('batch import reports per-item failures and continues without exposing credential fields', async () => {
  const seen = [];
  const controller = createController({ root: '/unused', accountStore: { import: async value => {
    seen.push(value.account.email); return { accountId: value.account.id, message: 'saved' };
  } } });
  const result = await controller('importAccountText', JSON.stringify([google, { accessToken: 'private-invalid' }, builder]));
  assert.deepEqual(seen, [google.email, builder.email]);
  assert.equal(result.failedImports, 1); assert.equal(result.accountIds.length, 2);
  assert.match(result.message, /第 1 项：成功 · saved/);
  assert.match(result.message, /第 2 项：失败 · .+/);
  assert.match(result.message, /第 3 项：成功 · saved/);
  assert.ok(!result.message.includes('private-invalid'));
  await assert.rejects(controller('importAccountText', '{private-invalid'), /不是有效/);
  await assert.rejects(controller('importAccountText', '{"accounts":[]}'), /没有账号/);
});

test('single-item GitHub array imports through both file and paste entry points', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-github-import-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'export.json'); await writeFile(path, JSON.stringify([github]));
  const saved = [];
  const controller = createController({ root: '/unused', accountStore: { import: async item => {
    saved.push(item); return { accountId: item.account.id, message: 'saved' };
  } } });
  for (const [action, argument] of [['importAccount', path], ['importAccountText', JSON.stringify([github])]]) {
    const result = await controller(action, argument);
    assert.equal(result.failedImports, 0); assert.equal(result.accountIds.length, 1);
    assert.ok(!result.message.includes('never-save'));
  }
  assert.equal(saved.length, 2);
  assert.ok(saved.every(item => item.account.provider === 'GitHub' && token(item).provider === 'github'));
});

test('file picker import accepts the same KAM export envelope as pasted JSON', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-kam-file-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'export.json');
  await writeFile(path, '\uFEFF' + JSON.stringify({ version: '1.6.1', accounts: [google] }));
  const saved = [];
  const controller = createController({ root: '/unused', accountStore: { import: async account => {
    saved.push(account); return { accountId: account.account.id, message: 'saved' };
  } } });
  const result = await controller('importAccount', path);
  assert.equal(result.accountIds.length, 1); assert.equal(result.failedImports, 0);
  assert.equal(token(saved[0]).provider, 'google');
});

test('KAM usage compatibility handles ISO reset and legacy trial while retaining precision/overage', () => {
  const result = usageSummary({ nextDateReset: '2026-11-01T00:00:00Z', usageBreakdownList: [{ type: 'CREDIT',
    currentUsageWithPrecision: 0.25, usageLimit: 1000, currentOveragesWithPrecision: 0.05, overageCap: 50,
    freeTrialUsage: { freeTrialStatus: 'EXPIRED', currentUsage: 2, usageLimit: 50 } }] });
  assert.match(result, /积分：已用 0.25/); assert.match(result, /试用：已用 2/);
  assert.match(result, /重置：2026-11-01/); assert.match(result, /超额用量：0.05/);
});
