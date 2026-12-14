import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApi } from '../src/api/server.js';
import { AcpClient } from '../src/kiro/acp-client.js';
import { modelCatalog } from '../src/kiro/models.js';
import { normalizeMessage, prefixMatches } from '../src/conv/replay.js';
const catalog = modelCatalog({ models: [{ model_id: 'actual', model_name: 'Actual', context_window_tokens: 1000, rate_multiplier: 1 }], default_model: 'actual' });
async function events(t, extra) {
  const dataDir = await mkdtemp(join(tmpdir(), 'kb-think-'));
  const api = createApi({ config: { dataDir, apiKey: 'k', maxProcesses: 4, promptTimeout: 1000 }, catalog, clientFactory: options => new AcpClient({ ...options, command: process.execPath, args: [resolve('test/fixtures/fake-acp.mjs')] }), pingMs: 20 });
  await new Promise(r => api.server.listen(0, '127.0.0.1', r)); t.after(async () => { await api.close(); await rm(dataDir, { recursive: true, force: true }); });
  const res = await fetch(`http://127.0.0.1:${api.server.address().port}/v1/messages`, { method: 'POST', headers: { 'x-api-key': 'k' }, body: JSON.stringify({ model: 'claude-kiro-actual', stream: true, messages: [{ role: 'user', content: 'THINK' }], ...extra }) });
  return (await res.text()).trim().split('\n\n').map(block => JSON.parse(block.split('\ndata: ')[1]));
}
test('reasoning is streamed as a thinking block before the text when the client enabled thinking', async t => {
  const list = await events(t, { thinking: { type: 'enabled', budget_tokens: 1000 } });
  const starts = list.filter(e => e.type === 'content_block_start');
  assert.deepEqual(starts.map(e => [e.index, e.content_block.type]), [[0, 'thinking'], [1, 'text']]);
  assert.equal(list.find(e => e.delta?.type === 'thinking_delta').delta.thinking, 'pondering');
  assert.equal(list.filter(e => e.delta?.type === 'text_delta').map(e => e.delta.text).join(''), 'hello world');
  assert.deepEqual(list.filter(e => e.type === 'content_block_stop').map(e => e.index), [0, 1]);
  assert.equal(list.at(-1).type, 'message_stop');
});
test('reasoning is not forwarded unless thinking was requested', async t => {
  const list = await events(t, {});
  assert.ok(!list.some(e => e.delta?.type === 'thinking_delta' || e.content_block?.type === 'thinking'));
  assert.deepEqual(list.filter(e => e.type === 'content_block_start').map(e => e.index), [0]);
});
test('thinking blocks never take part in history matching', () => {
  const stored = [normalizeMessage({ role: 'assistant', content: [{ type: 'text', text: 'answer' }] })];
  assert.ok(prefixMatches(stored, [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'x', signature: '' }, { type: 'text', text: 'answer' }] }]));
});
