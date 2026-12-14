import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createApi } from '../src/api/server.js';
import { AcpClient } from '../src/kiro/acp-client.js';
import { conversationKey } from '../src/conv/replay.js';
const body = { model: 'claude-test', system: 'rules', tools: [{ name: 'Probe', input_schema: { type: 'object', properties: { step: { type: 'integer' } } } }], messages: [{ role: 'user', content: 'USE_TOOL' }] };
const headers = agent => ({ 'x-claude-code-session-id': 'parent-session', ...(agent ? { 'x-claude-code-agent-id': agent } : {}) });
test('agent identity separates branches while preserving the existing main session key', () => {
  assert.equal(conversationKey(body, headers()), 'parent-session');
  assert.notEqual(conversationKey(body, headers('child')), conversationKey(body, headers()));
  assert.notEqual(conversationKey(body, headers('child')), conversationKey(body, headers('sibling')));
  assert.equal(conversationKey(body, headers('child')), conversationKey({ ...body, messages: [...body.messages, { role: 'user', content: 'continue' }] }, headers('child')));
});
test('same-session agents acquire concurrently and resume their own held tools', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'kb-agent-'));
  const api = createApi({ config: { dataDir, apiKey: 'test', maxProcesses: 4, promptTimeout: 5000, turnTimeout: 10000, toolTimeout: 10000 }, catalog: { data: [{ id: 'claude-test', kiroId: 'test' }] }, clientFactory: options => new AcpClient({ ...options, command: process.execPath, args: [resolve('test/fixtures/fake-tools-acp.mjs'), options.args[2]] }) });
  await new Promise(r => api.server.listen(0, '127.0.0.1', r));
  t.after(async () => { await api.close(); await rm(dataDir, { recursive: true, force: true }); });
  const request = async (agent, messages = body.messages) => {
    const res = await fetch(`http://127.0.0.1:${api.server.address().port}/v1/messages`, { method: 'POST', headers: { 'x-api-key': 'test', ...headers(agent) }, body: JSON.stringify({ ...body, messages }) });
    return { status: res.status, body: await res.json() };
  };
  const first = await Promise.all([request(), request('child'), request('sibling')]);
  assert.deepEqual(first.map(r => r.status), [200, 200, 200]);
  assert.equal(api.manager.entries.size, 3);
  const ids = first.map(r => r.body.content.find(b => b.type === 'tool_use').id);
  assert.equal(new Set(ids).size, 3);
  const original = [...api.manager.entries.values()];
  const next = await Promise.all(first.map((r, i) => request([undefined, 'child', 'sibling'][i], [...body.messages, { role: 'assistant', content: r.body.content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: ids[i], content: `branch-${i}` }] }])));
  assert.deepEqual(next.map(r => r.status), [200, 200, 200]);
  next.forEach((r, i) => { assert.equal(r.body.stop_reason, 'end_turn'); assert.ok(JSON.stringify(r.body.content).includes(`branch-${i}`)); });
  assert.deepEqual([...api.manager.entries.values()], original);
  // Still reject duplicate in-flight requests within one agent.
  const acquired = await api.manager.acquire(body, headers('duplicate'));
  await assert.rejects(api.manager.acquire(body, headers('duplicate')), { status: 409 });
  await api.manager.release(acquired.key, acquired.conversation);
});
