import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { createCredentials } from './credentials.js';
import { createFileVault } from './file-vault.js';
import { readObject, atomicWrite } from './profiles.js';

// Run only after the user approves plaintext local credential storage.
// Do not delete the original Keychain entries or change the active Kiro login.
export async function migrateAccountStorage({ dataDir, credentials, files }) {
  const release = await credentials.acquireLock(join(dataDir, 'accounts.lock'));
  try {
    const configPath = join(dataDir, 'config.json');
    const state = await readObject(join(dataDir, 'accounts.json'));
    if (state.pending) throw new Error('请先完成当前账号操作，未更改保存方式。');
    const config = await readObject(configPath);
    if (config.accountStorage === 'file') return { migrated: 0, alreadyEnabled: true };
    for (const account of state.accounts ?? []) {
      const snapshot = await credentials.get(account.id);
      await files.put(account.id, snapshot);
      if (JSON.stringify(await files.get(account.id)) !== JSON.stringify(snapshot)) throw new Error('迁移校验失败，未启用新保存方式。');
    }
    // Re-read so an unrelated settings change during a Keychain prompt is preserved.
    await atomicWrite(configPath, JSON.stringify({ ...await readObject(configPath), accountStorage: 'file' }, null, 2));
    return { migrated: state.accounts?.length ?? 0, alreadyEnabled: false };
  } finally { await release(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv[2] !== '--approved') throw new Error('需要用户明确批准迁移。');
  const root = resolve(process.argv[3] ?? '.'), dataDir = join(root, 'work/data');
  try {
    const result = await migrateAccountStorage({ dataDir, credentials: createCredentials({ root, home: homedir() }), files: createFileVault(join(dataDir, 'account-credentials')) });
    console.log(JSON.stringify({ ok: true, ...result }));
  } catch { console.log(JSON.stringify({ ok: false, message: '迁移未完成，未启用新保存方式；已复制的凭据只保留在私有目录。' })); process.exitCode = 1; }
}
