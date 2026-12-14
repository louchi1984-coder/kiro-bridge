import { access } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { atomicWrite, readObject } from '../desktop/profiles.js';
import { createPrivateFiles, prepareWindowsProfile } from './private-files.js';
import { proxySettings } from '../kiro/proxy.js';
import { checkKiroRuntime, kiroRuntime } from '../kiro/runtime.js';
import { kiroAuthEnvironment } from '../kiro/auth-home.js';

export function windowsDataDirectory(home = homedir(), env = process.env) {
  return env.KB_DATA_DIR ? resolve(env.KB_DATA_DIR) : join(home, 'AppData/Local/KiroBridge/data');
}

export function windowsPaths(root, home = homedir(), env = process.env) {
  const canonicalData = windowsDataDirectory(home, env), legacyData = join(resolve(root), 'work/data');
  const data = !env.KB_DATA_DIR && !existsSync(join(canonicalData, 'config.json')) && existsSync(join(legacyData, 'config.json')) ? legacyData : canonicalData;
  return { root: resolve(root), home, data, canonicalData, legacyData, log: join(data, 'bridge.log'), service: join(data, 'service.json'), backups: join(data, 'desktop-config-backups') };
}

export async function initializeWindowsData(root, { home = homedir(), env = process.env, privateFiles = createPrivateFiles() } = {}) {
  const { data } = windowsPaths(root, home, env);
  await privateFiles.directory(data);
  const path = join(data, 'config.json');
  try { await access(path); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await atomicWrite(path, JSON.stringify({ apiKey: randomBytes(32).toString('hex'), accountStorage: 'file', isolatedKiroAuth: true, perAccountAuth: true, activeAccount: null, maxProcesses: null }, null, 2));
  }
  await privateFiles.check(path);
  return data;
}

export async function windowsRuntime(root, data, env) {
  const bundle = join(root, 'runtime/kiro');
  const info = await readObject(join(bundle, 'version.json'));
  if (!info.version) return kiroRuntime(data, env, 'win32');
  const command = resolve(bundle, info.executable ?? 'kiro-cli-chat.exe'), inside = relative(bundle, command);
  if (isAbsolute(inside) || inside.startsWith('..')) throw new Error('内置 Kiro CLI 路径无效。');
  return kiroRuntime(data, { ...env, KB_BUNDLED_KIRO: command }, 'win32');
}

export async function windowsEnvironment(root, { home = homedir(), env = process.env, run, requireCli = true } = {}) {
  const { data } = windowsPaths(root, home, env);
  const base = { ...env, KB_DATA_DIR: data, KB_PORT: '47810', KB_MODEL: env.KB_MODEL ?? 'claude-sonnet-5.5', KIRO_NO_AUTO_UPDATE: '1' };
  if (requireCli) {
    const checked = await checkKiroRuntime(await windowsRuntime(root, data, env), base, 'win32', run);
    if (checked.managed) base.KB_BUNDLED_KIRO = checked.command;
    if (checked.external) base.KB_KIRO_VERSION = checked.version;
    base.KB_KIRO_COMMAND = checked.command;
  }
  const resolved = { ...base, ...await proxySettings(base, { run, platform: 'win32' }) };
  const config = await readObject(join(data, 'config.json'));
  const pending = config.perAccountAuth ? (await readObject(join(data, 'accounts.json'))).pending?.homeId : undefined;
  const result = kiroAuthEnvironment(data, config, resolved, pending);
  if (result.HOME && result.HOME !== home) await prepareWindowsProfile(result.HOME);
  return result;
}
