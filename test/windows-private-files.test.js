import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPrivateFiles, windowsScript } from '../src/windows/private-files.js';

test('Windows private file policy protects Unicode paths and rejects another SID in the DACL', { skip: process.platform !== 'win32' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'kiro-权限 测试-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = createPrivateFiles(), directory = join(root, '私有 目录'), file = join(directory, '测试 文件.txt');
  await files.directory(directory);
  await files.check(directory);
  await writeFile(file, 'local test fixture', 'utf8');
  await files.protect(file);
  await files.check(file);
  assert.equal(await readFile(file, 'utf8'), 'local test fixture');

  const changed = await windowsScript(`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
$acl = [IO.File]::GetAccessControl($request.path)
$everyone = [Security.Principal.SecurityIdentifier]::new('S-1-1-0')
$rule = [Security.AccessControl.FileSystemAccessRule]::new($everyone, [Security.AccessControl.FileSystemRights]::Read, [Security.AccessControl.AccessControlType]::Allow)
$acl.AddAccessRule($rule)
[IO.File]::SetAccessControl($request.path, $acl)
[Console]::Out.Write('changed')
`, { path: file });
  assert.equal(changed.trim(), 'changed');
  await assert.rejects(files.check(file), /私有文件|权限/);
});
