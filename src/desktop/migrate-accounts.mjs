// Explicit migration entry point. Does not stop/restart services or send model prompts.
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createCredentials } from './credentials.js';
import { readObject } from './profiles.js';
import { createAccountHomes, migrateAccountHomes } from '../kiro/account-home.js';
import { checkKiroRuntime, kiroRuntime } from '../kiro/runtime.js';

export async function migrateSavedAccounts({ root, dataDir, env = process.env }) {
  const config = await readObject(join(dataDir, 'config.json'));
  if (!config.isolatedKiroAuth) throw new Error('先完成 Bridge 与本机登录的隔离，再迁移每账号目录。');
  if (config.accountStorage !== 'file') throw new Error('此迁移使用现有的私有凭据文件，未读取钥匙串。');
  const home = join(dataDir, 'kiro-auth-home');
  const credentials = createCredentials({ root, dataDir, home, storage: async () => 'file' });
  const release = await credentials.acquireLock(join(dataDir, 'accounts.lock'));
  try {
    const runtime = await checkKiroRuntime(await kiroRuntime(dataDir, env), env);
    const homes = createAccountHomes({ root, dataDir, environment: async () => ({ ...env, KB_KIRO_COMMAND: runtime.command, KIRO_NO_AUTO_UPDATE: '1' }) });
    // The active private database may contain tokens refreshed since the saved snapshot.
    const currentSnapshot = config.perAccountAuth ? undefined : await credentials.capture();
    return await migrateAccountHomes({ dataDir, homes, credentials, currentSnapshot, sourceSessions: join(home, '.kiro/sessions') });
  } finally { await release(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.env.KB_LIVE !== '1' || !process.env.KB_DATA_DIR) throw new Error('需明确批准迁移，并设置 KB_LIVE=1 和 KB_DATA_DIR。');
  const root = resolve(import.meta.dirname, '../..'), dataDir = resolve(process.env.KB_DATA_DIR);
  try {
    const result = await migrateSavedAccounts({ root, dataDir });
    console.log(JSON.stringify({ enabled: result.enabled, backup: result.backup, accounts: result.accounts.map(a => ({ id: a.id, loginState: a.loginState, loginError: a.loginError })) }, null, 2));
    if (!result.enabled) process.exitCode = 1;
  } catch { console.error('迁移未完成；未输出凭据。旧登录库及保存的凭据快照保留。'); process.exitCode = 1; }
}
