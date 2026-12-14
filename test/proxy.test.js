import test from 'node:test';
import assert from 'node:assert/strict';
import { proxySettings } from '../src/kiro/proxy.js';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Conversation } from '../src/conv/conversation.js';
import { AcpClient } from '../src/kiro/acp-client.js';

const settings = port => `<dictionary> {
  HTTPEnable : 1
  HTTPPort : ${port}
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : ${port}
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : ${port}
  SOCKSProxy : 127.0.0.1
  ExceptionsList : <array> {
    0 : *.local
    1 : 10.*
  }
}`;
test('default proxy follows current macOS settings on every resolution', async () => {
  let port = 7892, calls = 0;
  const options = { platform: 'darwin', run: async (command, args) => {
    calls++; assert.equal(command, '/usr/sbin/scutil'); assert.deepEqual(args, ['--proxy']);
    return { stdout: settings(port) };
  } };
  const before = await proxySettings({}, options); port = 7890;
  const after = await proxySettings({}, options);
  assert.equal(before.HTTPS_PROXY, 'http://127.0.0.1:7892');
  assert.equal(after.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.equal(after.HTTP_PROXY, after.HTTPS_PROXY); assert.equal(after.https_proxy, after.HTTPS_PROXY);
  assert.ok(after.NO_PROXY.includes('127.0.0.1')); assert.ok(after.NO_PROXY.includes('*.local'));
  assert.equal(calls, 2);
});
test('explicit proxy remains authoritative without reading system settings', async () => {
  for (const env of [{ HTTPS_PROXY: 'http://manual:1234' }, { https_proxy: 'http://manual:1234' }, { ALL_PROXY: 'http://manual:1234' }]) {
    const result = await proxySettings(env, { platform: 'darwin', run: () => { throw new Error('must not query system'); } });
    assert.equal(result.HTTPS_PROXY || result.ALL_PROXY, 'http://manual:1234');
  }
});
test('disabled system proxy clears earlier values and supports direct or TUN routing', async () => {
  const result = await proxySettings({}, { platform: 'darwin', run: async () => ({ stdout: '<dictionary> {\n  HTTPEnable : 0\n  HTTPProxy : stale\n  HTTPPort : 7892\n}' }) });
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) assert.equal(result[name], '');
  const nonMac = await proxySettings({}, { platform: 'linux', run: () => { throw new Error('must not query macOS'); } });
  assert.equal(nonMac.HTTPS_PROXY, '');
});
test('unreadable or unsupported system proxy does not silently fall back to direct access', async () => {
  await assert.rejects(proxySettings({}, { platform: 'darwin', run: async () => { throw new Error('unavailable'); } }), /系统代理/);
  for (const stdout of ['<dictionary> {\n  ProxyAutoConfigEnable : 1\n}', '<dictionary> {\n  SOCKSEnable : 1\n  SOCKSProxy : 127.0.0.1\n  SOCKSPort : 1080\n}']) {
    await assert.rejects(proxySettings({}, { platform: 'darwin', run: async () => ({ stdout }) }), /HTTP|HTTPS/);
  }
});

test('new CLI receives fresh proxy settings without changing its account HOME', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'kb-proxy-cli-'));
  const home = join(dataDir, 'private-account'); await mkdir(home);
  let launched;
  const conversation = new Conversation({ model: 'test', body: { messages: [{ role: 'user', content: 'hi' }] }, config: {
    dataDir, kiroEnv: { ...process.env, HOME: home, HTTPS_PROXY: 'http://127.0.0.1:7892' },
    resolveProxy: async () => proxySettings({ HTTPS_PROXY: 'http://127.0.0.1:7890' })
  }, clientFactory: options => { launched = options.env; return new AcpClient({ ...options, command: process.execPath, args: [resolve('test/fixtures/fake-acp.mjs')] }); } });
  t.after(async () => { await conversation.close(); await rm(dataDir, { recursive: true, force: true }); });
  await conversation.start();
  assert.equal(launched.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.equal(launched.HOME, home);
});
