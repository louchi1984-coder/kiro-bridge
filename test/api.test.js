import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApi } from '../src/api/server.js';
import { AcpClient } from '../src/kiro/acp-client.js';
import { createAgent } from '../src/kiro/agent-files.js';
import { modelCatalog } from '../src/kiro/models.js';
import { loadConfig } from '../src/config.js';
import { promptBlocks, errorInfo } from '../src/api/anthropic.js';
import { privateTestRoot, assertPrivateFile } from './fixtures/private-path.mjs';
const catalog = modelCatalog({ models: [{ model_id: 'actual', model_name: 'Actual', context_window_tokens: 1000, rate_multiplier: 1 }], default_model: 'actual' });
async function setup(t) {
  const dataDir = await privateTestRoot(await mkdtemp(join(tmpdir(), 'kb-test-')));
  // Keep startup generous and exercise the deadline only for tool-bearing turns.
  const api = createApi({ config: { dataDir, apiKey: 'test-secret', maxProcesses: 4, promptTimeout: 500, turnTimeout: 500 }, catalog, clientFactory: options => new AcpClient({ ...options, timeout: 5000, command: process.execPath, args: [resolve('test/fixtures/fake-acp.mjs')] }), pingMs: 25 });
  await new Promise(r => api.server.listen(0, '127.0.0.1', r));
  t.after(async () => { await api.close(); await rm(dataDir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${api.server.address().port}`;
  const request = (path, body, headers = { 'x-api-key': 'test-secret' }) => fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { request, base, dataDir, api };
}
const body = (text = 'hi', stream = false) => ({ model: 'claude-kiro-actual', messages: [{ role: 'user', content: text }], stream });
test('auth, models, hello, count tokens and beta URL', async t => {
  const { request, base } = await setup(t);
  assert.equal((await request('/v1/models', undefined, {})).status, 401);
  assert.equal((await request('/v1/models', undefined, { 'x-api-key': 'wrong' })).status, 401);
  const models = await (await request('/v1/models?limit=1000')).json(); assert.equal(models.data[0].id, 'claude-kiro-actual'); assert.equal(models.data[0].kiroId, undefined);
  assert.equal((await fetch(base + '/api/hello', { method: 'HEAD', headers: { authorization: 'Bearer test-secret' } })).status, 200);
  assert.ok((await (await request('/v1/messages/count_tokens', body())).json()).input_tokens > 0);
  const response = await request('/v1/messages?beta=true', body(), { authorization: 'Bearer test-secret' }); assert.equal(response.status, 200); assert.equal((await response.json()).content[0].text, 'hello world');
});
test('SSE arrives before prompt completion, heartbeat and complete ordered sequence', async t => {
  const { request } = await setup(t); const response = await request('/v1/messages', body('hi', true));
  const reader = response.body.getReader(); const first = new TextDecoder().decode((await reader.read()).value); assert.ok(first.includes('message_start')); assert.ok(!first.includes('message_stop'));
  let text = first; while (true) { const next = await reader.read(); if (next.done) break; text += new TextDecoder().decode(next.value); }
  const events = text.split('\n\n').filter(Boolean).map(block => JSON.parse(block.split('\ndata: ')[1]));
  assert.ok(events.some(e => e.type === 'ping')); assert.equal(events.at(-1).type, 'message_stop');
  assert.equal(events.filter(e => e.type === 'content_block_delta').map(e => e.delta.text).join(''), 'hello world');
  assert.equal(events.filter(e => e.type === 'content_block_start').length, 1);
  assert.ok(events.findIndex(e => e.type === 'content_block_stop') < events.findIndex(e => e.type === 'message_delta'));
});
test('crash, timeout, malformed requests, post-stream errors and cleanup', async t => {
  const { request, dataDir, api } = await setup(t);
  const crash = await request('/v1/messages', body('CRASH')); assert.equal(crash.status, 529); assert.equal(crash.headers.get('x-should-retry'), 'true');
  const timeout = await request('/v1/messages', { ...body('TIMEOUT'), tools: [{ name: 'Probe', input_schema: { type: 'object' } }] }); assert.equal(timeout.status, 500);
  const streamed = await request('/v1/messages', body('CRASH', true)); assert.ok((await streamed.text()).includes('event: error'));
  assert.equal((await request('/v1/messages', { messages: [] })).status, 400);
  const toolBody = { ...body(), tools: [{ name: 'Bash', input_schema: { type: 'object' } }] }; assert.equal((await request('/v1/messages', toolBody)).status, 200);
  assert.equal((await request('/v1/messages', body())).status, 200);
  await api.close();
  assert.deepEqual(await readdir(join(dataDir, 'workspace/.kiro/agents')), []);
});
test('agent file is local, exclusive, restricted and removable', async t => {
  const dataDir = await privateTestRoot(await mkdtemp(join(tmpdir(), 'kb-agent-'))); t.after(() => rm(dataDir, { recursive: true, force: true }));
  const agent = await createAgent(dataDir, 'test', 'http://127.0.0.1:123/mcp/test');
  const config = JSON.parse(await readFile(agent.path, 'utf8')); assert.equal(config.mcpServers.cc.timeout, 3600000); assert.equal(config.mcpServers.cc.headers.Authorization, 'Bearer ${KB_MCP_TOKEN}'); assert.deepEqual(config.tools, ['@cc']); await assertPrivateFile(agent.path); await agent.remove();
});
test('ACP permission rejection and process exit pending rejection', async () => {
  const client = new AcpClient({ command: process.execPath, args: [resolve('test/fixtures/fake-acp.mjs')] });
  try { await client.initialize(); const result = await client.call('session/prompt', { prompt: [{ text: 'PERMISSION' }] }); assert.equal(result.outcome.optionId, 'deny'); }
  finally { await client.close(); }
});
test('system, image and unknown field conversion; error mapping', () => {
  const blocks = promptBlocks({ system: [{ text: 'rules' }], messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YWJj' } }, { type: 'text', text: 'look' }] }] });
  assert.ok(blocks[0].text.includes('rules')); assert.deepEqual(blocks.find(b => b.type === 'image'), { type: 'image', data: 'YWJj', mimeType: 'image/png' }); assert.equal(errorInfo(new Error('quota exceeded')).status, 429); assert.equal(errorInfo(new Error('not logged in')).status, 401);
});

test('missing executable rejects and closes without hanging', { timeout: 3000 }, async () => {
  const client = new AcpClient({ command: '/nonexistent-kb-command' });
  await assert.rejects(client.initialize(), error => error.code === 'ENOENT'); await client.close();
});
test('config secret persists with 600 mode, invalid ports rejected', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-config-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const config = await loadConfig({ KB_DATA_DIR: dir, HTTPS_PROXY: 'http://127.0.0.1:7892', HTTP_PROXY: 'http://127.0.0.1:7892', ALL_PROXY: 'http://127.0.0.1:7892' });
  assert.equal(config.command, 'kiro-cli-chat', 'runtime must use the same SQLite auth engine as account switching');
  assert.equal(config.kiroEnv.HTTPS_PROXY, 'http://127.0.0.1:7892');
  assert.ok(config.kiroEnv.NO_PROXY.includes('127.0.0.1'));
  assert.equal(config.kiroEnv.no_proxy, config.kiroEnv.NO_PROXY);
  assert.equal(config.apiKey, (await loadConfig({ KB_DATA_DIR: dir })).apiKey);
  await assertPrivateFile(join(dir, 'config.json'));
  await assert.rejects(loadConfig({ KB_DATA_DIR: dir, KB_PORT: '-1' }));
});
test('credits accumulate and persist between requests', async t => {
  const { request, dataDir, api } = await setup(t);
  await (await request('/v1/messages', body())).json(); await (await request('/v1/messages', body())).json();
  await api.close(); // Await the background usage write before reading the persisted total.
  assert.equal(JSON.parse(await readFile(join(dataDir, 'usage.json'), 'utf8')).credits, 0.25);
});

test('client disconnect cancels and removes its generated agent', async t => {
  const { request, dataDir } = await setup(t);
  const response = await request('/v1/messages', body('TIMEOUT', true));
  const reader = response.body.getReader(); await reader.read(); await reader.cancel();
  const deadline = Date.now() + 2000;
  while ((await readdir(join(dataDir, 'workspace/.kiro/agents'))).length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(await readdir(join(dataDir, 'workspace/.kiro/agents')), []);
});
test('active requests do not impose a process limit or leak processes after disconnect', async t => {
  const { request, dataDir } = await setup(t);
  const tools = [{ name: 'Probe', input_schema: { type: 'object', properties: {} } }];
  const responses = await Promise.all(Array.from({ length: 4 }, (_, i) => request('/v1/messages', { ...body(`TIMEOUT ${i}`, true), tools })));
  const excess = await request('/v1/messages', { ...body(), tools }); assert.equal(excess.status, 200); await excess.json();
  await Promise.all(responses.map(response => response.body.cancel()));
  const deadline = Date.now() + 2000;
  while ((await readdir(join(dataDir, 'workspace/.kiro/agents'))).length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal((await request('/v1/messages', body())).status, 200);
});

test('generic ACP failures retain bounded private diagnostics without exposing them to clients', async t => {
  const { request, dataDir } = await setup(t);
  const response = await request('/v1/messages', body('INTERNAL_ERROR'));
  assert.equal(response.status, 500);
  assert.ok(!(await response.text()).includes('PRIVATE_'));
  const dir = join(dataDir, 'diagnostics');
  const files = await readdir(dir); assert.equal(files.length, 1);
  const path = join(dir, files[0]);
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(saved.code, -32603);
  assert.ok(saved.data.includes('PRIVATE_ERROR_DATA'));
  assert.ok(saved.stderr.endsWith('PRIVATE_UPSTREAM_REASON'));
  assert.equal(saved.stderr.length, 16384);
  await assertPrivateFile(path);
  const info = await stat(dir); assert.ok(info.isDirectory());
  if (process.platform !== 'win32') assert.equal(info.mode & 0o777, 0o700);
});

test('quota failures return a non-retryable HTTP error and a readable SSE error', async t => {
  const { request } = await setup(t);
  const response = await request('/v1/messages', body('QUOTA_ERROR'));
  assert.equal(response.status, 400);
  assert.equal(response.headers.get('x-should-retry'), 'false');
  assert.match((await response.json()).error.message, /monthly usage limit/);
  const stream = await request('/v1/messages', body('QUOTA_ERROR', true));
  const text = await stream.text();
  assert.ok(text.includes('event: error'));
  assert.ok(text.includes('invalid_request_error'));
  assert.ok(text.includes('monthly usage limit'));
  assert.ok(!text.includes('overloaded_error'));
});

for (const [marker, status, type, message, retry] of [
  ['NETWORK_ERROR', 502, 'api_error', /connection failed/, null],
  ['MODEL_ERROR', 400, 'invalid_request_error', /model is unavailable/, 'false'],
  ['SUSPENDED_ERROR', 403, 'permission_error', /account is suspended/, 'false'],
  ['OVERLOADED_ERROR', 529, 'overloaded_error', /service is busy/, 'true'],
]) test(`${marker} reaches JSON and SSE clients without private upstream content`, async t => {
  const { request } = await setup(t);
  const response = await request('/v1/messages', body(marker));
  assert.equal(response.status, status); assert.equal(response.headers.get('x-should-retry'), retry);
  const result = await response.json(); assert.equal(result.error.type, type); assert.match(result.error.message, message);
  assert.ok(!JSON.stringify(result).includes('PRIVATE'));
  const streamed = await request('/v1/messages', body(marker, true));
  const output = await streamed.text();
  const event = output.split('\n\n').find(block => block.startsWith('event: error\n'));
  assert.ok(event, output);
  const error = JSON.parse(event.split('\ndata: ')[1]).error;
  assert.equal(error.type, type); assert.match(error.message, message);
  assert.ok(!output.includes('PRIVATE')); assert.ok(!output.includes('event: message_stop'));
});
