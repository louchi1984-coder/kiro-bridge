import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, join, relative, resolve } from 'node:path';
import { accountEnvironment } from '../kiro/auth-home.js';
import { prepareWindowsProfile } from './private-files.js';
import { verifyEngine } from '../kiro/verify-engine.js';

const exec = promisify(execFile);
const releaseBase = 'https://prod.download.cli.kiro.dev/stable/';
const versionPattern = /^\d+\.\d+\.\d+$/;

export function windowsRelease(manifest) {
  const pkg = manifest?.packages?.find(item => item.os === 'windows' && item.fileType === 'msi' && item.architecture === 'x86_64' && item.channel === 'stable');
  const version = manifest?.version, download = pkg?.download;
  if (!versionPattern.test(version) || typeof download !== 'string' || !download.startsWith(`${version}/`) || !/^[0-9.]+\/[A-Za-z0-9][A-Za-z0-9._-]*\.msi$/.test(download) || !/^[a-f0-9]{64}$/i.test(pkg?.sha256)) throw new Error('Kiro Windows 官方更新信息无效，保留当前版本。');
  return { version, sha256: pkg.sha256.toLowerCase(), url: new URL(download, releaseBase).href };
}

async function authenticode(file, env, run) {
  const literal = file.replaceAll("'", "''");
  const script = `$s=Get-AuthenticodeSignature -LiteralPath '${literal}'; [pscustomobject]@{status=[string]$s.Status;subject=$s.SignerCertificate.Subject;issuer=$s.SignerCertificate.Issuer;thumbprint=$s.SignerCertificate.Thumbprint}|ConvertTo-Json -Compress`;
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { env, windowsHide: true, timeout: 30000, maxBuffer: 65536 });
  let signature;
  try { signature = JSON.parse(stdout.trim()); } catch { throw new Error('无法读取 Kiro Windows 签名，保留当前版本。'); }
  if (signature.status !== 'Valid' || !/^CN="Amazon Web Services, Inc\."(?:,|$)/i.test(signature.subject)) throw new Error('Kiro Windows 签名无效，保留当前版本。');
  return { status: signature.status, subject: signature.subject, issuer: signature.issuer, thumbprint: signature.thumbprint };
}

export async function verifyWindowsKiro(command, version, env, run = exec, createClient) {
  const publisher = await authenticode(command, env, run);
  const detected = await verifyEngine(command, version, env, run, createClient);
  return { publisher, version: detected };
}

async function findEngine(dir) {
  const files = [];
  async function visit(path) {
    for (const item of await readdir(path, { withFileTypes: true })) {
      const file = join(path, item.name);
      if (item.isSymbolicLink()) throw new Error('Kiro Windows 安装包包含目录链接，未启用。');
      if (item.isDirectory()) await visit(file);
      else if (item.isFile() && ['kiro-cli-chat.exe', 'kiro-cli.exe'].includes(item.name.toLowerCase())) files.push(file);
    }
  }
  await visit(dir);
  const engine = files.find(file => basename(file).toLowerCase() === 'kiro-cli-chat.exe') ?? files.find(file => basename(file).toLowerCase() === 'kiro-cli.exe');
  if (!engine) throw new Error('安装包中未找到 Kiro CLI Windows 可执行文件。');
  return engine;
}

// Explicit install/update action only. Administrative extraction preserves the
// package's complete runtime tree; it is not a system-wide MSI installation.
export async function prepareWindowsKiro({ dataDir, env, currentVersion, run = exec, verify = verifyWindowsKiro }) {
  if (currentVersion && !versionPattern.test(currentVersion)) throw new Error('当前 Kiro CLI 版本记录无效。');
  const root = resolve(dataDir, 'kiro-cli'); await mkdir(root, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(root, 'download-'));
  const options = { env: { ...env, KIRO_NO_AUTO_UPDATE: '1' }, windowsHide: true, timeout: 45000, maxBuffer: 1024 * 1024 };
  const curl = ['--fail', '--silent', '--show-error', '--location', '--proto', '=https', '--proto-redir', '=https'];
  let installed;
  try {
    const manifest = join(stage, 'manifest.json');
    await run('curl.exe', [...curl, '--max-time', '30', '--output', manifest, `${releaseBase}latest/manifest.json`], options);
    const release = windowsRelease(JSON.parse(await readFile(manifest, 'utf8')));
    const compare = currentVersion ? release.version.split('.').map(Number).map((n, i) => n - Number(currentVersion.split('.')[i])).find(n => n !== 0) ?? 0 : 1;
    if (compare <= 0) return null;
    const archive = join(stage, 'Kiro CLI.msi');
    await run('curl.exe', [...curl, '--max-time', '600', '--output', archive, release.url], { ...options, timeout: 610000 });
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(archive)) digest.update(chunk);
    if (digest.digest('hex') !== release.sha256) throw new Error('Kiro CLI Windows 下载校验失败，保留当前版本。');
    const archivePublisher = await authenticode(archive, options.env, run);
    installed = await mkdtemp(join(root, 'install-'));
    await run('msiexec.exe', ['/a', archive, '/qn', `TARGETDIR=${installed}`], { ...options, timeout: 120000 });
    const command = await findEngine(installed);
    const probe = accountEnvironment(stage, options.env, 'win32');
    delete probe.KIRO_API_KEY;
    await prepareWindowsProfile(stage);
    const verification = await verify(command, release.version, probe, run);
    return { version: release.version, directory: basename(installed), executable: relative(installed, command).replaceAll('\\', '/'), archiveSha256: release.sha256, publisher: verification?.publisher ?? archivePublisher };
  } catch (error) {
    if (installed) await rm(installed, { recursive: true, force: true });
    throw error;
  } finally { await rm(stage, { recursive: true, force: true }); }
}
