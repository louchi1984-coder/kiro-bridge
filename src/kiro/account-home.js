import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, lstat, chmod, rm, cp, readdir, copyFile, rename } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createCredentials } from '../desktop/credentials.js';
import { accountIdentity } from '../desktop/accounts.js';
import { readObject, atomicWrite } from '../desktop/profiles.js';
import { hash } from '../conv/replay.js';
import { accountHome, accountEnvironment, kiroDataDirectory } from './auth-home.js';
import { prepareWindowsProfile } from '../windows/private-files.js';
import { createPrivateFiles } from '../windows/private-files.js';
export { accountHome, accountEnvironment } from './auth-home.js';
export async function resolveAccount(dataDir, preferred, { platform = process.platform } = {}) {
  const config = await readObject(join(dataDir, 'config.json'));
  if (!config.perAccountAuth) return null;
  const state = await readObject(join(dataDir, 'accounts.json'));
  const usable = async id => {
    const account = state.accounts?.find(a => a.id === id && a.loginState === 'ready');
    if (!account || account.home !== accountHome(dataDir, id)) return;
    try { for (const path of [join(dataDir, 'accounts'), join(account.home, '..'), account.home]) { const s = await lstat(path); if (!s.isDirectory() || s.isSymbolicLink()) return; } await lstat(join(kiroDataDirectory(account.home, platform), 'data.sqlite3')); return account; } catch { return; }
  };
  const account = preferred && await usable(preferred) || await usable(config.activeAccount);
  if (!account) throw Object.assign(new Error('当前账号需要重新登录或导入。'), { status: 401, type: 'authentication_error', source: 'kiro_account' });
  return account;
}
function loginError(error) {
  const text = `${error.stderr ?? ''} ${error.stdout ?? ''}`;
  const reason = error.killed ? '身份查询超时' : error.code === 'ENOENT' ? '找不到 Kiro CLI' : /expir/i.test(text) ? '凭据已过期' : /unauth|not logged|invalid.*token/i.test(text) ? '未登录或凭据无效' : /connect|network|dispatch|dns/i.test(text) ? '认证服务连接失败' : 'CLI 未能确认登录';
  return new Error(`${reason}；请重新登录或导入。`);
}

export function createAccountHomes({ root, dataDir, environment, run = promisify(execFile), platform = process.platform, privateFiles = createPrivateFiles() }) {
  const base = join(resolve(dataDir), 'accounts');
  const home = id => accountHome(dataDir, id);
  const store = id => createCredentials({ root, home: home(id), dbPath: join(kiroDataDirectory(home(id), platform), 'data.sqlite3'), platform, privateFiles });
  async function safe(id, allowMissing = false) {
    for (const path of [base, join(home(id), '..'), home(id)]) {
      try { const info = await lstat(path); if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('账号目录不能是符号链接。'); }
      catch (error) { if (allowMissing && error.code === 'ENOENT') continue; throw error; }
    }
  }
  async function whoami(id) {
    const env = accountEnvironment(home(id), await environment(), platform);
    return run(env.KB_KIRO_COMMAND ?? 'kiro-cli-chat', ['whoami', '--format', 'json'], { env, timeout: 20000, maxBuffer: 1024 * 1024 });
  }
  async function check(account) {
    await safe(account.id);
    let observed;
    try { observed = accountIdentity(JSON.parse((await whoami(account.id)).stdout)); }
    catch (error) { throw loginError(error); }
    if (!observed || observed.email.toLowerCase() !== account.email.toLowerCase() || observed.provider !== account.provider) throw new Error('CLI 实际身份与导入账号不一致，未启用账号。');
    return { home: home(account.id), loginState: 'ready', loginError: undefined };
  }
  async function empty(id, retainFailure = false) {
    await safe(id, true); await mkdir(base, { recursive: true, mode: 0o700 });
    try { await mkdir(join(home(id), '..'), { mode: 0o700 }); }
    catch (error) { if (error.code === 'EEXIST') throw new Error('账号目录已存在，未覆盖。'); throw error; }
    try {
    await mkdir(home(id), { mode: 0o700 });
    if (process.platform === 'win32') await prepareWindowsProfile(home(id));
    if (platform === 'win32') await privateFiles.protect(home(id));
    try { await whoami(id); }
    catch (error) {
      let loggedOut; try { loggedOut = JSON.parse(error.stdout)?.account === null; } catch {}
      if (!loggedOut) throw loginError(error);
    }
    const db = join(kiroDataDirectory(home(id), platform), 'data.sqlite3');
    if (platform === 'win32') await privateFiles.protect(db); else await chmod(db, 0o600);
    await mkdir(join(home(id), '.kiro/sessions'), { recursive: true, mode: 0o700 });
    } catch (error) { if (!retainFailure) await rm(join(home(id), '..'), { recursive: true, force: true }); throw error; }
  }
  return {
    home, check,
    empty,
    async adopt(from, account) {
      await safe(from); await safe(account.id, true);
      try { await lstat(join(home(account.id), '..')); throw new Error('这个账号已存在，未覆盖原登录。'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      await rename(join(home(from), '..'), join(home(account.id), '..'));
      return { home: home(account.id), loginState: 'ready' };
    },
    async available(account) {
      if (account?.loginState !== 'ready' || account.home !== home(account.id)) return false;
      try { await safe(account.id); await lstat(join(kiroDataDirectory(home(account.id), platform), 'data.sqlite3')); return true; } catch { return false; }
    },
    async capture(id) { await safe(id); return store(id).capture(); },
    async restore(id, snapshot) { await safe(id); return store(id).restore(snapshot); },
    async create(account, snapshot, { retainFailure = false } = {}) {
      const id = account.id;
      await empty(id, retainFailure);
      try {
        // Let the installed CLI create its full schema; never launch chat to initialize auth.
        await store(id).restore(snapshot);
        return await check(account);
      } catch (error) {
        if (!retainFailure) await rm(join(home(id), '..'), { recursive: true, force: true });
        throw error;
      }
    },
    async remove(id) { await safe(id, true); await rm(join(home(id), '..'), { recursive: true, force: true }); }
  };
}

// Copy only this account's checkpoint-referenced native history. No shared symlink:
// removing one account must never delete another account's sessions.
async function copySessions(dataDir, id, source, destination) {
  if (!source) return;
  const dir = join(dataDir, 'sessions/accounts', hash(id));
  let names; try { names = await readdir(dir); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  const target = join(destination, '.kiro/sessions/cli'); await mkdir(target, { recursive: true, mode: 0o700 });
  for (const name of names.filter(n => n.endsWith('.json'))) {
    const record = await readObject(join(dir, name)), sid = record.sessionId;
    if (typeof sid !== 'string' || !/^[A-Za-z0-9_-]+$/.test(sid)) continue;
    for (const ext of ['json', 'jsonl']) {
      try { await copyFile(join(source, 'cli', `${sid}.${ext}`), join(target, `${sid}.${ext}`), 1); await chmod(join(target, `${sid}.${ext}`), 0o600); }
      catch (e) { if (!['ENOENT', 'EEXIST'].includes(e.code)) throw e; }
    }
  }
}

export async function migrateAccountHomes({ dataDir, homes, credentials, currentSnapshot, sourceSessions }) {
  const path = join(dataDir, 'accounts.json'), configPath = join(dataDir, 'config.json');
  const state = await readObject(path), config = await readObject(configPath);
  if (state.pending) throw new Error('请先完成账号操作再迁移。');
  const backup = join(dataDir, 'account-migration-backups', randomUUID()); await mkdir(backup, { recursive: true, mode: 0o700 });
  for (const name of ['accounts.json', 'config.json', 'account-credentials']) {
    try { await cp(join(dataDir, name), join(backup, name), { recursive: true, errorOnExist: true, force: false }); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  for (const account of state.accounts ?? []) {
    if (await homes.available(account)) continue;
    const id = account.id;
    try {
      let exists = false; try { await lstat(homes.home(id)); exists = true; } catch (e) { if (e.code !== 'ENOENT') throw e; }
      if (exists) Object.assign(account, await homes.check(account));
      else {
        const snapshot = id === config.kiroAccountId && currentSnapshot ? currentSnapshot : await credentials.get(id);
        Object.assign(account, await homes.create(account, snapshot, { retainFailure: true }));
      }
      await copySessions(dataDir, id, sourceSessions, homes.home(id));
    } catch (error) { account.home = homes.home(id); account.loginState = 'login_required'; account.loginError = error.message; }
    await atomicWrite(path, JSON.stringify(state, null, 2));
  }
  const current = state.accounts?.find(a => a.id === (config.activeAccount ?? config.kiroAccountId));
  if (current?.loginState === 'ready') await atomicWrite(configPath, JSON.stringify({ ...config, perAccountAuth: true, activeAccount: current.id, kiroAccountId: current.id }, null, 2));
  return { ...state, backup, enabled: current?.loginState === 'ready' };
}
