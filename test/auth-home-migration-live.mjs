// One-time, explicitly approved migration of the currently selected Google login.
// No model prompts. Shared CLI credentials and native session files are not changed.
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, chmod, symlink, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createCredentials } from '../src/desktop/credentials.js';
import { atomicWrite } from '../src/desktop/profiles.js';
import { kiroRuntime } from '../src/kiro/runtime.js';
import { kiroAuthEnvironment } from '../src/kiro/auth-home.js';

if (process.env.KB_LIVE !== '1') throw new Error('Requires explicit user approval and KB_LIVE=1.');
const run = promisify(execFile), root = resolve('.'), home = homedir(), data = join(root, 'work/data');
const configPath = join(data, 'config.json'), original = await readFile(configPath, 'utf8'), config = JSON.parse(original);
assert.notEqual(config.isolatedKiroAuth, true, 'Already migrated');
const accounts = JSON.parse(await readFile(join(data, 'accounts.json'), 'utf8'));
const selected = accounts.accounts.find(a => a.id === config.kiroAccountId);
assert.ok(selected?.provider === 'Google' && !accounts.pending, 'Expected selected Google account with no pending operation');
const plist = join(home, 'Library/LaunchAgents/com.kirobridge.plist'), target = `gui/${process.getuid()}/com.kirobridge`;
const service = JSON.parse((await run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist])).stdout);
assert.equal(service.WorkingDirectory, root); assert.equal(service.Label, 'com.kirobridge');
const oldEnv = { ...process.env, ...service.EnvironmentVariables, HOME: home };
const env = kiroAuthEnvironment(data, { ...config, isolatedKiroAuth: true }, oldEnv);
const runtime = await kiroRuntime(data, oldEnv);
const shared = createCredentials({ root, home, storage: async () => config.accountStorage });
const privateStore = createCredentials({ root, home: env.HOME, storage: async () => config.accountStorage });
const release = await shared.acquireLock(join(data, 'accounts.lock'));
const result = { inferencePrompts: 0, selectedEmail: selected.email, privateHome: env.HOME };
const backup = join(root, 'work/auth-isolation-diagnosis', new Date().toISOString().replaceAll(':', '-'));
await mkdir(backup, { recursive: true, mode: 0o700 });
const save = (name, value) => writeFile(join(backup, name), JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' });
let stopped = false, activated = false;
const status = async () => {
  const r = await fetch('http://127.0.0.1:47810/bridge/status', { headers: { authorization: `Bearer ${config.apiKey}` }, signal: AbortSignal.timeout(2000) });
  assert.ok(r.ok); return r.json();
};
try {
  const saved = await shared.get(selected.id);
  const token = saved.auth.find(r => r.key === 'kirocli:social:token');
  assert.ok(token && saved.auth.length === 1, 'Saved account must contain only the selected social login');
  assert.equal((await status()).active, 0, 'Finish current tasks before migration');
  const printed = (await run('/bin/launchctl', ['print', target])).stdout;
  const pid = Number(printed.match(/\bpid = (\d+)/)?.[1]); assert.ok(pid);
  await mkdir(env.HOME, { mode: 0o700 }); // Never overwrite a previous migration.
  await run('/bin/launchctl', ['bootout', target]); stopped = true;
  for (let n = 0; n < 80; n++) {
    try { process.kill(pid, 0); }
    catch (error) { if (error.code === 'ESRCH') break; throw error; }
    assert.ok(n < 79, 'Bridge must exit before reading refreshed credentials');
    await new Promise(r => setTimeout(r, 250));
  }
  const live = await shared.capture();
  await save('shared-before.json', live); await save('saved-before.json', saved);
  await writeFile(join(backup, 'config-before.json'), original, { mode: 0o600, flag: 'wx' });
  const current = live.auth.find(r => r.key === token.key);
  const decode = row => JSON.parse(Buffer.from(row.value, 'hex').toString());
  const previous = decode(token), latest = current && decode(current);
  const useLatest = latest?.profile_arn === previous.profile_arn && latest?.provider === previous.provider && Boolean(previous.profile_arn);
  const clean = { ...saved, auth: [useLatest ? current : token] };
  await mkdir(env.KIRO_HOME, { recursive: true, mode: 0o700 });
  const sessions = await realpath(join(oldEnv.KIRO_HOME ?? join(home, '.kiro'), 'sessions'));
  await symlink(sessions, join(env.KIRO_HOME, 'sessions'));
  result.sessions = sessions;
  // The official CLI initializes its own schema in the empty private HOME.
  try { await run(runtime.command, ['whoami', '--format', 'json'], { env, timeout: 20000 }); }
  catch (error) { assert.equal(JSON.parse(error.stdout).account, null); }
  await chmod(join(env.KIRO_DATA_DIR, 'data.sqlite3'), 0o600);
  await privateStore.restore(clean);
  const who = JSON.parse((await run(runtime.command, ['whoami', '--format', 'json'], { env, timeout: 20000 })).stdout);
  assert.equal(who.email?.toLowerCase(), selected.email.toLowerCase());
  assert.equal(who.provider, 'Google');
  result.identity = { email: who.email, provider: who.provider, accountType: who.accountType };
  result.authKeys = (await privateStore.capture()).auth.map(r => r.key);
  assert.deepEqual(result.authKeys, ['kirocli:social:token']);
  await atomicWrite(configPath, JSON.stringify({ ...config, isolatedKiroAuth: true }, null, 2)); activated = true;
  await run('/bin/launchctl', ['bootstrap', `gui/${process.getuid()}`, plist]);
  for (let n = 0; n < 60; n++) {
    try { result.status = await status(); result.healthy = true; break; } catch {}
    await new Promise(r => setTimeout(r, 500));
  }
  assert.ok(result.healthy, 'Migrated bridge must pass authenticated health check');
  await save('result.json', result);
  console.log(JSON.stringify({ healthy: true, identity: result.identity, authKeys: result.authKeys, evidence: join(backup, 'result.json') }));
} catch (error) {
  if (activated) {
    await run('/bin/launchctl', ['bootout', target]).catch(() => {});
    await atomicWrite(configPath, original);
  }
  if (stopped) await run('/bin/launchctl', ['bootstrap', `gui/${process.getuid()}`, plist]).catch(() => {});
  // Keep private backups for diagnosis; never print raw CLI errors or credentials.
  await save('failed.json', { stopped, activated, configRestored: activated, inferencePrompts: 0 });
  console.error(`Migration did not complete; inspect locally: ${backup}`);
  process.exitCode = 1;
} finally { await release(); }
