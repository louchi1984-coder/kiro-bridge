import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createApi } from '../src/api/server.js';
import { AcpClient } from '../src/kiro/acp-client.js';
import { privateTestRoot, assertPrivateFile } from './fixtures/private-path.mjs';

const tools = [{ name: 'Probe', input_schema: { type: 'object', properties: {} } }];
const user = content => ({ role: 'user', content });
test('restart hides internal steering receipts and ignores steeringIds in a legacy checkpoint', async t => {
  const h = await setup(t), a = await h.start({ KB_FAKE_STEERING_RECEIPT: '1' });
  const messages = [user('USE_TOOL')], first = await a.request(messages);
  const extra = { system: 'rules\n# Environment update\nNew working directory' };
  messages.push({ role: 'assistant', content: first.content }, user([{ type: 'tool_result', tool_use_id: first.content.find(b => b.type === 'tool_use').id, content: 'ok' }]));
  const end = await a.request(messages, extra);
  assert.equal(end.content[0].text, '{"content":[{"type":"text","text":"ok"}],"isError":false}\n');
  messages.push({ role: 'assistant', content: end.content }, user('REPEAT_RECEIPT'));
  await a.api.close();
  const [file] = await readdir(join(h.dataDir, 'sessions')), path = join(h.dataDir, 'sessions', file);
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(saved.version, 1);
  assert.ok(!Object.hasOwn(saved, 'steeringIds'));
  await writeFile(path, JSON.stringify({ ...saved, steeringIds: ['steer-132e7efa5c9d4289b1294ba7684febc7'] }), { mode: 0o600 });
  const b = await h.start(), next = await b.request(messages, extra);
  assert.equal(next.content[0].text, 'answer\n');
  assert.ok(!Object.hasOwn(JSON.parse(await readFile(path, 'utf8')), 'steeringIds'));
  assert.equal(h.loads.length, 1);
  assert.ok(!JSON.stringify((await h.prompts()).at(-1).prompt).includes('conversation_history'));
});
async function setup(t) {
  const dataDir = await privateTestRoot(await mkdtemp(join(tmpdir(), 'kb-persist-'))); const apis = [], loads = [];
  const trace = join(dataDir, 'trace.jsonl');
  async function start(extraEnv = {}) {
    const api = createApi({ config: { dataDir, apiKey: 'k', maxProcesses: 4, promptTimeout: 1000, turnTimeout: 1000, kiroEnv: { ...process.env, KB_FAKE_TRACE: trace, ...extraEnv } }, catalog: { data: [{ id: 'claude-test', kiroId: 'test' }] }, clientFactory: options => {
      const c = new AcpClient({ ...options, command: process.execPath, args: [resolve('test/fixtures/fake-tools-acp.mjs'), options.args[2]] });
      const call = c.call.bind(c); c.call = (method, params, timeout) => { if (method === 'session/load') loads.push(params.sessionId); return call(method, params, timeout); }; return c;
    } });
    await new Promise(r => api.server.listen(0, '127.0.0.1', r)); apis.push(api);
    const request = async (messages, extra = {}, id = 's1') => {
      const res = await fetch(`http://127.0.0.1:${api.server.address().port}/v1/messages`, { method: 'POST', headers: { 'x-api-key': 'k', 'x-claude-code-session-id': id }, body: JSON.stringify({ model: 'claude-test', system: 'rules', tools, messages, ...extra }) });
      assert.equal(res.status, 200); return res.json();
    };
    return { api, request };
  }
  t.after(async () => { for (const api of apis) await api.close(); await rm(dataDir, { recursive: true, force: true }); });
  return { start, dataDir, loads, prompts: async () => (await readFile(trace, 'utf8')).trim().split('\n').map(JSON.parse) };
}
test('bridge restart restores a completed turn and tools on a new port/token without replay', async t => {
  const h = await setup(t); const a = await h.start(); const messages = [user('private-history-marker')];
  const first = await a.request(messages); messages.push({ role: 'assistant', content: first.content }, user('USE_TOOL'));
  const files = await readdir(join(h.dataDir, 'sessions')); assert.equal(files.length, 1);
  const path = join(h.dataDir, 'sessions', files[0]); const saved = await readFile(path, 'utf8');
  assert.ok(!saved.includes('private-history-marker')); await assertPrivateFile(path);
  const old = [...a.api.manager.entries.values()][0], agentPath = old.agent.path, agentConfig = await readFile(agentPath, 'utf8');
  await a.api.close();
  // A bridge crash can leave this generated file behind. Loading must refresh its endpoint.
  await writeFile(agentPath, agentConfig, { mode: 0o600 }); const b = await h.start();
  const next = await b.request(messages); assert.equal(next.stop_reason, 'tool_use'); assert.equal(h.loads.length, 1);
  assert.ok(!JSON.stringify((await h.prompts()).at(-1).prompt).includes('conversation_history'));
  assert.deepEqual(await readdir(join(h.dataDir, 'sessions')), [], 'held tool must not have a recoverable checkpoint');
  const call = next.content.find(x => x.type === 'tool_use');
  messages.push({ role: 'assistant', content: next.content }, user([{ type: 'tool_result', tool_use_id: call.id, content: 'new endpoint works' }]));
  assert.equal((await b.request(messages)).stop_reason, 'end_turn');
});
test('checkpoint IO rejects overlapping requests for the same session but allows other sessions', async t => {
  const h = await setup(t); const { api } = await h.start(); api.manager.config.maxProcesses = 1;
  let proceed, entered; const gate = new Promise(r => proceed = r), ready = new Promise(r => entered = r);
  const read = api.manager.store.read.bind(api.manager.store);
  api.manager.store.read = async (...args) => { entered(); await gate; return read(...args); };
  const body = { model: 'claude-test', system: 'rules', tools, messages: [user('hello')] };
  const pending = api.manager.acquire(body, { 'x-claude-code-session-id': 'one' });
  try {
    await ready;
    await assert.rejects(api.manager.acquire(body, { 'x-claude-code-session-id': 'one' }), { status: 409 });
    const other = api.manager.acquire(body, { 'x-claude-code-session-id': 'two' });
    proceed(); await other;
  } finally { proceed(); await pending; }
  assert.equal(api.manager.entries.size, 2);
});
test('explicit process removal loads matching history; load failure falls back to a fresh process and replay', async t => {
  const h = await setup(t); const a = await h.start(); const messages = [user('hello')]; const first = await a.request(messages);
  messages.push({ role: 'assistant', content: first.content }, user('continue'));
  await a.api.manager.remove(...[...a.api.manager.entries][0]); const second = await a.request(messages); assert.equal(h.loads.length, 1);
  assert.ok(!JSON.stringify((await h.prompts()).at(-1).prompt).includes('conversation_history'));
  messages.push({ role: 'assistant', content: second.content }, user('after missing Kiro session'));
  await a.api.close(); const b = await h.start({ KB_FAKE_LOAD_FAIL: '1' }); await b.request(messages);
  assert.equal(h.loads.length, 2); assert.ok(JSON.stringify((await h.prompts()).at(-1).prompt).includes('conversation_history'));
});
test('changed configuration or edited history cannot load a saved session; corrupt record safely replays', async t => {
  for (const kind of ['system', 'tools', 'model', 'history', 'corrupt']) {
    const h = await setup(t); const a = await h.start(); const first = await a.request([user('hello')]); await a.api.close();
    const messages = [user(kind === 'history' ? 'edited' : 'hello'), { role: 'assistant', content: first.content }, user('continue')];
    if (kind === 'corrupt') { const [file] = await readdir(join(h.dataDir, 'sessions')); await writeFile(join(h.dataDir, 'sessions', file), '{'); }
    const b = await h.start(); if (kind === 'model') b.api.manager.catalog.data.push({ id: 'claude-other', kiroId: 'other' });
    await b.request(messages, kind === 'system' ? { system: 'changed' } : kind === 'tools' ? { tools: [{ ...tools[0], description: 'changed' }] } : kind === 'model' ? { model: 'claude-other' } : {});
    assert.equal(h.loads.length, kind === 'model' ? 1 : 0, kind);
    assert.equal(JSON.stringify((await h.prompts()).at(-1).prompt).includes('conversation_history'), kind !== 'model');
    if (kind === 'model') assert.deepEqual((await h.prompts()).filter(event => event.method === 'model').map(event => event.modelId), ['other']);
  }
});
test('unfinished turns and stop sequences invalidate the last completed checkpoint', async t => {
  for (const trigger of ['USE_TOOL', 'CRASH', 'TIMEOUT', 'STOP']) {
    const h = await setup(t); const a = await h.start(); const first = await a.request([user('hello')]);
    const messages = [user('hello'), { role: 'assistant', content: first.content }, user(trigger)];
    // Failure responses are expected for a crash/timeout, but checkpoint removal must precede them.
    await a.request(messages, trigger === 'STOP' ? { stop_sequences: ['world'] } : {}).catch(() => {});
    assert.deepEqual(await readdir(join(h.dataDir, 'sessions')), [], trigger);
    await a.api.close(); const b = await h.start(); await b.request([user('hello'), { role: 'assistant', content: first.content }, user('recover')]); assert.equal(h.loads.length, 0, trigger);
  }
});

test('restart restores history and reapplies or clears the previous max_tokens', async t => {
  for (const maxTokens of [32768, 64000, undefined]) {
    const h = await setup(t), a = await h.start();
    const first = await a.request([user('hello')], { max_tokens: 32768, output_config: { effort: 'high' } });
    const [file] = await readdir(join(h.dataDir, 'sessions'));
    assert.equal(JSON.parse(await readFile(join(h.dataDir, 'sessions', file), 'utf8')).maxTokens, 32768);
    await a.api.close();
    const b = await h.start();
    await b.request([user('hello'), { role: 'assistant', content: first.content }, user('next')], { max_tokens: maxTokens });
    assert.equal(h.loads.length, 1);
    const prompt = (await h.prompts()).filter(event => event.method === 'prompt').at(-1);
    assert.equal(prompt.maxTokens, maxTokens);
    assert.equal(prompt.effort, 'high');
    assert.ok(!JSON.stringify(prompt.prompt).includes('conversation_history'));
    assert.equal((await h.prompts()).filter(event => event.method === 'model').length, 2);
  }
});
