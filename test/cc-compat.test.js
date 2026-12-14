import test from 'node:test';
import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CcResponse } from '../src/cc-switch/response.js';
import { compatJson } from '../src/cc-switch/native.js';
import { MessageWriter } from '../src/api/anthropic.js';
import { modelCatalog } from '../src/kiro/models.js';
import { createApi } from '../src/api/server.js';
import { AcpClient } from '../src/kiro/acp-client.js';

const raw = { models: [
  { model_id: 'auto', model_name: 'Auto', context_window_tokens: 200000 },
  { model_id: 'claude-sonnet-5.5', model_name: 'Sonnet 5.5', context_window_tokens: 1000000 },
  { model_id: 'some-other-model', model_name: 'Other', context_window_tokens: 128000 },
] };
test('upstream Desktop routes are stable, collision-free and profile-valid for every Kiro model', () => {
  const a = modelCatalog(raw), b = modelCatalog({ models: [...raw.models].reverse() });
  assert.deepEqual(a.desktopData, b.desktopData);
  assert.equal(new Set(a.desktopData.map(m => m.id)).size, raw.models.length);
  assert.equal(a.desktopData.find(m => m.kiroId === 'claude-sonnet-5.5').id, 'claude-sonnet-5-5');
  const profile = compatJson('profile', { baseUrl: 'http://127.0.0.1:1/claude-desktop', apiKey: 'test', models: a.desktopData.map(m => m.inferenceModel) });
  assert.equal(profile.inferenceModels.length, raw.models.length);
  assert.deepEqual(profile.coworkEgressAllowedHosts, ['*']);
  assert.ok(profile.inferenceModels.find(m => m.name === 'claude-sonnet-5-5').supports1m);
  assert.ok(!profile.inferenceModels.find(m => m.labelOverride.endsWith('Auto')).supports1m);
});

async function server(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'kb-cc-')), trace = join(dataDir, 'trace.jsonl');
  let launches = 0; const selectedModels = [];
  const api = createApi({ catalog: modelCatalog(raw), config: { dataDir, apiKey: 'test', defaultModel: 'claude-sonnet-5.5', maxProcesses: 1, promptTimeout: 1000, kiroEnv: { ...process.env, KB_FAKE_TRACE: trace } },
    clientFactory: options => { launches++; selectedModels.push(options.args[options.args.indexOf('--model') + 1]); return new AcpClient({ ...options, command: process.execPath, args: [resolve('test/fixtures/fake-tools-acp.mjs'), options.args[2]] }); } });
  await new Promise(resolve => api.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await api.close(); await rm(dataDir, { recursive: true, force: true }); });
  const request = (path, body) => fetch(`http://127.0.0.1:${api.server.address().port}${path}`, { method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer test', 'x-claude-code-session-id': 'same-session' }, body: body ? JSON.stringify(body) : undefined });
  return { api, trace, request, selectedModels, launches: () => launches };
}
test('Desktop endpoint exposes safe models, preserves default and rejects unknown models before ACP', async t => {
  const h = await server(t);
  const data = (await (await h.request('/claude-desktop/v1/models')).json()).data;
  assert.equal(data[0].id, 'claude-sonnet-5-5'); assert.equal(data.length, raw.models.length);
  assert.ok(data.every(m => !Object.hasOwn(m, 'kiroId')));
  assert.ok((await (await h.request('/v1/models')).json()).data.some(m => m.id === 'claude-kiro-auto'));
  assert.equal((await h.request('/claude-desktop/v1/messages', { model: 'unknown', messages: [{ role: 'user', content: 'hi' }] })).status, 400);
  assert.equal(h.launches(), 0);
  const response = await (await h.request('/claude-desktop/v1/messages', { model: data.find(m => m.display_name.endsWith('Other')).id, messages: [{ role: 'user', content: 'hi' }] })).json();
  assert.equal(response.content[0].text, 'hello world');
  assert.deepEqual(h.selectedModels, ['some-other-model']);
});
test('real manager reuses the ACP session after interleaved blocks and changed billing metadata', async t => {
  const h = await server(t);
  const original = { role: 'user', content: 'INTERLEAVE' };
  const base = { model: 'claude-sonnet-5.5', tools: [{ name: 'Probe', input_schema: { type: 'object' } }], thinking: { type: 'adaptive' } };
  const response = await (await h.request('/claude-desktop/v1/messages', { ...base, system: 'x-anthropic-billing-header: cch=aaa;\n\nRules', messages: [original] })).json();
  assert.deepEqual(response.content.map(b => b.type), ['text', 'thinking', 'text']);
  const second = await h.request('/claude-desktop/v1/messages', { ...base, system: 'x-anthropic-billing-header: cch=bbb;\n\nRules', messages: [original, { role: 'assistant', content: response.content }, { role: 'user', content: 'again' }] });
  assert.equal(second.status, 200); await second.json();
  assert.equal(h.launches(), 1);
  const records = (await readFile(h.trace, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(records.length, 2); assert.equal(records[0].pid, records[1].pid);
  assert.ok(!JSON.stringify(records).includes('x-anthropic-billing-header'));
  assert.ok(!JSON.stringify(records[1]).includes('conversation_history'));
});
test('converter crash fails the pending response without a success terminal', async t => {
  const events = [];
  const converter = new CcResponse({ id: 'msg_test', model: 'claude-sonnet-5.5', inputTokens: 1, onEvent: event => events.push(event) });
  t.after(() => converter.cancel()); await converter.ready;
  const closed = once(converter.child, 'close'); converter.child.kill();
  await assert.rejects(converter.done, /failed/); await closed;
  assert.ok(!events.some(e => e.type === 'message_stop'));
});
test('cancelling a response terminates its native converter', async () => {
  const converter = new CcResponse({ id: 'msg_test', model: 'claude-sonnet-5.5', inputTokens: 1, onEvent: () => {} });
  await converter.ready; const closed = once(converter.child, 'close'); converter.cancel();
  await assert.rejects(converter.done, /cancelled/); await closed;
  assert.equal(converter.child.killed, true);
});
test('terminal events are withheld until history/checkpoint release; content remains available', async () => {
  const res = new EventEmitter(); res.output = ''; res.writeHead = () => {}; res.flushHeaders = () => {};
  res.write = text => { res.output += text; }; res.end = () => { res.writableEnded = true; res.emit('close'); };
  const writer = new MessageWriter(res, { stream: true, messages: [] }, 20); writer.deferFinish = true;
  await writer.ready(); writer.chunk('中文🙂'); await writer.finish();
  assert.equal(writer.message.content[0].text, '中文🙂'); assert.ok(!res.output.includes('message_stop'));
  assert.equal(res.writableEnded, undefined);
  writer.deferFinish = false; await writer.finish();
  assert.equal(res.writableEnded, true); assert.equal(res.output.match(/event: message_stop/g).length, 1);
});
