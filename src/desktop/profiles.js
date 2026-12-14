// Desktop profile format adapted from CC Switch (MIT). See THIRD_PARTY_NOTICES.md.
import { readFile, writeFile, mkdir, rename, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { randomUUID } from 'node:crypto';
import { compatJson } from '../cc-switch/native.js';

export const PROFILE_ID = 'bb956b1f-e3ea-4ca3-baa2-8182b3147810';
const gatewayKeys = ['inferenceProvider', 'inferenceGatewayBaseUrl', 'inferenceGatewayApiKey', 'inferenceGatewayAuthScheme', 'inferenceModels', 'disableDeploymentModeChooser'];
export const profilePaths = (home, { platform = process.platform, env = process.env, exists = existsSync } = {}) => {
  const pathJoin = platform === 'win32' ? win32.join : join;
  const base = pathJoin(home, 'Library', 'Application Support');
  let normal = pathJoin(base, 'Claude'), threep = pathJoin(base, 'Claude-3p');
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || pathJoin(home, 'AppData', 'Local');
    const roaming = env.APPDATA || pathJoin(home, 'AppData', 'Roaming');
    const candidates = [pathJoin(local, 'Claude'), pathJoin(roaming, 'Claude'),
      ...['Claude_pzs8sxrjxfjjc', 'AnthropicPBC.Claude_fnn82j28hfe8t'].map(family => pathJoin(local, 'Packages', family, 'LocalCache', 'Roaming', 'Claude'))];
    normal = candidates.find(path => exists(path)) ?? candidates[0];
    // Desktop's Windows 3P root is independent of its existing 1P/MSIX history.
    threep = pathJoin(local, 'Claude-3p');
  }
  const library = pathJoin(threep, 'configLibrary');
  return [pathJoin(normal, 'claude_desktop_config.json'), pathJoin(threep, 'claude_desktop_config.json'), pathJoin(library, '_meta.json'), pathJoin(library, `${PROFILE_ID}.json`)];
};
export async function readObject(path) {
  try {
    const result = JSON.parse(await readFile(path, 'utf8'));
    if (!result || Array.isArray(result) || typeof result !== 'object') throw new Error();
    return result;
  } catch (error) { if (error.code === 'ENOENT') return {}; throw new Error(`无法读取配置文件：${path}`); }
}
export async function atomicWrite(path, data) {
  await mkdir(join(path, '..'), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try { await writeFile(temp, data, { flag: 'wx', mode: 0o600 }); await rename(temp, path); }
  finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}

// Read/validate everything first. Keep private, byte-for-byte backups and roll back a failed write.
export async function writeWithBackup(changes, backupRoot, writer = atomicWrite) {
  const originals = await Promise.all(changes.map(async ({ path }) => {
    try { return await readFile(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }));
  const backup = join(backupRoot, `${new Date().toISOString().replaceAll(':', '-')}-${randomUUID().slice(0, 8)}`);
  await mkdir(backup, { recursive: true, mode: 0o700 });
  await writeFile(join(backup, 'manifest.json'), JSON.stringify(changes.map(({ path }, i) => ({ path, file: originals[i] ? `${i}.json` : null })), null, 2), { mode: 0o600 });
  for (let i = 0; i < originals.length; i++) if (originals[i]) await writeFile(join(backup, `${i}.json`), originals[i], { mode: 0o600 });
  const applied = [];
  try {
    for (let i = 0; i < changes.length; i++) {
      let current; try { current = await readFile(changes[i].path); } catch (error) { if (error.code !== 'ENOENT') throw error; current = null; }
      if (String(current) !== String(originals[i])) throw new Error('配置刚被其他程序修改，请关闭 Claude 和 CC Switch 后重试。');
      await writer(changes[i].path, JSON.stringify(changes[i].value, null, 2) + '\n'); applied.push(i);
    }
  } catch (error) {
    for (const i of applied.reverse()) {
      if (originals[i]) await atomicWrite(changes[i].path, originals[i]);
      else await unlink(changes[i].path);
    }
    throw error;
  }
  return backup;
}

export async function desktopStatus(home, baseUrl) {
  const [normalPath, , metaPath] = profilePaths(home);
  const [normal, meta] = await Promise.all([readObject(normalPath), readObject(metaPath)]);
  if (normal.deploymentMode !== '3p') return 'official';
  if (typeof meta.appliedId !== 'string' || !/^[a-f0-9-]{36}$/i.test(meta.appliedId)) return 'other';
  const active = await readObject(join(metaPath, '..', `${meta.appliedId}.json`));
  const activeBase = active.inferenceGatewayBaseUrl?.replace(/\/$/, '').replace(/\/claude-desktop$/, '');
  return active.inferenceProvider === 'gateway' && activeBase === baseUrl.replace(/\/claude-desktop$/, '') ? 'bridge' : 'other';
}

async function desktopProxyChanges(home, profile, proxy) {
  const url = proxy.HTTPS_PROXY || proxy.HTTP_PROXY || proxy.ALL_PROXY;
  if (url) profile.egressProxyUrl = url; else delete profile.egressProxyUrl;
  delete profile.egressProxyPacUrl;
  const path = join(home, '.claude/settings.json'), settings = await readObject(path);
  settings.env ??= {};
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) {
    for (const key of [name, name.toLowerCase()]) {
      if (url) settings.env[key] = url; else delete settings.env[key];
    }
  }
  settings.env.NO_PROXY = settings.env.no_proxy = proxy.NO_PROXY;
  return { path, value: settings };
}

export async function configureDesktopProxy({ home, backupRoot, proxy }) {
  const path = profilePaths(home)[3], profile = await readObject(path);
  const settings = await desktopProxyChanges(home, profile, proxy);
  const changes = [{ path, value: profile }, settings];
  const changed = [];
  for (const change of changes) if (JSON.stringify(await readObject(change.path)) !== JSON.stringify(change.value)) changed.push(change);
  if (changed.length) return writeWithBackup(changed, backupRoot);
}

export async function configureDesktop({ home, backupRoot, mode, baseUrl, apiKey, models, proxy }) {
  if (!['bridge', 'official'].includes(mode)) throw new Error('未知接入模式');
  if (mode === 'bridge' && (!/^http:\/\/127\.0\.0\.1:\d+(\/claude-desktop)?$/.test(baseUrl) || !apiKey)) throw new Error('本地桥接配置无效');
  const paths = profilePaths(home);
  const [normal, thirdParty, meta, profile] = await Promise.all(paths.map(readObject));
  if (meta.entries !== undefined && (!Array.isArray(meta.entries) || meta.entries.some(x => !x || typeof x.id !== 'string'))) throw new Error('Claude 配置列表格式不正确，请先检查现有配置。');
  normal.deploymentMode = thirdParty.deploymentMode = mode === 'bridge' ? '3p' : '1p';
  meta.entries ??= [];
  if (mode === 'bridge') {
    // Preserve an existing Kiro model list while giving this helper its own profile.
    if (!profile.inferenceModels && typeof meta.appliedId === 'string' && /^[a-f0-9-]{36}$/i.test(meta.appliedId)) {
      const previous = await readObject(join(paths[2], '..', `${meta.appliedId}.json`));
      if (previous.inferenceGatewayBaseUrl?.replace(/\/$/, '') === baseUrl && Array.isArray(previous.inferenceModels)) profile.inferenceModels = previous.inferenceModels;
    }
    const generated = compatJson('profile', { baseUrl, apiKey, models: models ?? profile.inferenceModels });
    if (models !== undefined) delete profile.inferenceModels;
    Object.assign(profile, generated);
    const entry = meta.entries.find(x => x.id === PROFILE_ID);
    if (entry) entry.name = 'Kiro Bridge'; else meta.entries.push({ id: PROFILE_ID, name: 'Kiro Bridge' });
    meta.appliedId = PROFILE_ID;
  } else {
    for (const key of gatewayKeys) delete profile[key];
    meta.entries = meta.entries.filter(x => x.id !== PROFILE_ID);
    if (meta.appliedId === PROFILE_ID) { if (meta.entries.length) meta.appliedId = meta.entries[0].id; else delete meta.appliedId; }
    if (thirdParty.enterpriseConfig && typeof thirdParty.enterpriseConfig === 'object') {
      for (const key of gatewayKeys) delete thirdParty.enterpriseConfig[key];
      if (!Object.keys(thirdParty.enterpriseConfig).length) delete thirdParty.enterpriseConfig;
    }
  }
  const settings = mode === 'bridge' && proxy ? await desktopProxyChanges(home, profile, proxy) : null;
  const values = [normal, thirdParty, meta, profile];
  const changes = paths.map((path, i) => ({ path, value: values[i] }));
  if (settings) changes.push(settings);
  return writeWithBackup(changes, backupRoot);
}
