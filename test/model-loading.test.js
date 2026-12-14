import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { loadModels } from '../src/kiro/models.js';
import { startKiroTransport } from '../src/kiro/https-transport.js';

const exec = promisify(execFile), fixture = resolve('test/fixtures/model-list-cli.mjs');
const raw = { default_model: 'claude-sonnet-5.5', models: [{ model_id: 'claude-sonnet-5.5', model_name: 'Sonnet 5.5', context_window_tokens: 1000000, rate_multiplier: 1 }] };
const exists = async path => access(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });

async function harness(t, mode, { fallbackData = false, closeFailure = false, startFailure = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'kb-model-loading-')), original = join(root, 'original-kiro'), dataDir = join(root, 'bridge-data');
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(original, 'settings'), { recursive: true });
  const previous = '{"originalConfig":"unchanged"}\n';
  await writeFile(join(original, 'settings/cli.json'), previous);
  const report = join(root, 'child.json'), env = { ...process.env, HOME: join(root, 'auth-home'), USERPROFILE: join(root, 'auth-profile'),
    KIRO_DATA_DIR: join(root, 'auth-data'), KIRO_HOME: original, KB_DATA_DIR: dataDir, KB_MODEL_FIXTURE_REPORT: report, KB_MODEL_FIXTURE_MODE: mode };
  const before = { ...env }, requests = [], upstreamUrls = [], launches = [], endpoints = [];
  let starts = 0, closes = 0, resolutions = 0;
  const origin = http.createServer((request, response) => {
    let body = ''; request.setEncoding('utf8'); request.on('data', chunk => { body += chunk; });
    request.on('end', () => { requests.push({ method: request.method, path: request.url, body, authorization: request.headers['x-fixture-authorization'] }); response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(raw)); });
  });
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { origin.close(resolve); origin.closeAllConnections(); }));
  const resolveProxy = async () => { resolutions++; return {}; };
  const options = { ...(fallbackData ? {} : { dataDir }), resolveProxy,
    run: async (command, args, settings) => { launches.push({ command, args, timeout: settings.timeout }); return exec(process.execPath, [fixture, ...args], settings); },
    startTransport: async settings => {
      starts++; assert.equal(settings.service, 'management'); assert.strictEqual(settings.env, env); assert.strictEqual(settings.resolveProxy, resolveProxy);
      if (startFailure) throw new Error('fixture transport start failed');
      const transport = await startKiroTransport({ ...settings, request: (url, { agent, ...requestOptions }, callback) => {
        upstreamUrls.push(url); return http.request(`http://127.0.0.1:${origin.address().port}${new URL(url).pathname}`, { ...requestOptions, agent: false }, callback);
      } });
      endpoints.push(transport.endpoint.endpoint);
      return { ...transport, close: async () => { closes++; await transport.close(); if (closeFailure) throw new Error('fixture transport close failed'); } };
    }
  };
  async function verifyCleanup({ child = true } = {}) {
    assert.deepEqual(env, before, 'the caller authentication environment is unchanged');
    assert.equal(await readFile(join(original, 'settings/cli.json'), 'utf8'), previous);
    assert.deepEqual(await readdir(original), ['settings']);
    assert.deepEqual(await readdir(join(dataDir, 'runtime')), [], 'only this model-list temporary home is removed');
    assert.equal(starts, 1);
    if (!child) { assert.equal(launches.length, 0); assert.equal(closes, 0); return; }
    assert.equal(closes, 1); assert.equal(resolutions, 1);
    const result = JSON.parse(await readFile(report, 'utf8'));
    assert.equal(result.home, env.HOME); assert.equal(result.userProfile, env.USERPROFILE); assert.equal(result.data, env.KIRO_DATA_DIR);
    assert.notEqual(result.kiroHome, original); assert.equal(dirname(result.kiroHome), join(dataDir, 'runtime')); assert.equal(await exists(result.kiroHome), false);
    assert.deepEqual(result.entries, ['settings']); assert.deepEqual(Object.keys(result.config), ['api.cps.service']);
    assert.equal(result.config['api.cps.service'].endpoint, endpoints[0]); assert.equal(result.config['api.cps.service'].region, 'us-east-1');
    if (process.platform !== 'win32') { assert.equal(result.homeMode, 0o700); assert.equal(result.settingsMode, 0o700); assert.equal(result.configMode, 0o600); }
    assert.deepEqual(result.argv, ['chat', '--list-models', '--format', 'json']);
    assert.deepEqual(launches, [{ command: 'fixture-kiro-cli', args: ['chat', '--list-models', '--format', 'json'], timeout: 30000 }]);
    assert.deepEqual(requests, [{ method: 'POST', path: '/', body: '{"modelList":true}', authorization: 'fixture-only' }]);
    assert.deepEqual(upstreamUrls.map(url => new URL(url).origin), ['https://management.us-east-1.kiro.dev']);
    const endpoint = new URL(endpoints[0]);
    const closed = await new Promise((resolve, reject) => {
      const socket = net.connect({ host: endpoint.hostname, port: Number(endpoint.port) });
      socket.once('connect', () => { socket.destroy(); reject(new Error('The temporary transport is still listening.')); });
      socket.once('error', resolve); socket.setTimeout(1000, () => { socket.destroy(); reject(new Error('Transport close check timed out.')); });
    });
    assert.equal(closed.code, 'ECONNREFUSED');
  }
  return { env, options, verifyCleanup };
}

test('model loading uses a private CPS home while retaining the real authentication environment', async t => {
  const h = await harness(t, 'success');
  const result = await loadModels('fixture-kiro-cli', h.env, h.options);
  assert.equal(result.defaultModel, raw.default_model); assert.equal(result.desktopData[0].kiroId, raw.models[0].model_id);
  await h.verifyCleanup();
});
test('CLI failure closes CPS transport and removes only its temporary home with KB_DATA_DIR fallback', async t => {
  const h = await harness(t, 'cli-failure', { fallbackData: true });
  await assert.rejects(loadModels('fixture-kiro-cli', h.env, h.options), /fixture CLI failed/); await h.verifyCleanup();
});
test('invalid CLI JSON still closes CPS transport and removes its temporary home', async t => {
  const h = await harness(t, 'invalid-json');
  await assert.rejects(loadModels('fixture-kiro-cli', h.env, h.options), SyntaxError); await h.verifyCleanup();
});
test('temporary model home is removed when CPS startup fails before the CLI can run', async t => {
  const h = await harness(t, 'success', { startFailure: true });
  await assert.rejects(loadModels('fixture-kiro-cli', h.env, h.options), /fixture transport start failed/); await h.verifyCleanup({ child: false });
});
test('temporary model home is removed even if transport close rejects', async t => {
  const h = await harness(t, 'success', { closeFailure: true });
  await assert.rejects(loadModels('fixture-kiro-cli', h.env, h.options), /fixture transport close failed/); await h.verifyCleanup();
});
test('catalog refresh follows the currently selected account instead of the startup account', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'kb-model-account-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const env = { HOME: 'startup-home', KIRO_HOME: 'startup-kiro', KIRO_DATA_DIR: 'startup-data' }, before = { ...env };
  const homes = [join(dataDir, 'account-a'), join(dataDir, 'account-b')], launches = [], transports = [];
  let selected = 0;
  const options = { dataDir, accountDirectory: { resolve: async () => ({ home: homes[selected] }) },
    startTransport: async ({ env }) => { transports.push(env); return { endpoint: { endpoint: 'http://127.0.0.1:1', region: 'us-east-1' }, close: async () => {} }; },
    run: async (_command, _args, { env }) => { launches.push(env); return { stdout: JSON.stringify(raw) }; }
  };
  await loadModels('fixture', env, options); selected = 1; await loadModels('fixture', env, options);
  assert.deepEqual(launches.map(env => env.HOME), homes);
  assert.deepEqual(transports.map(env => env.HOME), homes);
  assert.deepEqual(launches.map(env => env.KIRO_DATA_DIR), homes.map(home => join(home, process.platform === 'win32' ? 'AppData/Local/kiro-cli' : 'Library/Application Support/kiro-cli')));
  assert.deepEqual(env, before); assert.deepEqual(await readdir(join(dataDir, 'runtime')), []);
});
