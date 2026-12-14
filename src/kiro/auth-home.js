import { join, resolve, win32 } from 'node:path';

export function kiroDataDirectory(home, platform = process.platform) {
  return platform === 'win32' ? join(home, 'AppData/Local/kiro-cli') : join(home, 'Library/Application Support/kiro-cli');
}

export function accountHome(dataDir, id) {
  if (!/^[a-f0-9]{24}$/.test(id ?? '')) throw new Error('账号标识无效。');
  return join(resolve(dataDir), 'accounts', id, 'home');
}
export function accountEnvironment(home, env, platform = process.platform) {
  const windows = platform === 'win32' ? { USERPROFILE: home, APPDATA: join(home, 'AppData/Roaming'), LOCALAPPDATA: join(home, 'AppData/Local'), HOMEDRIVE: win32.parse(home).root.replace(/[\\/]+$/, ''), HOMEPATH: home.slice(win32.parse(home).root.replace(/[\\/]+$/, '').length) } : {};
  return { ...env, ...windows, HOME: home, KIRO_HOME: join(home, '.kiro'), KIRO_DATA_DIR: kiroDataDirectory(home, platform) };
}

// V2 stores macOS authentication under HOME, not KIRO_HOME or KIRO_DATA_DIR.
// Enable only after migrating the login database and preserving native sessions.
export function kiroAuthEnvironment(dataDir, saved, env, pendingHomeId) {
  if (saved.perAccountAuth) return accountEnvironment(pendingHomeId || saved.activeAccount ? accountHome(dataDir, pendingHomeId ?? saved.activeAccount) : join(resolve(dataDir), 'signed-out-home'), env);
  if (saved.isolatedKiroAuth !== true) return env;
  const home = join(dataDir, 'kiro-auth-home');
  return accountEnvironment(home, env);
}
