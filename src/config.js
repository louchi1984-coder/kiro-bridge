import { readFile, mkdir, writeFile, stat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { kiroRuntime } from './kiro/runtime.js';
import { kiroAuthEnvironment } from './kiro/auth-home.js';
import { resolveAccount } from './kiro/account-home.js';
import { proxySettings } from './kiro/proxy.js';
import { createPrivateFiles } from './windows/private-files.js';
export async function loadConfig(env = process.env, { platform = process.platform, privateFiles = createPrivateFiles() } = {}) {
  const dataDir = resolve(env.KB_DATA_DIR ?? 'work/data'); await mkdir(dataDir, { recursive: true, mode: 0o700 });
  if (platform === 'win32') await privateFiles.protect(dataDir);
  try { if (JSON.parse(await readFile(join(dataDir, 'accounts.json'), 'utf8')).pending) throw new Error('Kiro account operation is unfinished; complete login or restore the previous account in Kiro Bridge.'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const path = join(dataDir, 'config.json'); let saved;
  try { const info = await stat(path); if (platform === 'win32') await privateFiles.check(path); saved = JSON.parse(await readFile(path, 'utf8')); if (platform !== 'win32' && info.mode & 0o077) throw new Error('config.json permissions must be 600'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; saved = { apiKey: randomBytes(32).toString('hex') }; await writeFile(path, JSON.stringify(saved, null, 2), { mode: 0o600, flag: 'wx' }); if (platform === 'win32') await privateFiles.protect(path); }
  const port = Number(env.KB_PORT ?? 47810);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('KB_PORT must be a valid port');
  const apiKey = env.KB_API_KEY ?? saved.apiKey; if (typeof apiKey !== 'string' || !apiKey) throw new Error('API key required');
  const maxProcesses = null; // Ignore legacy limits.
  const resolveProxy = () => proxySettings(env);
  const runtime = await kiroRuntime(dataDir, env);
  const kiroEnv = kiroAuthEnvironment(dataDir, saved, { ...env, ...await resolveProxy(), KIRO_NO_AUTO_UPDATE: '1' });
  const accountDirectory = saved.perAccountAuth ? {
    resolve: id => resolveAccount(dataDir, id),
    list: async () => (JSON.parse(await readFile(join(dataDir, 'accounts.json'), 'utf8')).accounts ?? []).filter(a => a.loginState === 'ready').map(a => a.id)
  } : undefined;
  if (accountDirectory) await accountDirectory.resolve();
  const sessionRetentionDays = saved.sessionRetentionDays ?? 14;
  if (!Number.isFinite(sessionRetentionDays) || sessionRetentionDays < 0) throw new Error('sessionRetentionDays must be 0 (disabled) or a positive number of days');
  const noProgressTimeout = (saved.noProgressTimeoutSec ?? 600) * 1000;
  if (!Number.isFinite(noProgressTimeout) || noProgressTimeout < 0) throw new Error('noProgressTimeoutSec must be 0 (disabled) or a positive number of seconds');
  return { port, apiKey, dataDir, kiroEnv, resolveProxy, sessionRetentionDays, noProgressTimeout, kiroRuntime: runtime, accountDirectory, accountId: saved.activeAccount ?? saved.kiroAccountId, defaultModel: env.KB_MODEL, command: runtime.command, maxProcesses, promptTimeout: 120000 };
}
