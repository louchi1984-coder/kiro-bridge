import { spawn } from 'node:child_process';
import { mkdir, lstat } from 'node:fs/promises';
import { join } from 'node:path';

// The native CLI expects these profile roots to exist before ACP starts.
export async function prepareWindowsProfile(home) {
  for (const name of ['.kiro', 'AppData/Local', 'AppData/Roaming']) await mkdir(join(home, name), { recursive: true, mode: 0o700 });
}

export function windowsScript(script, input, { launch = spawn } = {}) {
  return new Promise((resolve, reject) => {
    const child = launch('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let output = '', settled = false;
    const fail = () => { if (!settled) { settled = true; reject(new Error('无法保护本机私有文件，请检查 Windows 文件权限。')); } };
    const timer = setTimeout(() => { child.kill(); fail(); }, 15000);
    child.on('error', () => { clearTimeout(timer); fail(); });
    child.stdin.on('error', fail);
    child.stdout.on('data', chunk => { output += chunk; if (output.length > 65536) { child.kill(); fail(); } });
    child.on('close', code => { clearTimeout(timer); if (code !== 0) fail(); else if (!settled) { settled = true; resolve(output); } });
    child.stdin.end(JSON.stringify(input));
  });
}

const aclScript = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
try {
  $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
  $item = Get-Item -LiteralPath $request.path -Force
  if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'reparse point' }
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $acl = Get-Acl -LiteralPath $request.path
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { throw 'owner' }
  if ($request.protect) {
    if ($item.PSIsContainer) {
      $acl = New-Object Security.AccessControl.DirectorySecurity
      $rule = New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    } else {
      $acl = New-Object Security.AccessControl.FileSecurity
      $rule = New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'Allow')
    }
    $acl.SetOwner($sid)
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule($rule)
    if ($item.PSIsContainer) { [IO.Directory]::SetAccessControl($request.path, $acl) }
    else { [IO.File]::SetAccessControl($request.path, $acl) }
    $acl = Get-Acl -LiteralPath $request.path
  }
  if ($item.PSIsContainer -and !$acl.AreAccessRulesProtected) { throw 'inherited ACL' }
  $found = $false
  foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    if ($rule.IdentityReference.Value -ne $sid.Value -or $rule.AccessControlType -ne 'Allow') { throw 'foreign ACL' }
    if (($rule.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -eq [Security.AccessControl.FileSystemRights]::FullControl) { $found = $true }
  }
  if (!$found) { throw 'missing owner access' }
  [Console]::Out.Write('ok')
} catch { exit 1 }
`;

// Only call protect on Bridge-owned data, never the user's home or shared CLI state.
export function createPrivateFiles({ run = windowsScript } = {}) {
  return {
    async protect(path) { if ((await run(aclScript, { path, protect: true })).trim() !== 'ok') throw new Error('Windows 私有文件权限设置失败。'); },
    async check(path) { if ((await run(aclScript, { path, protect: false })).trim() !== 'ok') throw new Error('Windows 私有文件权限不正确。'); },
    async directory(path) {
      await mkdir(path, { recursive: true });
      const info = await lstat(path);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('私有数据目录不能是链接。');
      await this.protect(path);
    }
  };
}
