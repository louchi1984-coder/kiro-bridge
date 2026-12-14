import { createReadStream } from 'node:fs';
import { access, copyFile, lstat, mkdir, readdir, rename, rm, utimes } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { atomicWrite, readObject } from '../desktop/profiles.js';
import { createWindowsCredentials } from './credentials.js';
import { createPrivateFiles } from './private-files.js';
import { windowsDataDirectory } from './environment.js';

const excluded = new Set(['runtime', 'service.json', 'accounts.lock']);
const inside = (parent, file) => { const part = relative(parent, file); return !isAbsolute(part) && part !== '..' && !part.startsWith('..\\') && !part.startsWith('../'); };
const running = pid => { if (!Number.isInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } };
async function exists(path) { try { await access(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } }
async function digest(path) { const hash = createHash('sha256'); for await (const chunk of createReadStream(path)) hash.update(chunk); return hash.digest('hex'); }

async function copyData(source, target, top = true) {
  const entries = [];
  for (const item of await readdir(source, { withFileTypes: true })) {
    if (top && excluded.has(item.name)) continue;
    const from = join(source, item.name), to = join(target, item.name), info = await lstat(from);
    if (info.isSymbolicLink()) throw new Error('旧数据含目录链接，未迁移。');
    if (info.isDirectory()) {
      await mkdir(to, { mode: 0o700 });
      for (const file of await copyData(from, to, false)) entries.push(join(item.name, file));
    } else if (info.isFile()) {
      await copyFile(from, to, 1);
      if (await digest(from) !== await digest(to)) throw new Error('数据复制校验失败，原数据未更改。');
      await utimes(to, info.atime, info.mtime); entries.push(item.name);
    } else throw new Error('旧数据含不支持的文件，未迁移。');
  }
  return entries;
}

function relocate(value, source, target) {
  return typeof value === 'string' && isAbsolute(value) && inside(source, value) ? join(target, relative(source, value)) : value;
}

async function relocateMetadata(stage, source, target, files) {
  const path = join(stage, 'accounts.json'), state = await readObject(path);
  if (state.accounts) {
    for (const account of state.accounts) {
      if (account.home && !inside(source, account.home)) throw new Error('账号目录不在旧数据目录内，未迁移。');
      if (account.home) account.home = relocate(account.home, source, target);
    }
    await atomicWrite(path, JSON.stringify(state, null, 2));
  }
  for (const file of files) {
    if (!file.endsWith('.json') || !file.split(/[\\/]/).join('/').includes('/.kiro/sessions/cli/')) continue;
    let record; try { record = await readObject(join(stage, file)); } catch { continue; }
    const cwd = relocate(record.cwd, source, target);
    if (cwd !== record.cwd) await atomicWrite(join(stage, file), JSON.stringify({ ...record, cwd }));
  }
}

// Explicit migration only. The source and a verified backup remain untouched.
export async function migrateWindowsData({ root, home = homedir(), env = process.env, privateFiles = createPrivateFiles(), processRunning = running, acquireLock } = {}) {
  const source = resolve(root, 'work/data'), target = windowsDataDirectory(home, env);
  if (source === target || inside(source, target) || inside(target, source)) throw new Error('迁移源和目标不能相同或互相包含。');
  if (!await exists(join(source, 'config.json'))) throw new Error('没有找到旧版 Bridge 数据，未迁移。');
  const info = await lstat(source); if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('旧数据目录不能是链接。');
  if (await exists(target)) throw new Error('固定数据目录已存在，未覆盖或合并其中的数据。');
  if ((await readObject(join(source, 'accounts.json'))).pending) throw new Error('请先完成账号操作，未迁移。');
  const requireStopped = async () => {
    const service = await readObject(join(source, 'service.json'));
    for (const pid of [service.pid, service.supervisorPid]) if (await processRunning(pid)) throw new Error('桥接或守护进程仍在运行，请先停止服务再迁移。');
  };
  await requireStopped();
  const lock = acquireLock ?? (path => createWindowsCredentials({ root, dataDir: source, privateFiles }).acquireLock(path));
  const release = await lock(join(source, 'accounts.lock'));
  let stage, backup;
  try {
    await requireStopped();
    const id = randomUUID(), parent = dirname(target);
    backup = join(parent, 'migration-backups', id); await privateFiles.directory(backup);
    await copyData(source, backup);
    stage = join(parent, `data-migration-${id}`); await privateFiles.directory(stage);
    const files = await copyData(backup, stage);
    await relocateMetadata(stage, source, target, files);
    await atomicWrite(join(stage, 'data-migration.json'), JSON.stringify({ version: 1, source, target, backup, migratedAt: new Date().toISOString() }, null, 2));
    await requireStopped();
    if (await exists(target)) throw new Error('固定数据目录刚被其他进程创建，未覆盖。');
    await rename(stage, target); stage = undefined;
    return { source, target, backup, files: files.length, rollbackDataDir: source };
  } finally {
    if (stage) await rm(stage, { recursive: true, force: true });
    await release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.platform !== 'win32') throw new Error('此迁移入口仅用于 Windows。');
    if (process.argv[2] !== '--approved' || !process.argv[3]) throw new Error('请先取得用户对停止服务和复制账号数据的明确批准，再指定旧应用根目录。');
    console.log(JSON.stringify({ ok: true, ...await migrateWindowsData({ root: resolve(process.argv[3]) }) }));
  } catch (error) { console.log(JSON.stringify({ ok: false, error: error.message })); process.exitCode = 1; }
}
