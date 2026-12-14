import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createApi } from '../src/api/server.js';
import { AcpClient } from '../src/kiro/acp-client.js';
const body = { model: 'claude-test', messages: [{ role: 'user', content: 'classify command safety' }] };
async function setup(t, maxProcesses = 4) {
  const dataDir = await mkdtemp(join(tmpdir(), 'kb-capacity-'));
  const started = Promise.withResolvers(), unblock = Promise.withResolvers();
  t.after(() => unblock.resolve());
  const api = createApi({ config: { dataDir, apiKey: 'k', maxProcesses, promptTimeout: 5000, turnTimeout: 10000 }, catalog: { data: [{ id: 'claude-test', kiroId: 'test' }] }, clientFactory: options => {
    const client = new AcpClient({ ...options, command: process.execPath, args: [resolve('test/fixtures/fake-tools-acp.mjs'), options.args[2]] });
    const call = client.call.bind(client);
    client.call = async (method, params, timeout) => {
      if (method === 'session/prompt' && JSON.stringify(params).includes('HOLD_CHECK')) {
        started.resolve(); await unblock.promise;
      }
      return call(method, params, timeout);
    };
    return client;
  } });
  await new Promise(r => api.server.listen(0, '127.0.0.1', r));
  t.after(async () => { await api.close(); await rm(dataDir, { recursive: true, force: true }); });
  const send = async (id, extra = {}) => {
    const r = await fetch(`http://127.0.0.1:${api.server.address().port}/v1/messages`, { method: 'POST', headers: { 'x-api-key': 'k', 'x-claude-code-session-id': id }, body: JSON.stringify({ ...body, ...extra }) });
    return { status: r.status, body: await r.json() };
  };
  return { api, send, started: started.promise, unblock: () => unblock.resolve() };
}
for (const capacity of [4, null]) test(`legacy limit ${capacity ?? 'unset'} does not cap held tool rounds or safety checks`, async t => {
  const { api, send } = await setup(t, capacity);
  const tools = [{ name: 'Probe', input_schema: { type: 'object', properties: {} } }];
  const messages = [{ role: 'user', content: 'USE_TOOL' }];
  const count = capacity ?? 24;
  const parents = await Promise.all(Array.from({ length: count }, (_, i) => send(`parent-${i}`, { tools, messages })));
  assert.deepEqual(parents.map(r => r.status), Array(count).fill(200));
  const original = [...api.manager.entries.values()];
  const checks = await Promise.all([0, 1, 2].map(i => send(`check-${i}`)));
  assert.deepEqual(checks.map(r => r.status), [200, 200, 200]);
  assert.deepEqual([...api.manager.entries.values()], original);
  const extra = await send(`parent-${count}`, { tools, messages });
  assert.equal(extra.status, 200);
  parents.push(extra);
  const resumed = await Promise.all(parents.map((r, i) => send(`parent-${i}`, { tools, messages: [...messages, { role: 'assistant', content: r.body.content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: r.body.content.find(b => b.type === 'tool_use').id, content: 'approved' }] }] })));
  assert.ok(resumed.every(r => r.status === 200 && r.body.stop_reason === 'end_turn'));
});
test('a held background request does not block an unrelated background response', async t => {
  const { api, send, started, unblock } = await setup(t);
  const slow = send('slow', { messages: [{ role: 'user', content: 'HOLD_CHECK' }] });
  let timer;
  try {
    await started;
    const fast = await Promise.race([send('fast'), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('unrelated request blocked by held check')), 2000);
    })]);
    assert.equal(fast.status, 200); assert.equal(fast.body.content[0].text, 'hello world');
    assert.equal(api.manager.entries.size, 1);
  } finally { clearTimeout(timer); unblock(); await slow; }
});
test('cancelled checks and shutdown do not leave processes behind', async t => {
  const { api } = await setup(t);
  const abort = new AbortController(); abort.abort();
  await assert.rejects(api.manager.acquire(body, {}, abort.signal), { name: 'AbortError' });
  assert.equal(api.manager.entries.size, 0);
  const first = await api.manager.acquire(body, {});
  const second = await api.manager.acquire(body, {});
  assert.equal(api.manager.entries.size, 2);
  await api.manager.release(first.key, first.conversation);
  assert.equal(api.manager.entries.size, 1);
  await api.manager.close();
  assert.equal(api.manager.entries.size, 0);
  await assert.rejects(api.manager.acquire(body, {}), { status: 529 });
  assert.equal(second.conversation.closed, true);
});

test('failed check startup does not block the next check', async t => {
  const { api } = await setup(t);
  const factory = api.manager.clientFactory;
  let failed = false;
  api.manager.clientFactory = options => { if (!failed) { failed = true; throw new Error('simulated startup failure'); } return factory(options); };
  await assert.rejects(api.manager.acquire(body, {}), /simulated startup failure/);
  const next = await api.manager.acquire(body, {});
  await api.manager.release(next.key, next.conversation);
  assert.equal(api.manager.entries.size, 0);
});

test('cancelling during check startup removes the new process before returning', async t => {
  const { api } = await setup(t);
  const factory = api.manager.clientFactory, started = Promise.withResolvers(), unblock = Promise.withResolvers();
  api.manager.clientFactory = options => {
    const client = factory(options), initialize = client.initialize.bind(client);
    client.initialize = async () => { started.resolve(); await unblock.promise; return initialize(); };
    return client;
  };
  const abort = new AbortController(), pending = api.manager.acquire(body, {}, abort.signal);
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  await started.promise; abort.abort(); unblock.resolve(); await rejected;
  assert.equal(api.manager.entries.size, 0); assert.equal(api.manager.byId.size, 0);
  assert.equal(api.manager.acquiring.size, 0);
});
