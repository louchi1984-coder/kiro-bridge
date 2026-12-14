// Build a portable directory on Windows. Never include work/data or user logins.
import { cp, mkdir, mkdtemp, copyFile, writeFile, readFile, access } from 'node:fs/promises';
import { join, resolve, dirname, relative, isAbsolute } from 'node:path';
import { execFileSync } from 'node:child_process';
import { verifyWindowsKiro } from './runtime.js';
import { accountEnvironment } from '../kiro/auth-home.js';
import { prepareWindowsProfile } from './private-files.js';

if (process.platform !== 'win32') throw new Error('Windows 安装包必须在 Windows 上构建；此脚本不会安装编译工具。');
const root = resolve(import.meta.dirname, '../..');
const source = process.env.KB_KIRO_BUNDLE_SOURCE;
const buildDir = join(root, 'work/windows-build'); await mkdir(buildDir, { recursive: true });
let info;
if (source) {
  info = JSON.parse(await readFile(join(source, 'version.json'), 'utf8'));
  if (!/^\d+\.\d+\.\d+$/.test(info.version) || typeof info.executable !== 'string') throw new Error('Kiro 运行时版本记录无效。');
  const sourceRoot = resolve(source), engine = resolve(sourceRoot, info.executable);
  const inside = relative(sourceRoot, engine);
  if (isAbsolute(inside) || inside.startsWith('..')) throw new Error('Kiro 运行时路径无效。');
  const probe = await mkdtemp(join(buildDir, 'probe-'));
  await prepareWindowsProfile(probe);
  await verifyWindowsKiro(engine, info.version, accountEnvironment(probe, { ...process.env, KIRO_NO_AUTO_UPDATE: '1' }));
}
execFileSync(process.execPath, [join(root, 'src/cc-switch/build.mjs')], { cwd: root, stdio: 'inherit' });
execFileSync('powershell.exe', ['-NoProfile', '-File', join(root, 'src/windows/build-ui.ps1')], { cwd: root, stdio: 'inherit' });
const destination = await mkdtemp(join(buildDir, 'Kiro-Bridge-Windows-'));
await cp(join(root, 'src'), join(destination, 'src'), { recursive: true });
await cp(join(root, 'assets'), join(destination, 'assets'), { recursive: true });
await copyFile(join(root, 'package.json'), join(destination, 'package.json'));
await copyFile(join(root, 'LICENSE'), join(destination, 'LICENSE'));
await copyFile(join(root, 'src/windows/README.md'), join(destination, 'README.md'));
await copyFile(join(buildDir, 'ui/Kiro Bridge.exe'), join(destination, 'Kiro Bridge.exe'));
await mkdir(join(destination, 'runtime'), { recursive: true });
await copyFile(process.execPath, join(destination, 'runtime/node.exe'));
if (source) {
  await cp(resolve(source), join(destination, 'runtime/kiro'), { recursive: true });
  await writeFile(join(destination, 'runtime/kiro/version.json'), JSON.stringify(info));
  await writeFile(join(dirname(resolve(destination, 'runtime/kiro', info.executable)), 'version.json'), JSON.stringify(info));
}
const compat = join(destination, 'work/cc-compat-build/release'); await mkdir(compat, { recursive: true });
await copyFile(join(root, 'work/cc-compat-build/release/kiro-cc-compat.exe'), join(compat, 'kiro-cc-compat.exe'));
// Preserve upstream licenses for the bundled runtime and compatibility sources.
try { await copyFile(join(dirname(process.execPath), 'LICENSE'), join(destination, 'runtime/NODE-LICENSE')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
await copyFile(join(root, 'src/desktop/THIRD_PARTY_NOTICES.md'), join(destination, 'THIRD_PARTY_NOTICES.md'));
await access(join(destination, 'Kiro Bridge.exe'));
console.log(JSON.stringify({ directory: destination, kiroVersion: info?.version, containsCredentials: false }));
