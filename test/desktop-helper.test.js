import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, stat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PROFILE_ID, profilePaths, readObject, atomicWrite, configureDesktop, desktopStatus, writeWithBackup } from '../src/desktop/profiles.js';
import { createController } from '../src/desktop/control.mjs';
import { readRuntimeSelection, kiroRuntime } from '../src/kiro/runtime.js';
import { execFileSync } from 'node:child_process';
import { createCredentials } from '../src/desktop/credentials.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'kb-desktop-')), home = join(root, 'home');
  t.after(() => rm(root, { recursive: true, force: true }));
  const backupRoot = join(root, 'backups');
  return { root, home, backupRoot, baseUrl: 'http://127.0.0.1:47810', apiKey: 'private-test-key' };
}

test('Desktop connection preserves preferences and other profiles, keeps models and writes private backups', async t => {
  const options = await fixture(t), paths = profilePaths(options.home);
  const previous = '00000000-0000-4000-8000-000000157210';
  await atomicWrite(paths[0], JSON.stringify({ preferences: { theme: 'light' }, mcpServers: { keep: {} } }));
  await atomicWrite(paths[1], JSON.stringify({ preferences: { keep: true } }));
  await atomicWrite(paths[2], JSON.stringify({ appliedId: previous, entries: [{ id: previous, name: 'CC Switch' }], extra: 1 }));
  const oldPath = join(paths[2], '..', `${previous}.json`);
  await atomicWrite(oldPath, JSON.stringify({ inferenceGatewayBaseUrl: options.baseUrl, inferenceModels: [{ name: 'claude-sonnet-5.5', supports1m: true }], inferenceGatewayApiKey: 'old-key' }));
  const old = await readFile(oldPath, 'utf8');
  const backup = await configureDesktop({ ...options, mode: 'bridge' });
  assert.deepEqual((await readObject(paths[0])).preferences, { theme: 'light' });
  assert.equal((await readObject(paths[0])).deploymentMode, '3p');
  assert.equal((await readObject(paths[1])).deploymentMode, '3p');
  assert.equal((await readObject(paths[2])).entries.length, 2);
  assert.equal((await readObject(paths[2])).appliedId, PROFILE_ID);
  assert.equal((await readObject(paths[3])).inferenceGatewayApiKey, options.apiKey);
  assert.equal((await readObject(paths[3])).inferenceModels[0].name, 'claude-sonnet-5.5');
  assert.equal(await desktopStatus(options.home, options.baseUrl), 'bridge');
  assert.equal((await stat(paths[3])).mode & 0o777, 0o600);
  assert.equal((await stat(backup)).mode & 0o777, 0o700);
  assert.equal((await stat(join(backup, '0.json'))).mode & 0o777, 0o600);
  await configureDesktop({ ...options, mode: 'bridge' });
  assert.equal((await readObject(paths[2])).entries.length, 2);
  await configureDesktop({ ...options, mode: 'official' });
  assert.equal(await desktopStatus(options.home, options.baseUrl), 'official');
  assert.equal((await readObject(paths[1])).deploymentMode, '1p');
  assert.equal((await readObject(paths[3])).inferenceGatewayApiKey, undefined);
  assert.deepEqual((await readObject(paths[2])).entries, [{ id: previous, name: 'CC Switch' }]);
  assert.equal(await readFile(oldPath, 'utf8'), old, 'CC Switch profile is not overwritten');
});

test('malformed Desktop metadata aborts before touching any config', async t => {
  const options = await fixture(t), paths = profilePaths(options.home);
  await atomicWrite(paths[0], '{"keep":true}');
  await atomicWrite(paths[2], '{"entries":{}}');
  await assert.rejects(configureDesktop({ ...options, mode: 'bridge' }), /格式/);
  assert.equal(await readFile(paths[0], 'utf8'), '{"keep":true}');
  await assert.rejects(readFile(paths[3]), { code: 'ENOENT' });
});

test('failed writes roll back earlier files and retain the backup', async t => {
  const { root, backupRoot } = await fixture(t);
  const a = join(root, 'a.json'), b = join(root, 'b.json');
  await writeFile(a, '{"before":1}'); await writeFile(b, '{"before":2}');
  await assert.rejects(writeWithBackup([{ path: a, value: { after: 1 } }, { path: b, value: { after: 2 } }], backupRoot, async (path, data) => {
    if (path === b) throw new Error('disk failed'); await atomicWrite(path, data);
  }), /disk failed/);
  assert.equal(await readFile(a, 'utf8'), '{"before":1}');
  assert.equal(await readFile(b, 'utf8'), '{"before":2}');
  assert.equal((await readdir(backupRoot)).length, 1);
});

async function controlled(t, extra = {}) {
  const f = await fixture(t), calls = [];
  const configPath = join(f.root, 'work/data/config.json');
  await atomicWrite(configPath, JSON.stringify({ apiKey: f.apiKey, untouched: 12 }));
  const env = { KB_PORT: '47810', KB_DATA_DIR: join(f.root, 'work/data'), PATH: '/usr/bin:/bin', HTTPS_PROXY: 'http://127.0.0.1:7892' };
  if (!extra.missing && !extra.managed) env.KB_KIRO_COMMAND = 'kiro-cli-chat';
  if (extra.systemProxy) { env.HTTP_PROXY = ''; env.HTTPS_PROXY = ''; env.ALL_PROXY = ''; env.http_proxy = ''; env.https_proxy = ''; env.all_proxy = ''; }
  if (extra.managed) {
    env.KB_BUNDLED_KIRO = join(f.root, 'bundled/kiro-cli-chat');
    await mkdir(join(f.root, 'bundled'));
    await writeFile(env.KB_BUNDLED_KIRO, 'bundled');
    await writeFile(join(f.root, 'bundled/version.json'), JSON.stringify({ version: '2.28.0' }));
  }
  let restarts = 0;
  const run = async (command, args, options) => {
    if (args[0] === 'kickstart') { restarts++; if (extra.failUpdateRestart && restarts === 1) throw new Error('restart failed'); }
    calls.push({ command, args, options });
    if (command.endsWith('/scutil')) return { stdout: `<dictionary> {\n  HTTPSEnable : 1\n  HTTPSProxy : 127.0.0.1\n  HTTPSPort : ${extra.systemProxy()}\n}` };
    if (command.endsWith('/plutil')) return { stdout: JSON.stringify({ Label: 'com.kirobridge', WorkingDirectory: extra.wrongRoot ? '/' : f.root, EnvironmentVariables: env }) };
    if (command.endsWith('/pgrep')) { if (extra.appRunning) return { stdout: '42' }; throw Object.assign(new Error('not running'), { code: 1 }); }
    if (command === 'kiro-cli') return { stdout: JSON.stringify({ accountType: 'BuilderId', email: 'stale-launcher@example.test' }) };
    if (command === 'kiro-cli-chat' || command === env.KB_BUNDLED_KIRO) return { stdout: extra.loggedOut ? 'Not logged in' : args.includes('json') ? JSON.stringify({ accountType: 'BuilderId', email: 'sqlite-account@example.test' }) : 'Logged in with Builder ID\nEmail: do-not-log@example.test' };
    if (command.endsWith('/launchctl') && args[0] === 'print') {
      if (extra.unloaded) throw Object.assign(new Error('not found'), { code: 113 });
      return { stdout: 'state = running\n pid = 1234' };
    }
    return { stdout: '' };
  };
  const request = async url => {
    if (extra.offline) throw new Error('offline');
    if (url.endsWith('/claude-desktop/v1/models')) return { ok: !extra.oldBridge, json: async () => ({ data: extra.badModels ? [{}] : [{ id: 'claude-sonnet-5.5', inferenceModel: { name: 'claude-sonnet-5.5', labelOverride: 'Sonnet 5.5', supports1m: true } }] }) };
    return { ok: true, json: async () => url.endsWith('/bridge/status') ? { kiroVersion: extra.managed ? restarts === 1 ? '2.32.0' : '2.28.0' : undefined, maxProcesses: 1, sessions: 1, active: extra.active ?? 0, effortControl: !extra.oldBridge } : { data: [] } };
  };
  return { ...f, configPath, calls, env, controller: createController({ ...f, run, request, uid: 502, prepareUpdate: extra.prepareUpdate }) };
}

test('display status never checks CLI login and does not expose account identity or API key', async t => {
  const h = await controlled(t);
  const result = await h.controller('status');
  assert.equal(result.account, undefined); assert.equal(result.pid, 1234); assert.equal(result.maxProcesses, 1);
  assert.ok(!h.calls.some(c => c.args[0] === 'whoami'));
  assert.ok(!JSON.stringify(result).includes(h.apiKey)); assert.ok(!JSON.stringify(result).includes('@'));
  assert.ok(h.calls.every(c => !['login', 'bootstrap', 'bootout', 'kickstart'].includes(c.args[0])));
  assert.equal((await readObject(h.configPath)).maxProcesses, undefined);
});
test('saved account display never launches a CLI, even with 50 accounts and no selected identity', async t => {
  const h = await controlled(t);
  const dir = join(h.root, 'work/desktop-build');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'KiroBridgeCredentials'), `#!${process.execPath}\nprocess.stdout.write('ready\\n'); process.stdin.resume();\n`, { mode: 0o700 });
  const accounts = Array.from({ length: 50 }, (_, i) => ({ id: String(i).padStart(24, '0'), email: `account-${i}@example.test`, provider: 'Google' }));
  await atomicWrite(join(h.root, 'work/data/accounts.json'), JSON.stringify({ accounts }));
  let result = await h.controller('accounts');
  assert.deepEqual(result.accounts, accounts); assert.equal(result.currentAccount, null);
  await atomicWrite(h.configPath, JSON.stringify({ apiKey: h.apiKey, kiroAccountId: accounts[49].id }));
  result = await h.controller('accounts');
  assert.equal(result.currentAccount.id, accounts[49].id);
  assert.equal(h.calls.length, 0, 'local display must not query CLI identity, network or service configuration');
});
test('explicit save still identifies the chat SQLite account rather than the launcher account', async t => {
  const h = await controlled(t, { unloaded: true, offline: true });
  await atomicWrite(h.configPath, JSON.stringify({ apiKey: h.apiKey, isolatedKiroAuth: true, accountStorage: 'file' }));
  const helper = join(h.root, 'work/desktop-build/KiroBridgeCredentials');
  await mkdir(join(helper, '..'), { recursive: true });
  await writeFile(helper, `#!${process.execPath}\nprocess.stdout.write('ready\\n'); process.stdin.resume();\n`, { mode: 0o700 });
  const db = join(h.root, 'work/data/kiro-auth-home/Library/Application Support/kiro-cli/data.sqlite3');
  await mkdir(join(db, '..'), { recursive: true });
  execFileSync('/usr/bin/sqlite3', [db, 'CREATE TABLE auth_kv(key TEXT PRIMARY KEY,value TEXT); CREATE TABLE state(key TEXT PRIMARY KEY,value TEXT);']);
  await h.controller('saveAccount');
  const result = await h.controller('accounts');
  assert.equal(result.currentAccount.email, 'sqlite-account@example.test');
  assert.ok(h.calls.some(c => c.command === 'kiro-cli-chat' && c.args.join(' ') === 'whoami --format json'));
  assert.ok(!h.calls.some(c => c.command === 'kiro-cli'));
});
test('Desktop authentication uses the same isolated HOME as the service', async t => {
  const h = await controlled(t);
  await atomicWrite(h.configPath, JSON.stringify({ apiKey: h.apiKey, isolatedKiroAuth: true }));
  await h.controller('restart');
  const calls = h.calls.filter(c => c.command === 'kiro-cli-chat');
  assert.equal(calls.length, 1);
  const home = join(h.root, 'work/data/kiro-auth-home');
  assert.equal(calls[0].options.env.HOME, home);
  assert.equal(calls[0].options.env.KIRO_HOME, join(home, '.kiro'));
  assert.equal(calls[0].options.env.KIRO_DATA_DIR, join(home, 'Library/Application Support/kiro-cli'));
  assert.equal(calls[0].options.env.HTTPS_PROXY, h.env.HTTPS_PROXY);
});
test('Desktop switch writes the private database even while an external CLI is running', async t => {
  const h = await controlled(t, { unloaded: true, offline: true, appRunning: true });
  const data = join(h.root, 'work/data'), privateHome = join(data, 'kiro-auth-home');
  const helper = join(h.root, 'work/desktop-build/KiroBridgeCredentials');
  await mkdir(join(helper, '..'), { recursive: true });
  await writeFile(helper, `#!${process.execPath}\nprocess.stdout.write('ready\\n'); process.stdin.resume();\n`, { mode: 0o700 });
  for (const home of [h.home, privateHome]) {
    const db = join(home, 'Library/Application Support/kiro-cli/data.sqlite3');
    await mkdir(join(db, '..'), { recursive: true });
    execFileSync('/usr/bin/sqlite3', [db, 'CREATE TABLE auth_kv(key TEXT PRIMARY KEY,value TEXT); CREATE TABLE state(key TEXT PRIMARY KEY,value TEXT);']);
  }
  const external = createCredentials({ root: h.root, home: h.home, storage: async () => 'file' });
  const privateStore = createCredentials({ root: h.root, home: privateHome, storage: async () => 'file' });
  const a = 'a'.repeat(24), b = 'b'.repeat(24);
  const snapshot = label => ({ version: 2, state: [], auth: [{ key: 'kirocli:odic:token', type: 'text', value: Buffer.from(label).toString('hex').toUpperCase() }] });
  await external.restore(snapshot('external'));
  await privateStore.restore(snapshot('a'));
  await privateStore.put(b, snapshot('b'));
  await atomicWrite(h.configPath, JSON.stringify({ apiKey: h.apiKey, accountStorage: 'file', isolatedKiroAuth: true, kiroAccountId: a }));
  await atomicWrite(join(data, 'accounts.json'), JSON.stringify({ accounts: [
    { id: a, email: 'a@example.test', provider: 'BuilderId' }, { id: b, email: 'b@example.test', provider: 'BuilderId' }
  ] }));
  const result = await h.controller('switchAccount', b);
  assert.equal(result.currentAccount.id, b);
  assert.deepEqual(await privateStore.capture(), snapshot('b'));
  assert.deepEqual(await privateStore.get(a), snapshot('a'), 'save refreshed source credentials from private DB');
  assert.deepEqual(await external.capture(), snapshot('external'));
  assert.equal((await readObject(h.configPath)).isolatedKiroAuth, true);
  assert.ok(!h.calls.some(c => c.args.includes('kiro-cli|kiro-cli-chat')));
});
test('Bridge cannot override the effort selected in Claude', async t => {
  const h = await controlled(t);
  const original = await readFile(h.configPath, 'utf8');
  await assert.rejects(h.controller('setEffort', 'high'), /不支持/);
  assert.equal(await readFile(h.configPath, 'utf8'), original);
  assert.equal(Object.hasOwn(await h.controller('runtime'), 'defaultEffort'), false);
});
test('restart preserves configured concurrency and credentials, stop unloads launchd', async t => {
  const h = await controlled(t);
  await atomicWrite(h.configPath, JSON.stringify({ apiKey: h.apiKey, untouched: 12, maxProcesses: 4 }));
  await h.controller('restart');
  assert.deepEqual(await readObject(h.configPath), { apiKey: h.apiKey, untouched: 12, maxProcesses: 4 });
  assert.ok(h.calls.some(c => c.args.join(' ') === 'kickstart -k gui/502/com.kirobridge'));
  await h.controller('stop');
  assert.ok(h.calls.some(c => c.args.join(' ') === 'bootout gui/502/com.kirobridge'));
});
test('logged-out accounts cannot start chat or restart bridge', async t => {
  const h = await controlled(t, { loggedOut: true, unloaded: true, offline: true });
  await assert.rejects(h.controller('start'), /登录/);
  await assert.rejects(h.controller('restart'), /登录/);
  assert.ok(h.calls.every(c => c.command !== 'kiro-cli-chat' || c.args[0] === 'whoami'));
  assert.ok(!h.calls.some(c => ['bootstrap', 'kickstart'].includes(c.args[0])));
});
test('start reuses launchd rather than launching a competing node process', async t => {
  const h = await controlled(t, { unloaded: true, offline: true });
  await atomicWrite(h.configPath, JSON.stringify({ apiKey: h.apiKey, maxProcesses: 4 }));
  await h.controller('start');
  assert.equal((await readObject(h.configPath)).maxProcesses, 4);
  assert.ok(h.calls.some(c => c.args[0] === 'bootstrap'));
  assert.ok(!h.calls.some(c => c.command.endsWith('node')));
});
test('login is explicit, carries the proxy and never clears the existing account', async t => {
  const h = await controlled(t, { loggedOut: true });
  await h.controller('login');
  const open = h.calls.find(c => c.command === '/usr/bin/open');
  assert.deepEqual(open.args.slice(0, 2), ['-a', 'Terminal']);
  const script = await readFile(open.args[2], 'utf8');
  assert.ok(script.includes("export HTTPS_PROXY='http://127.0.0.1:7892'"));
  assert.ok(script.endsWith('kiro-cli-chat login\n')); assert.ok(!script.includes('logout'));
  const already = await controlled(t); await assert.rejects(already.controller('login'), /已登录/);
  assert.ok(!already.calls.some(c => c.command === '/usr/bin/open'));
});
test('live apps or mismatched service config block mutations', async t => {
  const h = await controlled(t, { appRunning: true });
  await assert.rejects(h.controller('connect'), /退出/); await assert.rejects(h.controller('official'), /退出/);
  await assert.rejects(readFile(profilePaths(h.home)[0]), { code: 'ENOENT' });
  const other = await controlled(t, { wrongRoot: true });
  await assert.rejects(other.controller('restart'), /不匹配/);
  await assert.rejects(other.controller('stop'), /不匹配/);
  await assert.rejects(other.controller('unknown'), /不支持/);
});

test('connect selects the CC Desktop endpoint and replaces stale model specs with validated discovery', async t => {
  const h = await controlled(t), paths = profilePaths(h.home);
  await atomicWrite(paths[3], JSON.stringify({ inferenceModels: ['claude-kiro-auto'], keep: 12 }));
  await h.controller('connect');
  const profile = await readObject(paths[3]);
  assert.equal(profile.inferenceGatewayBaseUrl, 'http://127.0.0.1:47810/claude-desktop');
  assert.equal(profile.inferenceModels[0].name, 'claude-sonnet-5.5');
  assert.equal(profile.keep, 12); assert.deepEqual(profile.coworkEgressAllowedHosts, ['*']);
  assert.equal(profile.egressProxyUrl, h.env.HTTPS_PROXY);
  assert.equal(await desktopStatus(h.home, h.baseUrl), 'bridge');
});
test('opening Claude aligns app and CLI proxies with the current system proxy, preserving other settings', async t => {
  let port = 7890;
  const h = await controlled(t, { systemProxy: () => port }), paths = profilePaths(h.home);
  await h.controller('connect');
  const settingsPath = join(h.home, '.claude/settings.json');
  await atomicWrite(settingsPath, JSON.stringify({ permissions: { allow: ['Read'] }, env: { KEEP: 'yes', HTTPS_PROXY: 'http://127.0.0.1:7892', https_proxy: 'http://127.0.0.1:7892' } }));
  const profile = await readObject(paths[3]);
  profile.egressProxyPacUrl = 'https://old.example.test/proxy.pac';
  await atomicWrite(paths[3], JSON.stringify(profile));
  for (const nextPort of [7890, 7893]) {
    port = nextPort;
    await h.controller('openClaude');
    const current = await readObject(paths[3]), settings = await readObject(settingsPath);
    assert.equal(current.egressProxyUrl, `http://127.0.0.1:${port}`);
    assert.equal(current.egressProxyPacUrl, undefined, 'PAC must not override the selected shared HTTP proxy');
    assert.equal(current.inferenceGatewayBaseUrl, 'http://127.0.0.1:47810/claude-desktop');
    assert.deepEqual(settings.permissions, { allow: ['Read'] }); assert.equal(settings.env.KEEP, 'yes');
    for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) assert.equal(settings.env[name], current.egressProxyUrl);
    for (const name of ['NO_PROXY', 'no_proxy']) for (const host of ['localhost', '127.0.0.1', '::1']) assert.ok(settings.env[name].split(',').includes(host));
  }
  const backups = await readdir(join(h.root, 'work/desktop-config-backups'));
  await h.controller('openClaude');
  assert.deepEqual(await readdir(join(h.root, 'work/desktop-config-backups')), backups, 'unchanged proxy must not rewrite settings');
  assert.ok(h.calls.some(c => c.command === '/usr/bin/open' && c.args.join(' ') === '-a Claude'));
  assert.ok(!h.calls.some(c => ['whoami', 'login', 'bootout', 'bootstrap', 'kickstart'].includes(c.args[0])));
});
test('opening Claude without a system proxy removes stale pinned proxies and leaves other preferences intact', async t => {
  const h = await controlled(t, { systemProxy: () => 7890 }), paths = profilePaths(h.home);
  await h.controller('connect');
  const path = join(h.home, '.claude/settings.json');
  await atomicWrite(path, JSON.stringify({ env: { HTTPS_PROXY: 'http://127.0.0.1:7892', KEEP: 'yes' } }));
  // An explicit empty proxy result is what the shared resolver returns in direct/TUN mode.
  const { configureDesktopProxy } = await import('../src/desktop/profiles.js');
  await configureDesktopProxy({ home: h.home, backupRoot: h.backupRoot, proxy: { NO_PROXY: 'localhost,127.0.0.1,::1' } });
  assert.equal((await readObject(paths[3])).egressProxyUrl, undefined);
  assert.deepEqual((await readObject(path)).env, { KEEP: 'yes', NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1' });
});
test('old or malformed Desktop endpoints cannot overwrite client config', async t => {
  for (const extra of [{ oldBridge: true }, { badModels: true }]) {
    const h = await controlled(t, extra);
    await assert.rejects(h.controller('connect'), /接口|模型列表/);
    await assert.rejects(readFile(profilePaths(h.home)[0]), { code: 'ENOENT' });
  }
});

test('runtime polling avoids repeated Kiro identity queries', async t => {
  const h = await controlled(t);
  const result = await h.controller('runtime');
  assert.equal(result.bridge, 'ready');
  assert.ok(!h.calls.some(c => ['kiro-cli', 'kiro-cli-chat'].includes(c.command)));
});

test('Desktop operations follow system proxy changes while keeping isolated authentication HOME', async t => {
  let port = 7892;
  const h = await controlled(t, { systemProxy: () => port, loggedOut: true });
  await atomicWrite(h.configPath, JSON.stringify({ apiKey: h.apiKey, isolatedKiroAuth: true }));
  await assert.rejects(h.controller('restart'), /未重启/);
  port = 7890;
  await h.controller('login');
  const checks = h.calls.filter(call => call.args[0] === 'whoami');
  assert.equal(checks[0].options.env.HTTPS_PROXY, 'http://127.0.0.1:7892');
  assert.equal(checks[1].options.env.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.equal(checks[0].options.env.HOME, checks[1].options.env.HOME);
  assert.equal(checks[1].options.env.HOME, join(h.root, 'work/data/kiro-auth-home'));
  const script = await readFile(h.calls.find(call => call.command === '/usr/bin/open').args[2], 'utf8');
  assert.ok(script.includes("export HTTPS_PROXY='http://127.0.0.1:7890'"));
});

test('unfinished account operation blocks start, restart, and stop-and-quit', async t => {
  const h = await controlled(t);
  await atomicWrite(join(h.root, 'work/data/accounts.json'), JSON.stringify({ accounts: [], pending: { kind: 'login' } }));
  for (const action of ['start', 'restart', 'stopAndQuit']) await assert.rejects(h.controller(action), /账号操作|恢复账号/);
  assert.ok(!h.calls.some(c => ['bootstrap', 'bootout', 'kickstart'].includes(c.args[0])));
});

test('stop-and-quit unloads launchd and confirms quit only after success', async t => {
  const h = await controlled(t);
  assert.equal((await h.controller('stopAndQuit')).quit, true);
  assert.ok(h.calls.some(c => c.args.join(' ') === 'bootout gui/502/com.kirobridge'));
});

test('bundled CLI is used for account checks and polling never checks updates', async t => {
  let updates = 0;
  const h = await controlled(t, { managed: true, prepareUpdate: async () => { updates++; } });
  const status = await h.controller('status'); await h.controller('runtime');
  assert.equal(status.kiroVersion, '2.28.0'); assert.equal(status.kiroManaged, true); assert.equal(updates, 0);
  assert.ok(!h.calls.some(call => call.args[0] === 'whoami'));
  await h.controller('restart');
  const accountCall = h.calls.find(call => call.args[0] === 'whoami');
  assert.equal(accountCall.command, h.env.KB_BUNDLED_KIRO);
  assert.equal(accountCall.options.env.KIRO_NO_AUTO_UPDATE, '1');
});
test('manual CLI update activates the candidate and restarts only after verification', async t => {
  let preparations = 0;
  const h = await controlled(t, { managed: true, prepareUpdate: async ({ dataDir, env, currentVersion }) => {
    preparations++; assert.equal(currentVersion, '2.28.0'); assert.equal(env.KIRO_NO_AUTO_UPDATE, '1');
    await mkdir(join(dataDir, 'kiro-cli/install-test'), { recursive: true });
    await writeFile(join(dataDir, 'kiro-cli/install-test/kiro-cli-chat'), 'updated');
    return { version: '2.32.0', directory: 'install-test' };
  } });
  assert.match((await h.controller('updateKiro')).message, /2.32.0/);
  assert.equal(preparations, 1);
  assert.equal((await kiroRuntime(join(h.root, 'work/data'), h.env)).version, '2.32.0');
  assert.equal(h.calls.filter(call => call.args[0] === 'kickstart').length, 1);
});
test('update failure restores old selection, and active tasks prevent update', async t => {
  const candidate = { version: '2.32.0', directory: 'install-test' };
  const h = await controlled(t, { managed: true, failUpdateRestart: true, prepareUpdate: async () => candidate });
  await assert.rejects(h.controller('updateKiro'), /恢复旧版/);
  assert.equal(await readRuntimeSelection(join(h.root, 'work/data')), null);
  assert.ok(h.calls.some(call => call.args[0] === 'kickstart'));
  let downloads = 0;
  const busy = await controlled(t, { managed: true, active: 1, prepareUpdate: async () => { downloads++; return candidate; } });
  await assert.rejects(busy.controller('updateKiro'), /任务/); assert.equal(downloads, 0);
  assert.ok(!busy.calls.some(call => call.args[0] === 'kickstart'));
});

test('per-account Desktop switch during active tasks changes only selection, not any login database', async t => {
  const h = await controlled(t, { active: 3, appRunning: true });
  const data = join(h.root, 'work/data'), a = 'a'.repeat(24), b = 'b'.repeat(24);
  const helper = join(h.root, 'work/desktop-build/KiroBridgeCredentials');
  await mkdir(join(helper, '..'), { recursive: true });
  await writeFile(helper, `#!${process.execPath}\nprocess.stdout.write('ready\\n'); process.stdin.resume();\n`, { mode: 0o700 });
  const accounts = [a, b].map(id => ({ id, email: `${id}@example.test`, provider: 'Google', home: join(data, 'accounts', id, 'home'), loginState: 'ready' }));
  const paths = [h.home, join(data, 'kiro-auth-home'), ...accounts.map(a => a.home)].map(home => join(home, 'Library/Application Support/kiro-cli/data.sqlite3'));
  for (const path of paths) { await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, 'unchanged database ' + path); }
  const before = await Promise.all(paths.map(p => readFile(p)));
  await atomicWrite(join(data, 'accounts.json'), JSON.stringify({ accounts }));
  await atomicWrite(h.configPath, JSON.stringify({ apiKey: h.apiKey, accountStorage: 'file', isolatedKiroAuth: true, perAccountAuth: true, activeAccount: a, kiroAccountId: a }));
  const result = await h.controller('switchAccount', b);
  assert.equal(result.currentAccount.id, b);
  assert.equal((await readObject(h.configPath)).activeAccount, b);
  assert.deepEqual(await Promise.all(paths.map(p => readFile(p))), before);
  assert.equal(h.calls.length, 0, 'no whoami, stop/start, or credential writes during selection');
});

test('first macOS install needs no bundle, previous CLI, login or running service', async t => {
  const h = await controlled(t, { missing: true, unloaded: true, offline: true, prepareUpdate: async ({ dataDir, currentVersion, env }) => {
    assert.equal(currentVersion, undefined); assert.equal(env.KIRO_NO_AUTO_UPDATE, '1');
    await atomicWrite(join(dataDir, 'kiro-cli/install-new/kiro-cli'), 'fixture');
    return { version: '4.1.0', directory: 'install-new', executable: 'kiro-cli' };
  } });
  assert.equal((await h.controller('runtime')).kiroMissing, true);
  await assert.rejects(h.controller('start'), /安装 Kiro/);
  assert.match((await h.controller('updateKiro')).message, /已安装/);
  const state = await h.controller('runtime');
  assert.equal(state.kiroVersion, '4.1.0'); assert.equal(state.kiroMissing, false);
  assert.ok(!h.calls.some(c => ['whoami', 'login', 'bootstrap', 'kickstart'].includes(c.args[0])));
});

test('CLI installation can precede launchd setup, but start and existing services still require a matching plist', async t => {
  const h = await fixture(t);
  let loaded = false, downloaded = 0;
  const controller = createController({ ...h, uid: 502, run: async (cmd, args) => {
    if (cmd.endsWith('/plutil')) throw new Error('not configured');
    if (cmd.endsWith('/pgrep') || cmd.endsWith('/launchctl') && !loaded) throw Object.assign(new Error(), { code: 1 });
    assert.ok(args[0] !== 'kickstart'); return { stdout: '' };
  }, prepareUpdate: async ({ dataDir }) => {
    downloaded++;
    await atomicWrite(join(dataDir, 'kiro-cli/install-local/kiro-cli'), 'fixture');
    return { version: '4.3.2', directory: 'install-local', executable: 'kiro-cli' };
  } });
  await atomicWrite(join(h.root, 'work/data/kiro-cli/install-old/kiro-cli'), 'fixture');
  await atomicWrite(join(h.root, 'work/data/kiro-cli/current.json'), JSON.stringify({ version: '4.3.1', directory: 'install-old', executable: 'kiro-cli' }));
  assert.equal((await controller('runtime')).kiroVersion, '4.3.1');
  await controller('updateKiro');
  assert.equal((await controller('runtime')).kiroVersion, '4.3.2');
  await assert.rejects(controller('start'), /launchd/);
  loaded = true;
  await assert.rejects(controller('updateKiro'), /launchd/);
  assert.equal(downloaded, 1);
});
