import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { EventEmitter } from 'node:events';
import { createApi } from '../src/api/server.js';
import { AcpClient } from '../src/kiro/acp-client.js';
import { loadConfig } from '../src/config.js';
import { effortCommand } from '../src/kiro/effort.js';

async function setup(t, unsupported = false) {
  const dataDir = await mkdtemp(join(tmpdir(), 'kb-effort-')), trace = join(dataDir, 'trace.jsonl'), apis = [];
  const path = join(dataDir, 'config.json'); let launches = 0, loads = 0;
  const saveDefault = level => writeFile(path, JSON.stringify({ apiKey: 'test', defaultEffort: level }), { mode: 0o600 });
  await saveDefault('medium');
  async function start() {
    const config = await loadConfig({ ...process.env, KB_DATA_DIR: dataDir, KB_FAKE_TRACE: trace, KB_FAKE_NO_EFFORT: unsupported ? '1' : '0' });
    const api = createApi({ config, catalog: { data: [{ id: 'claude-test', kiroId: 'test' }], desktopData: [{ id: 'claude-test', kiroId: 'test' }] }, clientFactory: options => {
      launches++;
      const client = new AcpClient({ ...options, command: process.execPath, args: [resolve('test/fixtures/fake-tools-acp.mjs'), options.args[2]] });
      const call = client.call.bind(client); client.call = (method, ...args) => { if (method === 'session/load') loads++; return call(method, ...args); }; return client;
    } });
    await new Promise(resolve => api.server.listen(0, '127.0.0.1', resolve)); apis.push(api);
    const request = async (messages, effort) => {
      const response = await fetch(`http://127.0.0.1:${api.server.address().port}/claude-desktop/v1/messages`, { method: 'POST', headers: { 'x-api-key': 'test', 'x-claude-code-session-id': 'effort-session' }, body: JSON.stringify({ model: 'claude-test', tools: [{ name: 'Probe', input_schema: { type: 'object' } }], messages, output_config: { effort } }) });
      return { status: response.status, body: await response.json() };
    };
    return { api, request };
  }
  t.after(async () => { for (const api of apis) await api.close(); await rm(dataDir, { recursive: true, force: true }); });
  return { start, saveDefault, launches: () => launches, loads: () => loads, events: async () => (await readFile(trace, 'utf8')).trim().split('\n').map(JSON.parse) };
}
const user = content => ({ role: 'user', content });
const append = (messages, response, text) => messages.push({ role: 'assistant', content: response.body.content }, user(text));

test('Desktop effort selections map one-to-one to Kiro without rebuilding the conversation', async t => {
  const h = await setup(t), { request } = await h.start(), messages = [user('hello')];
  const levels = ['low', 'medium', 'high', 'xhigh', 'max'];
  for (const level of levels) {
    const response = await request(messages, level);
    assert.equal(response.status, 200);
    append(messages, response, 'continue');
  }
  assert.deepEqual((await h.events()).filter(x => x.level).map(x => x.level), levels);
  assert.equal(h.launches(), 1);
});

test('only client effort applies, ignores legacy App defaults, and reapplies client selection after load', async t => {
  const h = await setup(t), a = await h.start(), messages = [user('hello')];
  let response = await a.request(messages); assert.equal(response.status, 200);
  assert.equal((await h.events()).filter(x => x.level).length, 0);
  append(messages, response, 'continue');
  response = await a.request(messages, 'max'); assert.equal(response.status, 200);
  await h.saveDefault('low'); append(messages, response, 'another turn');
  response = await a.request(messages); assert.equal(response.status, 200); assert.equal(h.launches(), 1);
  assert.deepEqual((await h.events()).filter(x => x.level).map(x => x.level), ['max']);
  await a.api.close(); const b = await h.start(); append(messages, response, 'after restart');
  response = await b.request(messages, 'low'); assert.equal(response.status, 200); assert.equal(h.loads(), 1);
  assert.deepEqual((await h.events()).filter(x => x.level).map(x => x.level), ['max', 'low']);
  assert.ok(!JSON.stringify((await h.events()).filter(x => x.method === 'prompt').at(-1)).includes('conversation_history'));
  await h.saveDefault(undefined); append(messages, response, 'keep current effort');
  await b.request(messages); assert.equal((await h.events()).filter(x => x.level).length, 2);
});

test('tool results retain effort until the next prompt and preserve the original suspended round', async t => {
  const h = await setup(t), { request } = await h.start(), messages = [user('USE_TOOL TWO_TOOLS')];
  let response = await request(messages, 'high');
  for (let i = 0; i < 2; i++) {
    assert.equal(response.body.stop_reason, 'tool_use');
    const tool = response.body.content.find(x => x.type === 'tool_use');
    append(messages, response, [{ type: 'tool_result', tool_use_id: tool.id, content: 'ok' }]);
    response = await request(messages, 'max');
  }
  assert.equal(response.body.stop_reason, 'end_turn');
  assert.equal((await h.events()).filter(x => x.method === 'prompt').length, 1);
  assert.deepEqual((await h.events()).filter(x => x.level).map(x => x.level), ['high']);
  append(messages, response, 'next user turn'); await request(messages, 'max');
  assert.deepEqual((await h.events()).filter(x => x.level).map(x => x.level), ['high', 'max']);
  assert.equal(h.launches(), 1);
});

test('unsupported models ignore legacy App defaults but reject explicit client effort; invalid levels never launch Kiro', async t => {
  const h = await setup(t, true), { request } = await h.start(), messages = [user('hello')];
  assert.equal((await request(messages, 'turbo')).status, 400); assert.equal(h.launches(), 0);
  const first = await request(messages); assert.equal(first.status, 200);
  append(messages, first, 'continue'); assert.equal((await request(messages, 'high')).status, 400);
  assert.equal((await h.events()).filter(x => x.method === 'prompt').length, 1);
  assert.equal((await request(messages)).status, 200, 'rejected effort releases busy reservation');
});

test('effort needs matching metadata even when the command says success, and cleans up on rejection/timeout', async () => {
  const client = new EventEmitter();
  client.call = async () => ({ success: true });
  const pending = effortCommand(client, 's', 'high', 25);
  client.emit('notification', { method: '_kiro.dev/metadata', params: { sessionId: 'other', reasoning: { effort: 'high' } } });
  await assert.rejects(pending, /did not confirm/); assert.equal(client.listenerCount('notification'), 0);
  client.call = async () => ({ success: false });
  await assert.rejects(effortCommand(client, 's', 'high', 25), { status: 400 });
  assert.equal(client.listenerCount('notification'), 0);
});
