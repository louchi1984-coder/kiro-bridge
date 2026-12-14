import assert from 'node:assert/strict';
import { stat } from 'node:fs/promises';
import { createPrivateFiles } from '../../src/windows/private-files.js';

export async function privateTestRoot(path) {
  if (process.platform === 'win32') await createPrivateFiles().directory(path);
  return path;
}

export async function assertPrivateFile(path) {
  const info = await stat(path);
  assert.ok(info.isFile());
  if (process.platform === 'win32') await createPrivateFiles().check(path);
  else assert.equal(info.mode & 0o777, 0o600);
}
