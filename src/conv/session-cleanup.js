import { readdir, readFile, stat, unlink } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { log } from '../log.js';

// Claude Desktop keeps the authoritative history, so bridge-created Kiro sessions are a cache.
// Only sessions the bridge itself created are touched: their first prompt starts with the bridge's system tag,
// or their working directory is the bridge workspace. The user's own Kiro chats are never matched.
const bridgeTitle = '<claude_code_system>';

async function files(dir) {
  const out = [];
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return out; throw error; }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await files(path));
    else out.push(path);
  }
  return out;
}

async function remove(path) { await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; }); }

export async function cleanupSessions({ kiroHome, dataDir, retentionDays, keep = new Set(), now = Date.now(), dryRun = false }) {
  const result = { checkpoints: 0, sessions: 0, bytes: 0, kept: 0, dryRun };
  if (!(retentionDays > 0)) return result;
  const cutoff = now - retentionDays * 86400000;
  const workspace = resolve(dataDir, 'workspace');

  // Stale checkpoints first, so the sessions they point at become unreferenced.
  const referenced = new Set(keep);
  for (const path of await files(join(dataDir, 'sessions'))) {
    if (!path.endsWith('.json')) continue;
    const info = await stat(path);
    if (info.mtimeMs < cutoff) { result.checkpoints++; if (!dryRun) await remove(path); continue; }
    try { const id = JSON.parse(await readFile(path, 'utf8')).sessionId; if (typeof id === 'string') referenced.add(id); } catch {}
  }

  const dir = join(kiroHome, 'sessions', 'cli');
  let names;
  try { names = await readdir(dir); }
  catch (error) { if (error.code === 'ENOENT') return result; throw error; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -5), path = join(dir, name);
    const info = await stat(path);
    if (info.mtimeMs >= cutoff) continue;
    if (referenced.has(id)) { result.kept++; continue; }
    let meta;
    try { meta = JSON.parse(await readFile(path, 'utf8')); } catch { continue; }
    const cwd = typeof meta.cwd === 'string' ? resolve(meta.cwd) : '';
    const ours = meta.title === bridgeTitle || cwd === workspace || cwd.startsWith(workspace + sep);
    if (!ours) continue;
    for (const file of [path, join(dir, `${id}.jsonl`), join(dir, `${id}.lock`)]) {
      try { result.bytes += (await stat(file)).size; } catch { continue; }
      if (!dryRun) await remove(file);
    }
    result.sessions++;
  }
  return result;
}

export function startSessionCleanup({ config, kiroHome, manager, intervalMs = 6 * 3600000, delayMs = 60000 }) {
  if (!(config.sessionRetentionDays > 0)) return { stop() {} };
  const run = async () => {
    try {
      const keep = new Set([...manager.entries.values()].map(item => item.sessionId).filter(Boolean));
      const homes = [];
      if (config.accountDirectory) {
        for (const id of await config.accountDirectory.list()) {
          const account = await config.accountDirectory.resolve(id);
          if (account.id === id) homes.push(join(account.home, '.kiro'));
        }
      } else homes.push(kiroHome);
      for (const home of homes) {
        const result = await cleanupSessions({ kiroHome: home, dataDir: config.dataDir, retentionDays: config.sessionRetentionDays, keep });
        log('session_cleanup', result);
      }
    } catch (error) { log('session_cleanup_failed', { code: error.code }); }
  };
  const first = setTimeout(run, delayMs), timer = setInterval(run, intervalMs);
  first.unref(); timer.unref();
  return { stop() { clearTimeout(first); clearInterval(timer); } };
}
