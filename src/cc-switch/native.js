import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
export const compatBinaryPath = (platform = process.platform) => resolve(import.meta.dirname, `../../work/cc-compat-build/release/kiro-cc-compat${platform === 'win32' ? '.exe' : ''}`);
export const compatBinary = compatBinaryPath();
export function compatJson(command, value) {
  try { return JSON.parse(execFileSync(compatBinary, [command], { input: JSON.stringify(value), encoding: 'utf8', timeout: 5000, maxBuffer: 4 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] })); }
  catch (error) {
    // Never pass execFileSync's error object or input (which may contain a key) to logs/UI.
    throw new Error(error.code === 'ENOENT' ? 'CC Switch 兼容模块尚未构建，请运行 node src/cc-switch/build.mjs' : 'CC Switch 兼容模块拒绝了配置，请检查模型 ID 和配置格式。');
  }
}
