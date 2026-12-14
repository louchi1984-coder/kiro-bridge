// Explicitly approved acceptance only. Never modifies the production config or restarts 47810.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, cp, stat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes, createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createCredentials } from '../src/desktop/credentials.js';
import { readObject, atomicWrite } from '../src/desktop/profiles.js';
import { createAccountHomes, migrateAccountHomes } from '../src/kiro/account-home.js';
import { kiroRuntime } from '../src/kiro/runtime.js';
import { loadConfig } from '../src/config.js';
import { loadModels } from '../src/kiro/models.js';
import { createApi } from '../src/api/server.js';

assert.equal(process.env.KB_LIVE, '1', 'Requires explicit user approval and KB_LIVE=1');
const root = resolve(import.meta.dirname, '..'), source = join(root, 'work/data');
assert.ok(process.env.KB_DATA_DIR, 'Choose a new acceptance directory');
const dataDir = resolve(process.env.KB_DATA_DIR);
assert.notEqual(dataDir, source);
assert.ok(!source.startsWith(dataDir + '/'), 'Acceptance directory must not contain production data');
await mkdir(dataDir, { mode: 0o700 }); // Existing directories are never overwritten.
const config = await readObject(join(source, 'config.json'));
assert.equal(config.isolatedKiroAuth, true);
assert.equal(config.accountStorage, 'file');
assert.notEqual(config.perAccountAuth, true, 'This acceptance starts from the existing shared Bridge HOME');
const sourceStore = createCredentials({ root, home: join(source, 'kiro-auth-home'), storage: async () => 'file' });
const status = async () => {
  const r = await fetch('http://127.0.0.1:47810/bridge/status', { headers: { authorization: `Bearer ${config.apiKey}` }, signal: AbortSignal.timeout(2500) });
  assert.ok(r.ok); return r.json();
};
const fingerprint = async file => { try { const info = await stat(file); return { hash: createHash('sha256').update(await readFile(file)).digest('hex'), mtime: info.mtimeMs }; } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
const externalDb = join(homedir(), 'Library/Application Support/kiro-cli/data.sqlite3');
const beforeExternal = await fingerprint(externalDb), beforeConfig = await fingerprint(join(source, 'config.json'));
const productionPid = async () => (await promisify(execFile)('/usr/sbin/lsof', ['-t', '-nP', '-iTCP:47810', '-sTCP:LISTEN'])).stdout.trim();
const beforePid = await productionPid();
const result = { prompts: 0, migrated: [], identities: [], stages: [] };
let api, release;
try {
  release = await sourceStore.acquireLock(join(source, 'accounts.lock'));
  assert.equal((await status()).active, 0, 'Run acceptance when production tasks are idle');
  const state = await readObject(join(source, 'accounts.json')); assert.ok(!state.pending);
  await cp(join(source, 'account-credentials'), join(dataDir, 'account-credentials'), { recursive: true, errorOnExist: true, force: false });
  await cp(join(source, 'sessions'), join(dataDir, 'sessions'), { recursive: true, errorOnExist: true, force: false }).catch(e => { if (e.code !== 'ENOENT') throw e; });
  await atomicWrite(join(dataDir, 'accounts.json'), JSON.stringify(state));
  await atomicWrite(join(dataDir, 'config.json'), JSON.stringify({ ...config, apiKey: randomBytes(32).toString('hex'), perAccountAuth: false, activeAccount: undefined }));
  const runtime = await kiroRuntime(source);
  const env = { ...process.env, KB_BUNDLED_KIRO: undefined, KB_KIRO_COMMAND: runtime.command, KB_DATA_DIR: dataDir, KB_PORT: '47811', KIRO_NO_AUTO_UPDATE: '1', HTTP_PROXY: 'http://127.0.0.1:7892', HTTPS_PROXY: 'http://127.0.0.1:7892', ALL_PROXY: 'http://127.0.0.1:7892', NO_PROXY: '127.0.0.1,localhost,::1' };
  const homes = createAccountHomes({ root, dataDir, environment: async () => env });
  const credentials = createCredentials({ root, dataDir, home: dataDir, storage: async () => 'file' });
  const migrated = await migrateAccountHomes({ dataDir, homes, credentials, currentSnapshot: await sourceStore.capture(), sourceSessions: join(source, 'kiro-auth-home/.kiro/sessions') });
  result.migrated = migrated.accounts.map(a => ({ id: a.id, loginState: a.loginState, loginError: a.loginError }));
  result.backup = migrated.backup;
  assert.ok(migrated.enabled, 'Selected account must pass whoami');
  const ready = migrated.accounts.filter(a => a.loginState === 'ready');
  assert.ok(ready.length >= 2, 'Two verified accounts are needed for switching acceptance');
  const a = ready.find(a => a.id === config.kiroAccountId);
  // Keep selection explicit; no automatic fallback to a different paid account.
  const second = ready.find(item => item.id !== a.id && (!process.env.KB_ACCEPT_SECOND_ACCOUNT || item.id === process.env.KB_ACCEPT_SECOND_ACCOUNT));
  assert.ok(second, 'The chosen second account must pass whoami');
  const loaded = await loadConfig(env), catalog = await loadModels(runtime.command, loaded.kiroEnv);
  const model = catalog.data.find(m => m.kiroId === 'claude-sonnet-5.5')?.id ?? catalog.data.find(m => m.kiroId === catalog.defaultModel)?.id;
  assert.ok(model);
  api = createApi({ config: loaded, catalog });
  await new Promise((done, fail) => { api.server.once('error', fail); api.server.listen(47811, '127.0.0.1', done); });
  const request = async (id, messages, marker) => {
    result.prompts++;
    const r = await fetch('http://127.0.0.1:47811/v1/messages', { method: 'POST', headers: { 'x-api-key': loaded.apiKey, 'x-claude-code-session-id': id }, signal: AbortSignal.timeout(120000), body: JSON.stringify({ model, messages, tools: [{ name: 'UnusedTestTool', description: 'Not needed for this test. Do not call.', input_schema: { type: 'object', properties: {} } }] }) });
    const body = await r.json(); assert.equal(r.status, 200, `Request failed (${r.status}); no automatic retry`);
    assert.equal(body.stop_reason, 'end_turn'); assert.ok(body.content.some(c => c.type === 'text' && c.text.includes(marker)));
    return { role: 'assistant', content: body.content };
  };
  const user = content => ({ role: 'user', content }), history = [user('Reply only ACCOUNT_A_OK.')];
  history.push(await request('account-a', history, 'ACCOUNT_A_OK'));
  const local = await readObject(join(dataDir, 'config.json'));
  await atomicWrite(join(dataDir, 'config.json'), JSON.stringify({ ...local, activeAccount: second.id, kiroAccountId: second.id }));
  await request('account-b', [user('Reply only ACCOUNT_B_OK.')], 'ACCOUNT_B_OK');
  history.push(user('Reply only ORIGINAL_ACCOUNT_OK.')); await request('account-a', history, 'ORIGINAL_ACCOUNT_OK');
  const entries = [...api.manager.entries.values()];
  assert.equal(entries.length, 2);
  assert.deepEqual(entries.map(c => c.config.accountId), [a.id, second.id]);
  result.stages.push('three short prompts; original account retained without service restart');
  result.identities = entries.map(c => ({ accountId: c.config.accountId, home: c.config.kiroEnv.HOME }));
  result.passed = true;
} catch { result.passed = false; result.failure = 'Acceptance incomplete; inspect sanitized migration states and local bridge diagnostics.'; process.exitCode = 1; }
finally {
  if (api) await api.close();
  if (release) await release();
  result.externalLoginUnchanged = JSON.stringify(await fingerprint(externalDb)) === JSON.stringify(beforeExternal);
  result.productionConfigUnchanged = JSON.stringify(await fingerprint(join(source, 'config.json'))) === JSON.stringify(beforeConfig);
  result.productionPidUnchanged = await productionPid().then(pid => pid === beforePid, () => false);
  if (!result.externalLoginUnchanged || !result.productionConfigUnchanged || !result.productionPidUnchanged) { result.passed = false; process.exitCode = 1; }
  await writeFile(join(dataDir, 'acceptance-result.json'), JSON.stringify(result, null, 2), { mode: 0o600 });
  console.log(JSON.stringify({ passed: result.passed, prompts: result.prompts, evidence: join(dataDir, 'acceptance-result.json') }));
}
