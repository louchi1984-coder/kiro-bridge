import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { access } from 'node:fs/promises';
import { createFileVault } from './file-vault.js';
import { createWindowsCredentials } from '../windows/credentials.js';

const stateKeys = ['api.codewhisperer.profile', 'telemetry-cognito-credentials', 'telemetry-cognito-identity-id', 'telemetryClientId'];
const vaultService = 'local.kirobridge.accounts';
function pipe(command, args, input, keychainService) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', failed = false;
    const fail = message => { if (!failed) { failed = true; reject(new Error(message ?? '凭据存储操作失败；未输出凭据，请检查钥匙串授权及磁盘权限。')); } };
    const timer = setTimeout(() => { child.kill(); fail(keychainService ? `等待钥匙串授权超过 60 秒，操作已停止。项目：${keychainService}。` : undefined); }, 60000);
    child.on('error', () => { clearTimeout(timer); fail(); });
    child.stdout.on('data', data => { stdout += data; if (stdout.length > 4 * 1024 * 1024) { child.kill(); fail(); } });
    child.stderr.on('data', () => {}); child.stdin.on('error', () => fail());
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) {
        // The native helper exits nonzero on errors. Preserve only its numeric OSStatus,
        // never its raw output (which can contain credential payloads).
        let status;
        if (keychainService) { try { const reply = JSON.parse(stdout); if (reply.ok === false && Number.isInteger(reply.code)) status = reply.code; } catch {} }
        fail(status === undefined ? undefined : `钥匙串操作未完成（系统代码 ${status}，项目：${keychainService}）。`);
      } else if (!failed) resolve(stdout);
    });
    child.stdin.end(input);
  });
}
export function createCredentials(options) {
  if ((options.platform ?? process.platform) === 'win32') return createWindowsCredentials(options);
  const { root, dataDir = join(root, 'work/data'), home, authHome = async () => home, keychain: keychainOverride, storage = async () => 'keychain' } = options;
  const binary = join(root, 'work/desktop-build/KiroBridgeCredentials');
  const files = createFileVault(join(dataDir, 'account-credentials'));
  async function useFiles() {
    const mode = await storage();
    if (!['file', 'keychain'].includes(mode)) throw new Error('账号存储方式无效，未访问凭据。');
    return mode === 'file';
  }
  const keychain = keychainOverride ?? (async (operation, service, account, data) => {
    const reply = JSON.parse(await pipe(binary, [], JSON.stringify({ operation, service, account, data }), service));
    if (!reply.ok) throw new Error('钥匙串操作失败。');
    return reply.data;
  });
  async function sql(query) {
    const db = join(await authHome(), 'Library/Application Support/kiro-cli/data.sqlite3');
    await access(db); return pipe('/usr/bin/sqlite3', ['-json', db], '.timeout 5000\n' + query);
  }
  const states = stateKeys.map(key => `'${key}'`).join(',');
  return {
    async acquireLock(path) {
      return new Promise((resolve, reject) => {
        const child = spawn(binary, ['--lock', path], { stdio: ['pipe', 'pipe', 'ignore'] });
        child.on('error', () => reject(new Error('账号锁不可用，请重新构建 App。')));
        child.stdin.on('error', () => {});
        let output = '';
        child.stdout.on('data', chunk => {
          output += chunk;
          if (output === 'ready\n') resolve(() => new Promise(done => { child.once('close', done); child.stdin.end(); }));
          if (output === 'busy\n') reject(new Error('另一个账号操作正在进行；登录可在终端按 Control-C 取消。'));
        });
        child.on('close', () => { if (!output) reject(new Error('账号锁不可用。')); });
      });
    },
    async isLocked(path) {
      try { const release = await this.acquireLock(path); await release(); return false; }
      catch (error) { if (error.message.startsWith('另一个')) return true; throw error; }
    },
    async capture() {
      const rows = async (table, where) => JSON.parse(await sql(`SELECT key, hex(value) AS value, typeof(value) AS type FROM ${table} WHERE ${where};`) || '[]');
      const auth = await rows('auth_kv', "key LIKE 'kirocli:%'");
      const state = await rows('state', `key IN (${states})`);
      if ([...auth, ...state].some(row => !['text', 'blob'].includes(row.type))) throw new Error('当前 Kiro 凭据存储格式尚不支持，未修改登录。');
      // Current Kiro CLI stores authentication in auth_kv. Its legacy log messages
      // still say "keychain"; do not read unrelated macOS Kiro password items.
      return { version: 2, auth, state };
    },
    async restore(snapshot) {
      // Older Bridge snapshots already contain the SQLite rows. Leave their
      // redundant Keychain copies untouched rather than triggering foreign ACLs.
      if (![1, 2].includes(snapshot?.version) || !Array.isArray(snapshot.auth) || !Array.isArray(snapshot.state)) throw new Error('账号凭据格式无效。');
      const inserts = (table, rows, validKey) => rows.map(row => {
        if (!validKey(row.key) || !/^(?:[0-9A-Fa-f]{2})*$/.test(row.value) || !['text', 'blob'].includes(row.type)) throw new Error('账号凭据字段无效。');
        const key = Buffer.from(row.key).toString('hex'), value = `X'${row.value}'`;
        return `INSERT INTO ${table}(key,value) VALUES(CAST(X'${key}' AS TEXT),${row.type === 'text' ? `CAST(${value} AS TEXT)` : value});`;
      }).join('\n');
      const authSql = inserts('auth_kv', snapshot.auth, key => typeof key === 'string' && key.startsWith('kirocli:'));
      const restoredState = [...snapshot.state];
      const social = snapshot.auth.find(row => row.key === 'kirocli:social:token');
      // Social CLI requests require this state entry in addition to token.profile_arn.
      // Repair older imports during restore; leave captured profiles unchanged.
      if (social && !restoredState.some(row => row.key === 'api.codewhisperer.profile')) {
        let token;
        try { token = JSON.parse(Buffer.from(social.value, 'hex').toString()); }
        catch { throw new Error('社交账号凭据格式无效。'); }
        if (typeof token?.profile_arn !== 'string' || !token.profile_arn.trim()) throw new Error('社交账号缺少 profileArn，请重新导入。');
        restoredState.push({ key: 'api.codewhisperer.profile', type: 'text',
          value: Buffer.from(JSON.stringify({ arn: token.profile_arn, profile_name: '' })).toString('hex') });
      }
      const query = `BEGIN IMMEDIATE; DELETE FROM auth_kv WHERE key LIKE 'kirocli:%'; DELETE FROM state WHERE key IN (${states});\n` + authSql + inserts('state', restoredState, key => stateKeys.includes(key)) + '\nCOMMIT;';
      await sql(query);
    },
    async clear() { await this.restore({ version: 2, auth: [], state: [] }); },
    async put(id, value) {
      if (await useFiles()) return files.put(id, value);
      await keychain('write', vaultService, id, Buffer.from(JSON.stringify(value)).toString('base64'));
    },
    async get(id) {
      if (await useFiles()) return files.get(id);
      const rows = await keychain('read', vaultService, id);
      if (rows.length !== 1) throw new Error('未找到已保存的登录，请重新添加账号。');
      return JSON.parse(Buffer.from(rows[0].data, 'base64').toString());
    },
    async remove(id) {
      if (await useFiles()) return files.remove(id);
      await keychain('delete', vaultService, id);
    }
  };
}
