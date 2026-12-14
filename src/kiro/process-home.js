import { mkdir, mkdtemp, writeFile, symlink, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';

// Claude owns instructions and tools. Share only native session persistence;
// Kiro settings and user resources must not leak into bridge conversations.
export async function createProcessHome(dataDir, env, { krsEndpoint, cpsEndpoint, platform = process.platform } = {}) {
  const source = resolve(env.KIRO_HOME ?? join(env.HOME ?? homedir(), '.kiro'));
  const root = join(dataDir, 'runtime');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const path = await mkdtemp(join(root, 'kiro-'));
  const remove = () => rm(path, { recursive: true, force: true });
  try {
    // Native session persistence must outlive this process, including first use.
    await mkdir(join(source, 'sessions'), { recursive: true, mode: 0o700 });
    await symlink(join(source, 'sessions'), join(path, 'sessions'), platform === 'win32' ? 'junction' : undefined);
    await mkdir(join(path, 'settings'), { mode: 0o700 });
    await writeFile(join(path, 'settings/cli.json'), JSON.stringify({ 'chat.disableInheritingDefaultResources': true, ...(krsEndpoint ? { 'api.krs.service': krsEndpoint } : {}), ...(cpsEndpoint ? { 'api.cps.service': cpsEndpoint } : {}) }), { mode: 0o600 });
    return { path, remove };
  } catch (error) { await remove(); throw error; }
}
