import { constants } from 'node:fs';
import { mkdir, lstat, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite } from './profiles.js';
import { createPrivateFiles } from '../windows/private-files.js';

// Deliberately plain local storage, protected by filesystem permissions.
// Activation requires an explicit migration; existing Keychain entries remain.
export function createFileVault(dir, { platform = process.platform, privateFiles = createPrivateFiles() } = {}) {
  function path(id) {
    if (!/^(?:[a-f0-9]{24}|recovery)$/.test(id)) throw new Error('账号标识无效。');
    return join(dir, `${id}.json`);
  }
  async function directory() {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const info = await lstat(dir);
    if (platform === 'win32') {
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('账号存储目录不能是链接。');
      await privateFiles.protect(dir); return;
    }
    if (!info.isDirectory() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid()) throw new Error('账号存储目录权限不正确，需要仅当前用户可访问。');
  }
  return {
    async put(id, snapshot) {
      const file = path(id); await directory();
      await atomicWrite(file, JSON.stringify(snapshot));
      if (platform === 'win32') await privateFiles.protect(file);
    },
    async get(id) {
      const file = path(id); await directory();
      let handle;
      try {
        if (platform === 'win32') { if ((await lstat(file)).isSymbolicLink()) throw new Error(); await privateFiles.check(file); }
        handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
        const info = await handle.stat();
        if (!info.isFile() || (platform !== 'win32' && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid())) || info.size > 4 * 1024 * 1024) throw new Error();
        return JSON.parse(await handle.readFile('utf8'));
      } catch { throw new Error('无法读取本机账号凭据，请检查文件权限或重新导入。'); }
      finally { await handle?.close(); }
    },
    async remove(id) {
      const file = path(id); await directory();
      try { await unlink(file); } catch (error) { if (error.code !== 'ENOENT') throw new Error('无法移除本机账号凭据。'); }
    }
  };
}
