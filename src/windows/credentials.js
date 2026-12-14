import { spawn } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createFileVault } from '../desktop/file-vault.js';
import { createPrivateFiles } from './private-files.js';

const stateKeys = ['api.codewhisperer.profile', 'telemetry-cognito-credentials', 'telemetry-cognito-identity-id', 'telemetryClientId'];
const lockScript = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
try {
  $request = [Console]::In.ReadLine() | ConvertFrom-Json
  try { $file = [IO.File]::Open($request.path, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None) }
  catch [IO.IOException] { [Console]::Out.WriteLine('busy'); exit 3 }
  try { [Console]::Out.WriteLine('ready'); [Console]::Out.Flush(); [Console]::In.ReadToEnd() | Out-Null }
  finally { $file.Dispose() }
} catch { exit 1 }
`;

export function createWindowsCredentials({ root, dataDir = join(root, 'work/data'), dbPath, env = process.env, storage = async () => 'file', launch = spawn, privateFiles = createPrivateFiles(), sqlite = () => import('node:sqlite') }) {
  const files = createFileVault(join(dataDir, 'account-credentials'), { platform: 'win32', privateFiles });
  async function useFiles() { if (await storage() !== 'file') throw new Error('Windows 版使用本机私有凭据文件，请先迁移账号存储。'); }
  async function sql(query, readOnly = false) {
    const path = typeof dbPath === 'function' ? await dbPath() : dbPath ?? (env.KIRO_DATA_DIR && join(env.KIRO_DATA_DIR, 'data.sqlite3'));
    if (!path) throw new Error('尚未配置 Windows Kiro CLI 登录数据库路径。');
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('Kiro 登录数据库不能是链接。');
    const { DatabaseSync } = await sqlite(), db = new DatabaseSync(path, { readOnly });
    try { db.exec('PRAGMA busy_timeout=5000;'); return readOnly ? db.prepare(query).all() : db.exec(query); }
    finally { db.close(); }
  }
  function nativeLock(path) {
    return new Promise((resolve, reject) => {
      const child = launch('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(lockScript, 'utf16le').toString('base64')], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
      let output = '', ready = false, closed = false, settled = false;
      const fail = message => { if (!settled) { settled = true; reject(new Error(message ?? '账号锁不可用，请检查本机文件权限。')); } };
      const timer = setTimeout(() => { child.kill(); fail(); }, 15000);
      child.on('error', () => { clearTimeout(timer); fail(); });
      child.stdin.on('error', () => fail());
      child.stdout.on('data', chunk => {
        output += chunk;
        const reply = output.replaceAll('\r', '');
        if (reply === 'ready\n' && !ready) {
          clearTimeout(timer); ready = true; settled = true;
          resolve(() => new Promise(done => { if (closed) return done(); child.once('close', done); child.stdin.end(); }));
        } else if (reply === 'busy\n') { clearTimeout(timer); fail('另一个账号操作正在进行；请等待该操作结束。'); child.stdin.end(); }
        else if (output.length > 1024) { child.kill(); fail(); }
      });
      child.on('close', () => { closed = true; clearTimeout(timer); if (!ready) fail(); });
      child.stdin.write(JSON.stringify({ path }) + '\n');
    });
  }
  return {
    async acquireLock(path) { await privateFiles.directory(dirname(path)); return nativeLock(path); },
    async isLocked(path) { try { const release = await nativeLock(path); await release(); return false; } catch (error) { if (error.message.startsWith('另一个')) return true; throw error; } },
    async capture() {
      const rows = (table, where) => sql(`SELECT key, hex(value) AS value, typeof(value) AS type FROM ${table} WHERE ${where};`, true);
      const auth = await rows('auth_kv', "key LIKE 'kirocli:%'"), state = await rows('state', `key IN (${stateKeys.map(key => `'${key}'`).join(',')})`);
      if ([...auth, ...state].some(row => !['text', 'blob'].includes(row.type))) throw new Error('当前 Kiro 凭据存储格式尚不支持，未修改登录。');
      return { version: 2, auth: auth.map(row => ({ ...row })), state: state.map(row => ({ ...row })) };
    },
    async restore(snapshot) {
      if (![1, 2].includes(snapshot?.version) || !Array.isArray(snapshot.auth) || !Array.isArray(snapshot.state)) throw new Error('账号凭据格式无效。');
      const inserts = (table, rows, validKey) => rows.map(row => {
        if (!validKey(row.key) || !/^(?:[0-9A-Fa-f]{2})*$/.test(row.value) || !['text', 'blob'].includes(row.type)) throw new Error('账号凭据字段无效。');
        const key = Buffer.from(row.key).toString('hex'), value = `X'${row.value}'`;
        return `INSERT INTO ${table}(key,value) VALUES(CAST(X'${key}' AS TEXT),${row.type === 'text' ? `CAST(${value} AS TEXT)` : value});`;
      }).join('\n');
      const authSql = inserts('auth_kv', snapshot.auth, key => typeof key === 'string' && key.startsWith('kirocli:'));
      const state = [...snapshot.state], social = snapshot.auth.find(row => row.key === 'kirocli:social:token');
      if (social && !state.some(row => row.key === 'api.codewhisperer.profile')) {
        let token; try { token = JSON.parse(Buffer.from(social.value, 'hex').toString()); } catch { throw new Error('社交账号凭据格式无效。'); }
        if (typeof token?.profile_arn !== 'string' || !token.profile_arn.trim()) throw new Error('社交账号缺少 profileArn，请重新导入。');
        state.push({ key: 'api.codewhisperer.profile', type: 'text', value: Buffer.from(JSON.stringify({ arn: token.profile_arn, profile_name: '' })).toString('hex') });
      }
      await sql(`BEGIN IMMEDIATE; DELETE FROM auth_kv WHERE key LIKE 'kirocli:%'; DELETE FROM state WHERE key IN (${stateKeys.map(key => `'${key}'`).join(',')});\n${authSql}${inserts('state', state, key => stateKeys.includes(key))}\nCOMMIT;`);
    },
    async clear() { await this.restore({ version: 2, auth: [], state: [] }); },
    async put(id, value) { await useFiles(); return files.put(id, value); },
    async get(id) { await useFiles(); return files.get(id); },
    async remove(id) { await useFiles(); return files.remove(id); }
  };
}
