import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readFile, symlink, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createCredentials } from '../src/desktop/credentials.js';
import { createPrivateFiles, windowsScript, prepareWindowsProfile } from '../src/windows/private-files.js';
import { loadConfig } from '../src/config.js';
import { accountEnvironment, accountHome, kiroDataDirectory } from '../src/kiro/auth-home.js';
import { createAccountHomes, resolveAccount } from '../src/kiro/account-home.js';
import { atomicWrite } from '../src/desktop/profiles.js';

const id = 'a'.repeat(24);
test('fresh Windows profile roots exist before the native CLI is started', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-win-profile-')); t.after(() => rm(dir, { recursive: true, force: true }));
  await prepareWindowsProfile(dir);
  for (const name of ['.kiro', 'AppData/Local', 'AppData/Roaming']) assert.ok((await stat(join(dir, name))).isDirectory());
});
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'kb-win-credentials-')); t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, 'work/data'); await mkdir(dataDir, { recursive: true });
  const calls = [], privateFiles = { protect: async path => calls.push(['protect', path]), check: async path => calls.push(['check', path]), directory: async path => { await mkdir(path, { recursive: true }); calls.push(['directory', path]); } };
  return { root, dataDir, calls, privateFiles };
}
test('Windows credentials default to private files and never load SQLite or call Keychain for saved accounts', async t => {
  const h = await fixture(t), snapshot = { version: 2, auth: [], state: [] };
  const credentials = createCredentials({ ...h, platform: 'win32', sqlite: () => assert.fail('SQLite must be lazy'), keychain: () => assert.fail('no Keychain') });
  await credentials.put(id, snapshot); assert.deepEqual(await credentials.get(id), snapshot);
  const path = join(h.dataDir, 'account-credentials', `${id}.json`);
  assert.ok(h.calls.some(c => c[0] === 'protect' && c[1] === path));
  assert.ok(h.calls.some(c => c[0] === 'check' && c[1] === path));
  await assert.rejects(credentials.get('../escape'), /标识/);
  await credentials.remove(id); await assert.rejects(credentials.get(id), /无法读取/);
});
test('Windows private file access does not use the POSIX getuid API', async t => {
  const h = await fixture(t), credentials = createCredentials({ ...h, platform: 'win32' }), getuid = process.getuid;
  try { process.getuid = undefined; await credentials.put(id, { test: true }); assert.deepEqual(await credentials.get(id), { test: true }); }
  finally { process.getuid = getuid; }
});
test('Windows file access fails closed when DACL check fails and rejects symbolic links', async t => {
  const h = await fixture(t), credentials = createCredentials({ ...h, platform: 'win32' });
  await credentials.put(id, {});
  h.privateFiles.check = async () => { throw new Error('foreign principal'); };
  await assert.rejects(credentials.get(id), /无法读取/);
  const file = join(h.dataDir, 'account-credentials', `${'b'.repeat(24)}.json`);
  await symlink(join(h.dataDir, 'account-credentials', `${id}.json`), file);
  await assert.rejects(credentials.get('b'.repeat(24)), /无法读取/);
});
test('Windows SQLite capture and restore preserve text/blob types, profile repair, and unrelated rows', async t => {
  const h = await fixture(t), path = join(h.dataDir, 'test.sqlite3');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE auth_kv(key TEXT PRIMARY KEY,value); CREATE TABLE state(key TEXT PRIMARY KEY,value); INSERT INTO auth_kv VALUES('other','keep'); INSERT INTO state VALUES('setting','keep');"); db.close();
  let loads = 0;
  const credentials = createCredentials({ ...h, platform: 'win32', dbPath: async () => path, sqlite: async () => { loads++; return { DatabaseSync }; } });
  assert.equal(loads, 0);
  const token = { profile_arn: 'arn:test:profile', access_token: 'test-only' };
  await credentials.restore({ version: 2, auth: [{ key: 'kirocli:social:token', type: 'text', value: Buffer.from(JSON.stringify(token)).toString('hex') }, { key: 'kirocli:odic:device-registration', type: 'blob', value: '0001FF' }], state: [] });
  const snapshot = await credentials.capture();
  assert.equal(snapshot.version, 2); assert.equal(snapshot.auth.length, 2);
  assert.deepEqual(snapshot.auth.find(r => r.key.endsWith('device-registration')), { key: 'kirocli:odic:device-registration', value: '0001FF', type: 'blob' });
  assert.deepEqual(JSON.parse(Buffer.from(snapshot.state[0].value, 'hex').toString()), { arn: token.profile_arn, profile_name: '' });
  await assert.rejects(credentials.restore({ version: 2, auth: [{ key: 'other', type: 'text', value: '' }], state: [] }), /字段/);
  await assert.rejects(credentials.restore({ version: 2, auth: [{ key: 'kirocli:bad', type: 'text', value: 'not hex' }], state: [] }), /字段/);
  await assert.rejects(credentials.restore({ version: 2, auth: [{ key: 'kirocli:social:token', type: 'text', value: Buffer.from('{}').toString('hex') }], state: [] }), /profileArn/);
  assert.deepEqual(await credentials.capture(), snapshot, 'invalid snapshots must not touch the database');
  await credentials.clear(); assert.deepEqual(await credentials.capture(), { version: 2, auth: [], state: [] });
  const unchanged = new DatabaseSync(path); assert.equal(unchanged.prepare("SELECT value FROM auth_kv WHERE key='other'").get().value, 'keep'); assert.equal(unchanged.prepare("SELECT value FROM state WHERE key='setting'").get().value, 'keep'); unchanged.close();
});
test('Windows SQLite requires an explicit known database directory', async t => {
  const h = await fixture(t);
  await assert.rejects(createCredentials({ ...h, platform: 'win32', env: {} }).capture(), /尚未配置/);
});

function lockLauncher(reply) {
  const calls = [];
  return { calls, launch(command, args, options) {
    const child = new EventEmitter(); child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.kill = () => child.emit('close', 1);
    const call = { command, args, options, stdin: '' }; calls.push(call);
    child.stdin.on('data', c => { call.stdin += c; });
    child.stdin.on('finish', () => queueMicrotask(() => child.emit('close', reply === 'busy' ? 3 : 0)));
    queueMicrotask(() => child.stdout.write(reply + '\r\n'));
    return child;
  } };
}
test('Windows lock is held until release and sends paths through stdin', async t => {
  const h = await fixture(t), fake = lockLauncher('ready'), credentials = createCredentials({ ...h, ...fake, platform: 'win32' }), path = join(h.dataDir, 'accounts.lock');
  const release = await credentials.acquireLock(path);
  assert.ok(h.calls.some(call => call[0] === 'directory' && call[1] === h.dataDir), 'write lock acquisition retains directory protection');
  assert.equal(fake.calls.length, 1); assert.equal(fake.calls[0].command, 'powershell.exe');
  assert.equal(JSON.parse(fake.calls[0].stdin).path, path);
  assert.ok(!fake.calls[0].args.join(' ').includes(path)); assert.equal(fake.calls[0].options.windowsHide, true);
  assert.match(Buffer.from(fake.calls[0].args.at(-1), 'base64').toString('utf16le'), /\[IO.FileShare\]::None/);
  await release(); assert.equal(await credentials.isLocked(path), false);
  const busy = createCredentials({ ...h, ...lockLauncher('busy'), platform: 'win32' }); assert.equal(await busy.isLocked(path), true);
});
test('Windows readonly lock probes preserve busy results without rewriting directory ACLs', async t => {
  const h = await fixture(t), path = join(h.dataDir, 'accounts.lock');
  for (const reply of ['ready', 'busy']) {
    const fake = lockLauncher(reply), credentials = createCredentials({ ...h, ...fake, platform: 'win32' });
    assert.equal(await credentials.isLocked(path), reply === 'busy');
    assert.equal(fake.calls.length, 1); assert.equal(JSON.parse(fake.calls[0].stdin).path, path);
  }
  assert.deepEqual(h.calls, [], 'status probes must not protect or initialize the data directory');
});
test('private file DACL scripts identify the current SID and never interpolate the path into executable code', async () => {
  const calls = [], files = createPrivateFiles({ run: async (script, input) => { calls.push({ script, input }); return 'ok'; } });
  const path = 'C:\\Private\\account & test.json'; await files.protect(path); await files.check(path);
  assert.equal(calls[0].input.path, path); assert.equal(calls[0].input.protect, true); assert.equal(calls[1].input.protect, false);
  assert.match(calls[0].script, /WindowsIdentity.*GetCurrent/); assert.match(calls[0].script, /SetAccessRuleProtection\(\$true, \$false\)/); assert.match(calls[0].script, /foreign ACL/); assert.match(calls[0].script, /ReparsePoint/);
  assert.ok(!calls[0].script.includes(path));
  const failure = createPrivateFiles({ run: async () => '' }); await assert.rejects(failure.check(path), /权限/);
});
test('Windows config uses DACL checks instead of POSIX permission bits', async t => {
  const h = await fixture(t), env = { KB_DATA_DIR: h.dataDir, HTTPS_PROXY: 'http://127.0.0.1:7890' };
  let config = await loadConfig(env, { platform: 'win32', privateFiles: h.privateFiles });
  assert.equal(config.apiKey.length, 64);
  const path = join(h.dataDir, 'config.json'); assert.ok(h.calls.some(c => c[0] === 'protect' && c[1] === path));
  config = await loadConfig(env, { platform: 'win32', privateFiles: h.privateFiles });
  assert.ok(h.calls.some(c => c[0] === 'check' && c[1] === path));
  h.privateFiles.check = async () => { throw new Error('DACL denied'); };
  await assert.rejects(loadConfig(env, { platform: 'win32', privateFiles: h.privateFiles }), /DACL denied/);
  assert.equal(JSON.parse(await readFile(path)).apiKey, config.apiKey);
});
test('Windows account environment isolates all user data roots while preserving proxy settings', () => {
  const home = 'D:\\Bridge\\account-home';
  const env = accountEnvironment(home, { HOME: 'C:\\Users\\real', USERPROFILE: 'C:\\Users\\real', APPDATA: 'C:\\Users\\real\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\real\\AppData\\Local', HOMEDRIVE: 'C:', HOMEPATH: '\\Users\\real', HTTPS_PROXY: 'http://127.0.0.1:7890' }, 'win32');
  assert.equal(env.HOME, home); assert.equal(env.USERPROFILE, home); assert.equal(env.HOMEDRIVE, 'D:'); assert.equal(env.HOMEPATH, '\\Bridge\\account-home');
  assert.equal(env.APPDATA, join(home, 'AppData/Roaming')); assert.equal(env.LOCALAPPDATA, join(home, 'AppData/Local')); assert.equal(env.KIRO_DATA_DIR, kiroDataDirectory(home, 'win32')); assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.equal(kiroDataDirectory('/private/account', 'darwin'), join('/private/account', 'Library/Application Support/kiro-cli'));
});
test('Windows per-account homes use their chosen isolated database path for initialization, restore and identity', async t => {
  const h = await fixture(t), { DatabaseSync } = await import('node:sqlite'), observed = [];
  const account = { id, email: 'windows@example.test', provider: 'BuilderId' };
  const run = async (_command, args, { env }) => {
    observed.push(env); assert.deepEqual(args, ['whoami', '--format', 'json']);
    const path = join(env.KIRO_DATA_DIR, 'data.sqlite3'); await mkdir(join(path, '..'), { recursive: true });
    const db = new DatabaseSync(path); db.exec('CREATE TABLE IF NOT EXISTS auth_kv(key TEXT PRIMARY KEY,value); CREATE TABLE IF NOT EXISTS state(key TEXT PRIMARY KEY,value);');
    const row = db.prepare('SELECT value FROM auth_kv').get(); db.close();
    if (!row) throw Object.assign(new Error('not logged in'), { stdout: '{"account":null}' });
    return { stdout: row.value };
  };
  const homes = createAccountHomes({ ...h, platform: 'win32', environment: async () => ({ HOME: '/real-home', USERPROFILE: '/real-profile', APPDATA: '/real-roaming', LOCALAPPDATA: '/real-local' }), run });
  const result = await homes.create(account, { version: 2, auth: [{ key: 'kirocli:odic:token', type: 'text', value: Buffer.from(JSON.stringify({ email: account.email, accountType: account.provider })).toString('hex') }], state: [] });
  assert.equal(result.home, accountHome(h.dataDir, id)); assert.equal(result.loginState, 'ready'); assert.equal(observed.length, 2);
  for (const env of observed) { assert.equal(env.HOME, result.home); assert.equal(env.USERPROFILE, result.home); assert.equal(env.LOCALAPPDATA, join(result.home, 'AppData/Local')); }
  assert.equal((await homes.capture(id)).auth.length, 1);
  await atomicWrite(join(h.dataDir, 'accounts.json'), JSON.stringify({ accounts: [{ ...account, ...result }] }));
  await atomicWrite(join(h.dataDir, 'config.json'), JSON.stringify({ perAccountAuth: true, activeAccount: id }));
  assert.equal((await resolveAccount(h.dataDir, null, { platform: 'win32' })).id, id);
});
