import { access, readFile, mkdir, mkdtemp, copyFile, chmod, lstat, stat, rm } from 'node:fs/promises';
import { createReadStream, constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { atomicWrite } from '../desktop/profiles.js';
import { accountEnvironment } from './auth-home.js';
import { verifyEngine } from './verify-engine.js';
import { verifyWindowsKiro } from '../windows/runtime.js';
import { prepareWindowsProfile } from '../windows/private-files.js';

const releaseBase = 'https://desktop-release.q.us-east-1.amazonaws.com/';
const versionPattern = /^\d+\.\d+\.\d+$/;
export const runtimeSelectionPath = dataDir => join(dataDir, 'kiro-cli', 'current.json');

export async function readRuntimeSelection(dataDir) {
  try { return JSON.parse(await readFile(runtimeSelectionPath(dataDir), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function available(file, executable = false) {
  try {
    if (executable) await access(file, constants.X_OK);
    return (await stat(file)).isFile();
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'ENAMETOOLONG'].includes(error.code)) return false;
    throw error;
  }
}

// Discovery is local only. Do not start a CLI, check updates or inspect logins on UI refresh.
export async function kiroRuntime(dataDir, env = process.env, platform = process.platform) {
  const windows = platform === 'win32';
  const selected = await readRuntimeSelection(dataDir);
  if (selected) {
    if (!versionPattern.test(selected.version) || !/^install-[a-zA-Z0-9]+$/.test(selected.directory)) throw new Error('Kiro CLI 版本记录无效。');
    const directory = resolve(dataDir, 'kiro-cli', selected.directory);
    const command = resolve(directory, selected.executable ?? (windows ? 'kiro-cli-chat.exe' : 'kiro-cli-chat'));
    const inside = relative(directory, command);
    if (isAbsolute(inside) || inside.startsWith('..')) throw new Error('Kiro CLI 版本路径无效。');
    if (await available(command)) return { command, version: selected.version, managed: true };
  }
  if (env.KB_BUNDLED_KIRO && await available(env.KB_BUNDLED_KIRO)) {
    const info = JSON.parse(await readFile(join(dirname(env.KB_BUNDLED_KIRO), 'version.json'), 'utf8'));
    return { command: env.KB_BUNDLED_KIRO, version: info.version, managed: true };
  }
  if (env.KB_KIRO_COMMAND) return { command: env.KB_KIRO_COMMAND, managed: false };
  const dirs = (env.PATH ?? env.Path ?? '').split(windows ? ';' : ':');
  if (windows) {
    if (env.LOCALAPPDATA) dirs.push(join(env.LOCALAPPDATA, 'Kiro-Cli'));
    if (env.ProgramFiles) dirs.push(join(env.ProgramFiles, 'Kiro-Cli'));
  } else if (env.HOME) {
    dirs.push(join(env.HOME, '.local/bin'));
    if (platform === 'darwin') dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/Applications/Kiro CLI.app/Contents/MacOS');
  }
  for (const dir of new Set(dirs)) {
    if (!isAbsolute(dir)) continue;
    // Older launchers can read a different login than the SQLite chat engine.
    for (const name of ['kiro-cli-chat', 'kiro-cli']) {
      const command = join(dir, name + (windows ? '.exe' : ''));
      if (await available(command, true)) return { command, managed: false, external: true };
    }
  }
  return { command: 'kiro-cli-chat', managed: false, missing: true };
}

export async function checkKiroRuntime(runtime, env, platform = process.platform, run) {
  if (runtime.missing) throw Object.assign(new Error('请先安装 Kiro CLI。'), { code: 'ENOENT' });
  if (!runtime.external) return runtime;
  const home = await mkdtemp(join(tmpdir(), 'kb-cli-probe-'));
  try {
    const probe = accountEnvironment(home, { ...env, KIRO_NO_AUTO_UPDATE: '1' }, platform);
    delete probe.KIRO_API_KEY;
    if (platform === 'win32') await prepareWindowsProfile(home);
    const verify = platform === 'win32' ? verifyWindowsKiro : verifyKiroEngine;
    const { version } = await verify(runtime.command, undefined, probe, run);
    return { ...runtime, version };
  } catch (error) {
    throw new Error('本机 Kiro CLI 签名或 ACP v2 校验失败，请点击“更新 Kiro”安装独立副本。', { cause: error });
  } finally { await rm(home, { recursive: true, force: true }); }
}

export async function selectKiroRuntime(dataDir, selection) {
  const file = runtimeSelectionPath(dataDir);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await atomicWrite(file, JSON.stringify(selection));
}

export function macRelease(manifest) {
  const compatible = item => item.os === 'macos' && item.architecture === 'universal' && item.channel === 'stable';
  const pkg = manifest?.packages?.find(item => compatible(item) && item.fileType === 'zip') ?? manifest?.packages?.find(item => compatible(item) && item.fileType === 'dmg');
  const expected = pkg?.fileType === 'zip' ? `${manifest?.version}/kirocli-universal-darwin.zip` : `${manifest?.version}/Kiro CLI.dmg`;
  if (!versionPattern.test(manifest?.version) || pkg?.download !== expected || !/^[a-f0-9]{64}$/.test(pkg?.sha256)) throw new Error('Kiro 官方更新信息无效，保留当前版本。');
  return { version: manifest.version, sha256: pkg.sha256, url: new URL(pkg.download, releaseBase).href, format: pkg.fileType };
}

export async function sha256File(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export async function verifyKiroEngine(command, version, env, run = promisify(execFile)) {
  await run('/usr/bin/codesign', ['--verify', '--strict', command], { timeout: 15000 });
  const signature = await run('/usr/bin/codesign', ['-dv', command], { timeout: 15000 });
  if (!signature.stderr.includes('TeamIdentifier=94KV3E626L')) throw new Error('下载的 CLI 不是预期的 Kiro 官方签名，保留当前版本。');
  return { version: await verifyEngine(command, version, env, run) };
}

// Called exclusively by the explicit update action. Stage and verify before
// changing the selection; never run upstream's system-wide installer/updater.
export async function prepareKiroUpdate({ dataDir, env, currentVersion, run = promisify(execFile), verify = verifyKiroEngine }) {
  const options = { env: { ...env, KIRO_NO_AUTO_UPDATE: '1' }, timeout: 45000, maxBuffer: 1024 * 1024 };
  const curl = ['--fail', '--silent', '--show-error', '--location', '--proto', '=https', '--proto-redir', '=https'];
  const manifest = await run('/usr/bin/curl', [...curl, '--max-time', '30', `${releaseBase}latest/manifest.json`], options);
  const release = macRelease(JSON.parse(manifest.stdout));
  const compare = currentVersion ? release.version.split('.').map(Number).map((n, i) => n - Number(currentVersion.split('.')[i])).find(n => n !== 0) ?? 0 : 1;
  if (compare <= 0) return null;
  const root = join(dataDir, 'kiro-cli'); await mkdir(root, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(root, 'download-'));
  const mount = join(stage, 'volume'), archive = join(stage, release.format === 'zip' ? 'Kiro CLI.zip' : 'Kiro CLI.dmg');
  let mounted = false, installed;
  try {
    await run('/usr/bin/curl', [...curl, '--max-time', '600', '--output', archive, release.url], { ...options, timeout: 610000 });
    if (await sha256File(archive) !== release.sha256) throw new Error('Kiro CLI 下载校验失败，保留当前版本。');
    const executable = release.format === 'zip' ? 'kiro-cli' : 'kiro-cli-chat';
    if (release.format === 'dmg') {
      await mkdir(mount);
      await run('/usr/bin/hdiutil', ['attach', archive, '-readonly', '-nobrowse', '-mountpoint', mount], { ...options, timeout: 60000 }); mounted = true;
    }
    installed = await mkdtemp(join(root, 'install-'));
    const binary = join(installed, executable);
    if (release.format === 'zip') {
      const entry = 'kirocli/bin/kiro-cli';
      const listing = await run('/usr/bin/unzip', ['-Z1', archive], options);
      if (listing.stdout.split(/\r?\n/).filter(name => name === entry).length !== 1) throw new Error('Kiro CLI 更新包结构无效，保留当前版本。');
      await run('/usr/bin/unzip', ['-j', archive, entry, '-d', installed], { ...options, timeout: 120000 });
      const info = await lstat(binary);
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('Kiro CLI 更新包文件无效，保留当前版本。');
    } else await copyFile(join(mount, 'Kiro CLI.app/Contents/MacOS/kiro-cli-chat'), binary);
    await chmod(binary, 0o755);
    const probe = accountEnvironment(stage, options.env, 'darwin');
    delete probe.KIRO_API_KEY;
    await verify(binary, release.version, probe, run);
    return { version: release.version, directory: installed.slice(root.length + 1), ...(release.format === 'zip' ? { executable } : {}), archiveSha256: release.sha256 };
  } catch (error) { if (installed) await rm(installed, { recursive: true, force: true }); throw error; }
  finally {
    // Never recursively delete the mountpoint if detaching failed.
    if (mounted) await run('/usr/bin/hdiutil', ['detach', mount], { ...options, timeout: 60000 });
    await rm(stage, { recursive: true, force: true });
  }
}
