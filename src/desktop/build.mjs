import { mkdir, writeFile, copyFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { resolve, join, basename } from 'node:path';
import { sha256File } from '../kiro/runtime.js';
const root = resolve(import.meta.dirname, '../..');
const deploymentTarget = process.env.MACOSX_DEPLOYMENT_TARGET;
if (deploymentTarget && !/^\d+(?:\.\d+){0,2}$/.test(deploymentTarget)) throw new Error('MACOSX_DEPLOYMENT_TARGET 格式无效。');
const arch = process.arch === 'x64' ? 'x86_64' : process.arch;
const targetArgs = deploymentTarget ? ['-target', `${arch}-apple-macosx${deploymentTarget}`] : [];
const app = resolve(process.argv[2] ?? join(root, 'work/desktop-build/Kiro Bridge.app'));
const kiroDir = join(app, 'Contents/Resources/kiro');
const kiroSource = process.env.KB_KIRO_BUNDLE_SOURCE;
let executable, kiroVersion;
if (existsSync(kiroDir)) throw new Error('目标 App 已含旧版 Kiro CLI，请改用新的构建路径。');
if (kiroSource) {
  executable = basename(kiroSource);
  if (!['kiro-cli', 'kiro-cli-chat'].includes(executable)) throw new Error('请选择官方 kiro-cli 或 kiro-cli-chat 可执行文件。');
  const verification = spawnSync('/usr/bin/codesign', ['--verify', '--strict', kiroSource], { encoding: 'utf8' });
  if (verification.status !== 0) throw new Error('Kiro CLI 签名校验失败。请检查文件完整性，以及构建环境是否允许 macOS 信任服务工作；不会跳过校验。');
  const signature = spawnSync('/usr/bin/codesign', ['-dv', kiroSource], { encoding: 'utf8' });
  if (signature.status !== 0 || !signature.stderr.includes('TeamIdentifier=94KV3E626L')) throw new Error('Kiro CLI 签名校验失败。');
  const versionOutput = execFileSync(kiroSource, ['--version'], { encoding: 'utf8', env: { ...process.env, KIRO_NO_AUTO_UPDATE: '1' }, timeout: 120000 }).trim();
  kiroVersion = /^(?:kiro-cli|kiro-cli-chat) (\d+\.\d+\.\d+)$/.exec(versionOutput)?.[1];
  if (!kiroVersion) throw new Error('无法识别 Kiro CLI 版本。');
}
execFileSync(process.execPath, [join(root, 'src/cc-switch/build.mjs')], { stdio: 'inherit' });
await mkdir(join(root, 'work/desktop-build'), { recursive: true });
const cacheArgs = ['-module-cache-path', join(root, 'work/desktop-build/swift-module-cache')];
execFileSync('/usr/bin/swiftc', [...targetArgs, ...cacheArgs, '-O', join(root, 'src/desktop/CredentialStore.swift'), '-o', join(root, 'work/desktop-build/KiroBridgeCredentials'), '-framework', 'Security'], { stdio: 'inherit' });
await mkdir(join(app, 'Contents/MacOS'), { recursive: true });
await mkdir(join(app, 'Contents/Resources'), { recursive: true });
if (kiroSource) {
  await mkdir(kiroDir, { recursive: true });
  await copyFile(kiroSource, join(kiroDir, executable));
  await writeFile(join(kiroDir, 'version.json'), JSON.stringify({ version: kiroVersion, sha256: await sha256File(join(kiroDir, executable)) }));
}
const icon = join(root, 'assets/kiro-bridge-v1.icns');
await copyFile(icon, join(app, 'Contents/Resources/KiroBridge.icns'));
await writeFile(join(app, 'Contents/Resources/launcher.json'), JSON.stringify({ root, node: process.execPath, kiroResource: executable && `kiro/${executable}` }));
await copyFile(join(root, 'src/desktop/THIRD_PARTY_NOTICES.md'), join(app, 'Contents/Resources/THIRD_PARTY_NOTICES.md'));
await copyFile(join(root, 'LICENSE'), join(app, 'Contents/Resources/LICENSE'));
const accountManagerNotices = join(app, 'Contents/Resources/KiroAccountManager');
await mkdir(accountManagerNotices, { recursive: true });
for (const name of ['LICENSE', 'manifest.json', 'auth.ts', 'usage.ts', 'account.ts']) {
  await copyFile(join(root, 'src/kiro-account-manager/upstream', name), join(accountManagerNotices, name));
}
for (const name of ['auth.js', 'usage.js']) {
  await copyFile(join(root, 'src/kiro-account-manager', name), join(accountManagerNotices, name));
}
await writeFile(join(app, 'Contents/Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>local.kirobridge.helper</string>
<key>CFBundleName</key><string>Kiro Bridge</string>
<key>CFBundleExecutable</key><string>KiroBridge</string>
<key>CFBundleIconFile</key><string>KiroBridge.icns</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>0.1.0</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>`);
execFileSync('/usr/bin/swiftc', [...targetArgs, ...cacheArgs, '-parse-as-library', '-O', join(root, 'src/desktop/BridgeApp.swift'), join(root, 'src/desktop/UsagePresentation.swift'), '-o', join(app, 'Contents/MacOS/KiroBridge'), '-framework', 'SwiftUI', '-framework', 'AppKit'], { stdio: 'inherit' });
execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', app], { stdio: 'inherit' });
console.log(app);
