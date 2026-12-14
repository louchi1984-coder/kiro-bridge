import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, realpath, rm } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import { tmpdir } from 'node:os';
import { compatBinaryPath } from '../src/cc-switch/native.js';
import { profilePaths, PROFILE_ID } from '../src/desktop/profiles.js';
import { proxySettings } from '../src/kiro/proxy.js';
import { createProcessHome } from '../src/kiro/process-home.js';

const registry = (server, enabled = '0x1', extra = '') => `HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    ${enabled}
    ProxyServer    REG_SZ    ${server}
    ProxyOverride    REG_SZ    <local>;*.example.test;10.*
${extra}`;

test('Windows compatibility executable uses exe while macOS retains its existing path', () => {
  assert.ok(compatBinaryPath('win32').endsWith('kiro-cc-compat.exe'));
  assert.ok(compatBinaryPath('darwin').endsWith('kiro-cc-compat'));
  assert.equal(compatBinaryPath('win32'), compatBinaryPath('darwin') + '.exe');
});

test('Windows Claude separates the existing normal profile from its LOCALAPPDATA third-party root', () => {
  const roaming = 'D:\\Users\\共享 账户\\Roaming', local = 'E:\\Users\\共享 账户\\Local', home = 'C:\\Users\\Other';
  const normal = win32.join(roaming, 'Claude'), threep = win32.join(local, 'Claude-3p');
  const paths = profilePaths(home, { platform: 'win32', env: { APPDATA: roaming, LOCALAPPDATA: local }, exists: path => path === normal });
  assert.deepEqual(paths, [
    win32.join(normal, 'claude_desktop_config.json'),
    win32.join(threep, 'claude_desktop_config.json'),
    win32.join(threep, 'configLibrary', '_meta.json'),
    win32.join(threep, 'configLibrary', `${PROFILE_ID}.json`)
  ]);
  assert.equal(profilePaths(home, { platform: 'win32', env: {}, exists: () => false })[0], win32.join(home, 'AppData', 'Local', 'Claude', 'claude_desktop_config.json'));
  assert.equal(profilePaths('/home/example', { platform: 'darwin', env: { APPDATA: roaming, LOCALAPPDATA: local }, exists: () => { throw new Error('macOS should not probe Windows paths'); } })[0], join('/home/example', 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'));
});

test('Windows normal profile recognizes an existing official MSIX Roaming directory without moving third-party config', () => {
  const home = 'C:\\Users\\jz', local = win32.join(home, 'AppData', 'Local'), roaming = win32.join(home, 'AppData', 'Roaming');
  for (const family of ['Claude_pzs8sxrjxfjjc', 'AnthropicPBC.Claude_fnn82j28hfe8t']) {
    const normal = win32.join(local, 'Packages', family, 'LocalCache', 'Roaming', 'Claude');
    const paths = profilePaths(home, { platform: 'win32', env: { APPDATA: roaming, LOCALAPPDATA: local }, exists: path => path === normal });
    assert.equal(paths[0], win32.join(normal, 'claude_desktop_config.json'));
    assert.equal(paths[1], win32.join(local, 'Claude-3p', 'claude_desktop_config.json'));
    assert.equal(paths[2], win32.join(local, 'Claude-3p', 'configLibrary', '_meta.json'));
  }
});

test('Windows keeps the CC Switch preferred exact LOCALAPPDATA normal directory when it exists', () => {
  const home = 'C:\\Users\\jz', local = win32.join(home, 'AppData', 'Local'), normal = win32.join(local, 'Claude');
  assert.equal(profilePaths(home, { platform: 'win32', env: { LOCALAPPDATA: local }, exists: () => true })[0], win32.join(normal, 'claude_desktop_config.json'));
});

test('Windows system proxy follows registry changes and always bypasses loopback', async () => {
  let port = 7890, reads = 0;
  const options = { platform: 'win32', run: async (command, args, options) => {
    reads++; assert.equal(command, 'reg.exe');
    assert.deepEqual(args, ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings']);
    assert.equal(options.windowsHide, true);
    return { stdout: registry(`127.0.0.1:${port}`) };
  } };
  const first = await proxySettings({}, options); port = 7893;
  const second = await proxySettings({}, options);
  assert.equal(first.HTTPS_PROXY, 'http://127.0.0.1:7890');
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) assert.equal(second[name], 'http://127.0.0.1:7893');
  for (const host of ['localhost', '127.0.0.1', '::1', '*.example.test', '10.*']) assert.ok(second.NO_PROXY.split(',').includes(host));
  assert.equal(second.no_proxy, second.NO_PROXY); assert.equal(reads, 2);
});

test('Windows protocol-specific proxies preserve HTTP and HTTPS endpoints', async () => {
  const result = await proxySettings({}, { platform: 'win32', run: async () => ({ stdout: registry('http=proxy.example.test:8080;https=[::1]:7890;socks=127.0.0.1:1080') }) });
  assert.equal(result.HTTP_PROXY, 'http://proxy.example.test:8080');
  assert.equal(result.HTTPS_PROXY, 'http://[::1]:7890');
  assert.equal(result.ALL_PROXY, result.HTTPS_PROXY);
});

test('explicit Windows proxy overrides registry without querying it', async () => {
  for (const env of [{ HTTPS_PROXY: 'http://manual:1234' }, { https_proxy: 'http://manual:1234' }, { ALL_PROXY: 'http://manual:1234' }]) {
    const result = await proxySettings({ ...env, NO_PROXY: 'internal.example.test' }, { platform: 'win32', run: () => { throw new Error('registry should not be read'); } });
    assert.equal(result.HTTPS_PROXY || result.ALL_PROXY, 'http://manual:1234');
    assert.ok(result.NO_PROXY.includes('internal.example.test'));
    assert.ok(result.NO_PROXY.includes('127.0.0.1'));
  }
});

test('disabled Windows proxy ignores stale server values for direct or TUN routing', async () => {
  const result = await proxySettings({}, { platform: 'win32', run: async () => ({ stdout: registry('127.0.0.1:7892', '0x0') }) });
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) assert.equal(result[name], '');
  assert.ok(result.NO_PROXY.includes('127.0.0.1'));
});

test('unreadable Windows proxy and unsupported PAC or SOCKS fail clearly', async () => {
  await assert.rejects(proxySettings({}, { platform: 'win32', run: async () => { throw new Error('unavailable'); } }), /Windows.*系统代理/);
  for (const stdout of [registry('socks=127.0.0.1:1080'), registry('', '0x0', '    AutoConfigURL    REG_SZ    https://proxy.example.test/proxy.pac\n')]) {
    await assert.rejects(proxySettings({}, { platform: 'win32', run: async () => ({ stdout }) }), /HTTP|HTTPS/);
  }
  await assert.rejects(proxySettings({}, { platform: 'win32', run: async () => ({ stdout: registry('http=bad proxy:7890') }) }), /地址无效/);
});

test('Windows-mode process home shares sessions and cleanup retains the persistent history', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-win-home-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, '账户 home');
  await mkdir(join(source, 'sessions'), { recursive: true });
  await writeFile(join(source, 'sessions/saved.json'), '{"history":true}');
  const home = await createProcessHome(dir, { KIRO_HOME: source }, { platform: 'win32' });
  assert.equal(await realpath(join(home.path, 'sessions')), await realpath(join(source, 'sessions')));
  assert.deepEqual(JSON.parse(await readFile(join(home.path, 'settings/cli.json'), 'utf8')), { 'chat.disableInheritingDefaultResources': true });
  await home.remove();
  assert.equal(await readFile(join(source, 'sessions/saved.json'), 'utf8'), '{"history":true}');
});
