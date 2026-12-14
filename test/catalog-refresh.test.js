import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApi } from '../src/api/server.js';
import { modelCatalog } from '../src/kiro/models.js';
import { AcpClient } from '../src/kiro/acp-client.js';
import { privateTestRoot } from './fixtures/private-path.mjs';

const otherIds = ['auto', 'deepseek-3.2', 'minimax-m2', 'qwen3-coder', 'gpt-5', 'gpt-5.1', 'gpt-5.2', 'gpt-5.3', 'glm-4.7'];
const claudeIds = ['claude-sonnet-3.5', 'claude-sonnet-3.7', 'claude-sonnet-4', 'claude-sonnet-4.5', 'claude-sonnet-4.6', 'claude-sonnet-5.5',
  'claude-opus-4', 'claude-opus-4.1', 'claude-opus-4.5', 'claude-opus-4.6', 'claude-opus-5.5', 'claude-haiku-3.5', 'claude-haiku-4.5'];
const catalogFor = ids => modelCatalog({ models: ids.map(model_id => ({ model_id, model_name: model_id })), default_model: 'auto' });
const body = model => ({ model, messages: [{ role: 'user', content: 'hello' }] });
async function setup(t, reloadCatalog) {
  const dataDir = await privateTestRoot(await mkdtemp(join(tmpdir(), 'kb-catalog-refresh-')));
  const catalog = catalogFor(otherIds), launchedModels = [], switchedModels = [];
  const api = createApi({ config: { dataDir, apiKey: 'local-test', promptTimeout: 3000 }, catalog, reloadCatalog,
    clientFactory: options => {
      launchedModels.push(options.args[options.args.indexOf('--model') + 1]);
      const client = new AcpClient({ ...options, timeout: 5000, command: process.execPath, args: [resolve('test/fixtures/fake-tools-acp.mjs'), options.args[2]] });
      const call = client.call.bind(client);
      client.call = (method, params, timeout) => { if (method === 'session/set_model') switchedModels.push(params.modelId); return call(method, params, timeout); };
      return client;
    } });
  await new Promise(resolve => api.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await api.close(); await rm(dataDir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${api.server.address().port}`;
  const request = (path, value, signal) => fetch(base + path, { method: value === undefined ? 'GET' : 'POST', signal,
    headers: { 'x-api-key': 'local-test', 'x-claude-code-session-id': 'catalog-refresh-session' }, body: value === undefined ? undefined : JSON.stringify(value) });
  return { api, catalog, launchedModels, switchedModels, request };
}

test('a missing canonical or dotted Desktop route refreshes nine stale models to twenty-two', async t => {
  for (const model of ['claude-sonnet-5-5', 'claude-sonnet-5.5']) {
    let reloads = 0;
    const h = await setup(t, async () => { reloads++; return catalogFor([...otherIds, ...claudeIds]); });
    assert.equal((await (await h.request('/claude-desktop/v1/models')).json()).data.length, 9);
    const response = await h.request('/claude-desktop/v1/messages/count_tokens', body(model));
    assert.equal(response.status, 200); assert.ok((await response.json()).input_tokens > 0);
    const refreshed = await (await h.request('/claude-desktop/v1/models')).json();
    assert.equal(refreshed.data.length, 22); assert.equal(new Set(refreshed.data.map(item => item.id)).size, 22);
    assert.ok(refreshed.data.some(item => item.id === 'claude-sonnet-5-5'));
    assert.equal(h.api.manager.catalog, h.catalog); assert.equal(h.catalog.desktopData.length, 22);
    assert.equal(reloads, 1); assert.deepEqual(h.launchedModels, []);
  }
});

test('concurrent missing Desktop routes share one catalog refresh', async t => {
  let release, reloads = 0;
  const held = new Promise(resolve => { release = resolve; });
  const h = await setup(t, async () => { reloads++; await held; return catalogFor([...otherIds, ...claudeIds]); });
  let received = 0, allBodies;
  const bodies = new Promise(resolve => { allBodies = resolve; });
  h.api.server.on('request', request => request.once('end', () => { if (++received === 4) allBodies(); }));
  const requests = ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-sonnet-5.5', 'claude-opus-5.5']
    .map(model => h.request('/claude-desktop/v1/messages/count_tokens', body(model)));
  try {
    await bodies; await new Promise(resolve => setImmediate(resolve));
    assert.equal(reloads, 1);
  } finally { release(); }
  const responses = await Promise.all(requests);
  assert.deepEqual(responses.map(response => response.status), [200, 200, 200, 200]);
  await Promise.all(responses.map(response => response.json()));
  assert.equal(reloads, 1); assert.deepEqual(h.launchedModels, []);
});

test('a route still missing after refresh returns the original 400 without starting ACP', async t => {
  let reloads = 0;
  const h = await setup(t, async () => { reloads++; return catalogFor(otherIds); });
  const response = await h.request('/claude-desktop/v1/messages', body('claude-sonnet-5-5'));
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.message, 'Unknown Claude Desktop model route');
  assert.equal(reloads, 1); assert.deepEqual(h.launchedModels, []);
});

test('a failed catalog refresh preserves the old directory and a later request can retry', async t => {
  let reloads = 0;
  const h = await setup(t, async () => {
    if (++reloads === 1) throw new Error('ECONNRESET');
    return catalogFor([...otherIds, ...claudeIds]);
  });
  const before = await (await h.request('/claude-desktop/v1/models')).json();
  const failed = await h.request('/claude-desktop/v1/messages/count_tokens', body('claude-sonnet-5-5'));
  assert.equal(failed.status, 502);
  assert.match((await failed.json()).error.message, /connection failed/);
  assert.deepEqual(await (await h.request('/claude-desktop/v1/models')).json(), before);
  assert.equal(reloads, 1); assert.equal(h.catalog.desktopData.length, 9);
  const next = await h.request('/claude-desktop/v1/messages/count_tokens', body('claude-sonnet-5-5'));
  assert.equal(next.status, 200); await next.json();
  assert.equal(reloads, 2); assert.equal(h.catalog.desktopData.length, 22); assert.deepEqual(h.launchedModels, []);
});

test('known Desktop routes and non-Desktop requests do not reload the catalog', async t => {
  let reloads = 0;
  const h = await setup(t, async () => { reloads++; throw new Error('must not reload known routes'); });
  assert.equal((await h.request('/claude-desktop/v1/models')).status, 200);
  const known = await h.request('/claude-desktop/v1/messages/count_tokens', body(h.catalog.desktopData[0].id));
  assert.equal(known.status, 200); await known.json();
  const cli = await h.request('/v1/messages/count_tokens', body('claude-sonnet-5-5'));
  assert.equal(cli.status, 200); await cli.json();
  assert.equal(reloads, 0); assert.deepEqual(h.launchedModels, []);
});

test('a Desktop message uses the refreshed native Kiro model through the existing manager', async t => {
  let reloads = 0;
  const h = await setup(t, async () => { reloads++; return catalogFor([...otherIds, ...claudeIds]); });
  const response = await h.request('/claude-desktop/v1/messages', body('claude-sonnet-5-5'));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).content[0].text, 'hello world');
  assert.deepEqual(h.launchedModels, ['claude-sonnet-5.5']);
  assert.equal(h.api.manager.catalog, h.catalog); assert.equal(reloads, 1);
});

test('disconnecting during catalog refresh never starts an ACP process', async t => {
  let release, entered, completed, disconnected;
  const held = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
  const done = new Promise(resolve => { completed = resolve; }), closed = new Promise(resolve => { disconnected = resolve; });
  const h = await setup(t, async () => { entered(); await held; return catalogFor([...otherIds, ...claudeIds]); });
  const handler = h.api.server.listeners('request')[0];
  h.api.server.removeListener('request', handler);
  h.api.server.on('request', (request, response) => { response.once('close', disconnected); void handler(request, response).finally(completed); });
  const controller = new AbortController();
  const pending = h.request('/claude-desktop/v1/messages', body('claude-sonnet-5-5'), controller.signal);
  try {
    await Promise.race([started, pending.then(() => assert.fail('request returned before its catalog refresh'))]);
    controller.abort(); await assert.rejects(pending, error => error.name === 'AbortError'); await closed;
    release(); await done;
    assert.deepEqual(h.launchedModels, []); assert.equal(h.api.manager.entries.size, 0);
  } finally { controller.abort(); release(); }
});

test('API shutdown waits for an in-flight catalog refresh to finish its cleanup', async t => {
  let entered, release, cleaned = false, closeResolved = false;
  const started = new Promise(resolve => { entered = resolve; }), held = new Promise(resolve => { release = resolve; });
  const h = await setup(t, async () => {
    entered();
    try { await held; return catalogFor([...otherIds, ...claudeIds]); }
    finally { cleaned = true; }
  });
  const request = h.request('/claude-desktop/v1/messages', body('claude-sonnet-5-5')).then(response => response.text(), error => error);
  await started;
  const serverClosed = new Promise(resolve => h.api.server.once('close', resolve));
  const closing = h.api.close().then(() => { closeResolved = true; });
  try {
    await serverClosed; await new Promise(resolve => setImmediate(resolve));
    assert.equal(closeResolved, false); assert.equal(cleaned, false); assert.deepEqual(h.launchedModels, []);
  } finally { release(); await closing; await request; }
  assert.equal(cleaned, true); assert.deepEqual(h.launchedModels, []);
});

test('catalog reassignment preserves a live synthetic route until an explicit model change', async t => {
  const fresh = catalogFor([...otherIds, ...claudeIds.filter(id => id !== 'claude-sonnet-3.5'), 'claude-sonnet-5']);
  let reloads = 0;
  const h = await setup(t, async () => { reloads++; return fresh; });
  const route = h.catalog.desktopData.find(item => item.kiroId === 'auto').id;
  assert.equal(fresh.desktopData.find(item => item.id === route).kiroId, 'claude-sonnet-5');
  const tools = [{ name: 'Probe', input_schema: { type: 'object', properties: {} } }], messages = body(route).messages;
  const first = await h.request('/claude-desktop/v1/messages', { model: route, tools, messages });
  assert.equal(first.status, 200);
  messages.push({ role: 'assistant', content: (await first.json()).content });
  const original = [...h.api.manager.entries.values()][0]; assert.equal(original.model, 'auto');
  const refresh = await h.request('/claude-desktop/v1/messages/count_tokens', body('claude-sonnet-5-5'));
  assert.equal(refresh.status, 200); await refresh.json(); assert.equal(reloads, 1);
  for (const [model, expected] of [[route, 'auto'], ['claude-opus-5-5', 'claude-opus-5.5'], [route, 'claude-sonnet-5']]) {
    messages.push({ role: 'user', content: 'continue' });
    const response = await h.request('/claude-desktop/v1/messages', { model, tools, messages });
    assert.equal(response.status, 200);
    messages.push({ role: 'assistant', content: (await response.json()).content });
    assert.equal([...h.api.manager.entries.values()][0], original); assert.equal(original.model, expected);
  }
  assert.deepEqual(h.launchedModels, ['auto']);
  assert.deepEqual(h.switchedModels, ['claude-opus-5.5', 'claude-sonnet-5']);
});
