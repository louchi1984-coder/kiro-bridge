import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, utimes, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApi } from '../src/api/server.js';
import { AcpClient } from '../src/kiro/acp-client.js';
import { modelCatalog } from '../src/kiro/models.js';
import { cleanupSessions } from '../src/conv/session-cleanup.js';
import { Conversation } from '../src/conv/conversation.js';
const catalog = modelCatalog({ models: [{ model_id: 'actual', model_name: 'Actual', context_window_tokens: 1000, rate_multiplier: 1 }], default_model: 'actual' });
async function setup(t, extra = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'kb-opt-'));
  const api = createApi({ config: { dataDir, apiKey: 'k', maxProcesses: 4, promptTimeout: 5000, ...extra }, catalog, clientFactory: options => new AcpClient({ ...options, command: process.execPath, args: [resolve('test/fixtures/fake-acp.mjs')] }), pingMs: 20 });
  await new Promise(r => api.server.listen(0, '127.0.0.1', r)); t.after(async () => { await api.close(); await rm(dataDir, { recursive: true, force: true }); });
  const post = (content, headers = { 'x-api-key': 'k' }, tools = []) => fetch(`http://127.0.0.1:${api.server.address().port}/v1/messages`, { method: 'POST', headers, body: JSON.stringify({ model: 'claude-kiro-actual', tools, messages: [{ role: 'user', content }] }) });
  return { post };
}
test('reasoning without an answer hits the progress limit and is not retried', async t => {
  const { post } = await setup(t, { noProgressTimeout: 300 });
  const started = Date.now(), res = await post('THINK_ONLY', { 'x-api-key': 'k' }, [{ name: 'Probe', input_schema: { type: 'object' } }]);
  assert.equal(res.status, 504); assert.equal(res.headers.get('x-should-retry'), 'false');
  assert.equal((await res.json()).error.type, 'api_error');
  assert.ok(Date.now() - started < 3000, 'thought chunks must not extend the limit');
});
test('tool-free requests ignore the progress limit', async t => {
  const { post } = await setup(t, { noProgressTimeout: 50 });
  assert.equal((await post('THINK')).status, 200);
});
test('tool-free prompts have no ACP deadline while initialization retains its timeout', async () => {
  const client = new AcpClient({ command: process.execPath, args: [resolve('test/fixtures/fake-acp.mjs')], timeout: 1000 });
  try {
    await client.initialize();
    client.timeout = 30;
    const start = Date.now();
    await client.call('session/prompt', { sessionId: 'fake-session', prompt: [{ type: 'text', text: 'hello' }] }, null);
    assert.ok(Date.now() - start >= 100);
  } finally { await client.close(); }
  const body = { model: 'test', messages: [{ role: 'user', content: 'hello' }] };
  const conv = new Conversation({ body, model: 'test', config: { promptTimeout: 1, noProgressTimeout: 1 }, mcpUrl: () => '', token: 'test' });
  let deadline;
  conv.sessionId = 'fixture';
  conv.client = { call: (_method, _params, timeout) => { deadline = timeout; return new Promise(() => {}); } };
  const pending = conv.run(body, {});
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(deadline, null); assert.equal(conv.watchdog, undefined);
  conv.resolveResponse(); await pending;
});
test('answers reset the progress limit and a disabled limit never fires', async t => {
  const { post } = await setup(t, { noProgressTimeout: 300 });
  assert.equal((await post('THINK')).status, 200);
  const off = await setup(t, { noProgressTimeout: 0 });
  assert.equal((await off.post('THINK')).status, 200);
});
test('rejected callers are identified in the log without the key', async t => {
  const { post } = await setup(t); const lines = [], original = console.log;
  console.log = line => lines.push(String(line));
  try { await post('hi', { 'x-api-key': 'wrong-SECRET', 'user-agent': 'probe/1.0' }); } finally { console.log = original; }
  const entry = JSON.parse(lines.find(line => line.includes('request_error')));
  assert.equal(entry.source, 'client_key'); assert.equal(entry.ua, 'probe/1.0'); assert.equal(entry.keyHeader, 'x-api-key'); assert.equal(entry.path, '/v1/messages');
  assert.ok(!lines.join('\n').includes('SECRET'));
});
test('session cleanup removes only old, unreferenced bridge sessions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kb-clean-')); t.after(() => rm(root, { recursive: true, force: true }));
  const kiroHome = join(root, 'kiro'), dataDir = join(root, 'data'), dir = join(kiroHome, 'sessions/cli'), now = Date.now(), day = 86400000;
  await mkdir(dir, { recursive: true }); await mkdir(join(dataDir, 'sessions'), { recursive: true });
  const session = async (id, { title = '<claude_code_system>', cwd = join(dataDir, 'workspace'), age }) => {
    for (const ext of ['json', 'jsonl']) { const path = join(dir, `${id}.${ext}`); await writeFile(path, ext === 'json' ? JSON.stringify({ session_id: id, title, cwd }) : '{}'); await utimes(path, new Date(now - age * day), new Date(now - age * day)); }
  };
  await session('old-bridge', { age: 30 }); await session('old-referenced', { age: 30 }); await session('old-kept', { age: 30 });
  await session('old-user-chat', { age: 30, title: 'my own chat', cwd: '/Users/me/project' }); await session('recent-bridge', { age: 1 });
  await session('stale-checkpoint-target', { age: 30 });
  const checkpoint = async (name, sessionId, age) => { const path = join(dataDir, 'sessions', name); await writeFile(path, JSON.stringify({ sessionId })); await utimes(path, new Date(now - age * day), new Date(now - age * day)); };
  await checkpoint('live.json', 'old-referenced', 1); await checkpoint('stale.json', 'stale-checkpoint-target', 30);
  const dry = await cleanupSessions({ kiroHome, dataDir, retentionDays: 14, keep: new Set(['old-kept']), now, dryRun: true });
  assert.equal(dry.sessions, 2); assert.equal(dry.checkpoints, 1); assert.equal((await readdir(dir)).length, 12);
  const result = await cleanupSessions({ kiroHome, dataDir, retentionDays: 14, keep: new Set(['old-kept']), now });
  assert.equal(result.sessions, 2); assert.equal(result.checkpoints, 1);
  assert.deepEqual((await readdir(dir)).sort(), ['old-kept.json', 'old-kept.jsonl', 'old-referenced.json', 'old-referenced.jsonl', 'old-user-chat.json', 'old-user-chat.jsonl', 'recent-bridge.json', 'recent-bridge.jsonl']);
  assert.deepEqual(await readdir(join(dataDir, 'sessions')), ['live.json']);
  assert.equal((await cleanupSessions({ kiroHome, dataDir, retentionDays: 0, now })).sessions, 0);
});

test('periodic cleanup follows each account HOME and leaves the former shared HOME untouched', async t => {
  const { startSessionCleanup } = await import('../src/conv/session-cleanup.js');
  const root = await mkdtemp(join(tmpdir(), 'kb-clean-accounts-')); t.after(() => rm(root, { recursive: true, force: true }));
  const accounts = ['a', 'b'].map(id => ({ id, home: join(root, id) }));
  const homes = [...accounts.map(a => join(a.home, '.kiro')), join(root, 'shared')];
  const files = homes.map(home => join(home, 'sessions/cli/old.json'));
  for (const file of files) {
    await mkdir(join(file, '..'), { recursive: true }); await writeFile(file, JSON.stringify({ title: '<claude_code_system>' }));
    const old = new Date(Date.now() - 30 * 86400000); await utimes(file, old, old);
  }
  const cleanup = startSessionCleanup({ config: { dataDir: join(root, 'data'), sessionRetentionDays: 14, accountDirectory: { list: async () => ['a', 'b'], resolve: async id => accounts.find(a => a.id === id) } }, kiroHome: homes[2], manager: { entries: new Map() }, delayMs: 1 });
  t.after(() => cleanup.stop());
  const { access } = await import('node:fs/promises');
  for (let i = 0; i < 100; i++) { try { await access(files[1]); } catch (error) { if (error.code === 'ENOENT') break; throw error; } await new Promise(r => setTimeout(r, 10)); }
  for (const file of files.slice(0, 2)) await assert.rejects(access(file), { code: 'ENOENT' });
  await access(files[2]);
});
