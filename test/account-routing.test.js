import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApi } from '../src/api/server.js';
import { loadConfig } from '../src/config.js';
import { AcpClient } from '../src/kiro/acp-client.js';
import { accountHome, kiroDataDirectory } from '../src/kiro/auth-home.js';
import { atomicWrite } from '../src/desktop/profiles.js';
import { conversationKey, hash } from '../src/conv/replay.js';

const tools = [{ name: 'Probe', input_schema: { type: 'object' } }];
const user = content => ({ role: 'user', content });
async function setup(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'kb-routing-')), calls = [], apis = [];
  const a = 'a'.repeat(24), b = 'b'.repeat(24);
  const accounts = [a, b].map(id => ({ id, email: `${id}@example.test`, provider: 'Google', home: accountHome(dataDir, id), loginState: 'ready' }));
  for (const account of accounts) {
    const dir = kiroDataDirectory(account.home); await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'data.sqlite3'), 'fixture');
  }
  const select = id => atomicWrite(join(dataDir, 'config.json'), JSON.stringify({ apiKey: 'test', perAccountAuth: true, activeAccount: id, kiroAccountId: id }));
  const register = () => atomicWrite(join(dataDir, 'accounts.json'), JSON.stringify({ accounts }));
  await register(); await select(a);
  const start = async () => {
    const config = await loadConfig({ ...process.env, KB_DATA_DIR: dataDir });
    config.promptTimeout = 5000;
    const api = createApi({ config, catalog: { defaultModel: 'test', data: [{ id: 'claude-test', kiroId: 'test' }] }, clientFactory: options => {
      const entry = { home: options.env.HOME, methods: [], prompts: [] }; calls.push(entry);
      const client = new AcpClient({ ...options, command: process.execPath, args: [resolve('test/fixtures/fake-tools-acp.mjs'), options.args[2]] });
      const call = client.call.bind(client); client.call = (method, ...rest) => { entry.methods.push(method); if (method === 'session/prompt') entry.prompts.push(rest[0].prompt); return call(method, ...rest); }; return client;
    } });
    await new Promise(r => api.server.listen(0, '127.0.0.1', r)); apis.push(api);
    return { api, request: async (messages, id = 'old', requestTools = tools) => {
      const r = await fetch(`http://127.0.0.1:${api.server.address().port}/v1/messages`, { method: 'POST', headers: { 'x-api-key': 'test', 'x-claude-code-session-id': id }, body: JSON.stringify({ model: 'claude-test', messages, tools: requestTools }) });
      return { status: r.status, body: await r.json() };
    } };
  };
  t.after(async () => { for (const api of apis) await api.close(); await rm(dataDir, { recursive: true, force: true }); });
  return { a, b, accounts, calls, select, register, start, dataDir };
}
test('switch sends the next tool continuation and existing chat to the selected account', async t => {
  const h = await setup(t), { api, request } = await h.start();
  const history = [user('USE_TOOL')], first = await request(history);
  assert.equal(first.body.stop_reason, 'tool_use');
  const tool = first.body.content.find(c => c.type === 'tool_use');
  await h.select(h.b);
  assert.equal((await request([user('new')], 'new')).status, 200);
  history.push({ role: 'assistant', content: first.body.content }, user([{ type: 'tool_result', tool_use_id: tool.id, content: 'ok' }]));
  const continued = await request(history);
  assert.equal(continued.status, 200);
  assert.equal(h.calls.at(-1).home, accountHome(h.dataDir, h.b));
  assert.equal(continued.body.stop_reason, 'tool_use');
  const nextTool = continued.body.content.find(c => c.type === 'tool_use');
  history.push({ role: 'assistant', content: continued.body.content }, user([{ type: 'tool_result', tool_use_id: nextTool.id, content: 'continued on selected account' }]));
  assert.equal((await request(history)).body.stop_reason, 'end_turn');
  assert.deepEqual(h.calls.map(c => c.home), [h.a, h.b, h.b].map(id => accountHome(h.dataDir, id)));
  assert.equal(api.manager.entries.size, 2);
});
test('restart after a switch replays old chat on the currently selected account', async t => {
  const h = await setup(t), first = await h.start();
  const history = [user('hello')], reply = (await first.request(history)).body;
  history.push({ role: 'assistant', content: reply.content }, user('continue'));
  await h.select(h.b); await first.api.close();
  const second = await h.start(), next = await second.request(history);
  assert.equal(next.status, 200);
  assert.equal(h.calls.at(-1).home, accountHome(h.dataDir, h.b));
  assert.ok(!h.calls.at(-1).methods.includes('session/load'));
  assert.ok(JSON.stringify(h.calls.at(-1).prompts).includes('conversation_history'));
  h.accounts.splice(0, 1); await h.register();
  history.push({ role: 'assistant', content: next.body.content }, user('after removal'));
  assert.equal((await second.request(history)).status, 200);
  assert.equal(h.calls.at(-1).home, accountHome(h.dataDir, h.b));
  assert.ok(!h.calls.at(-1).methods.includes('session/load'));
});
test('unverified account cannot start ACP', async t => {
  const h = await setup(t); h.accounts[0].loginState = 'login_required'; await h.register();
  await assert.rejects(h.start(), /登录|导入/);
  assert.equal(h.calls.length, 0);
});

test('interrupted tool turn uses the selected account after restart and changed history', async t => {
  const h = await setup(t), first = await h.start();
  assert.equal((await first.request([user('USE_TOOL')])).body.stop_reason, 'tool_use');
  const status = await fetch(`http://127.0.0.1:${first.api.server.address().port}/bridge/status`, { headers: { 'x-api-key': 'test' } });
  assert.deepEqual((await status.json()).accountActivity, { [h.a]: 1 });
  await h.select(h.b); await first.api.close();
  const second = await h.start();
  assert.equal((await second.request([user('rewound history')])).status, 200);
  assert.equal(h.calls.at(-1).home, accountHome(h.dataDir, h.b));
  assert.ok(!h.calls.at(-1).methods.includes('session/load'));
});

test('tool-free requests follow the selected account for existing and new chats', async t => {
  const h = await setup(t), { request } = await h.start();
  const history = [user('hello')], first = (await request(history, 'old', [])).body;
  await h.select(h.b);
  history.push({ role: 'assistant', content: first.content }, user('continue'));
  assert.equal((await request(history, 'old', [])).status, 200);
  assert.equal((await request([user('new')], 'new', [])).status, 200);
  assert.deepEqual(h.calls.map(c => c.home), [h.a, h.b, h.b].map(id => accountHome(h.dataDir, id)));
});

test('unchanged selected account still restores a completed native session after restart', async t => {
  const h = await setup(t), first = await h.start();
  const history = [user('hello')], reply = (await first.request(history)).body;
  history.push({ role: 'assistant', content: reply.content }, user('continue'));
  await first.api.close();
  const second = await h.start();
  assert.equal((await second.request(history)).status, 200);
  assert.equal(h.calls.at(-1).home, accountHome(h.dataDir, h.a));
  assert.ok(h.calls.at(-1).methods.includes('session/load'));
});

test('switching back after another account replied replays the complete chat', async t => {
  const h = await setup(t), { request } = await h.start(), history = [user('hello')];
  const first = (await request(history)).body;
  await h.select(h.b);
  history.push({ role: 'assistant', content: first.content }, user('turn on account B'));
  const second = (await request(history)).body;
  await h.select(h.a);
  history.push({ role: 'assistant', content: second.content }, user('back to account A'));
  assert.equal((await request(history)).status, 200);
  assert.deepEqual(h.calls.map(c => c.home), [h.a, h.b, h.a].map(id => accountHome(h.dataDir, id)));
  assert.ok(!h.calls.at(-1).methods.includes('session/load'));
  assert.ok(JSON.stringify(h.calls.at(-1).prompts).includes('turn on account B'));
});

test('legacy conversation bindings cannot override the selected account', async t => {
  const h = await setup(t), messages = [user('hello')];
  const key = conversationKey({ messages, tools }, { 'x-claude-code-session-id': 'old' });
  const directory = join(h.dataDir, 'sessions/bindings'); await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `${hash(key)}.json`), JSON.stringify({ accountId: h.a }));
  await h.select(h.b);
  const { request } = await h.start();
  assert.equal((await request(messages)).status, 200);
  assert.equal(h.calls.at(-1).home, accountHome(h.dataDir, h.b));
});

test('restart while switching back does not restore a stale checkpoint from that account', async t => {
  const h = await setup(t), first = await h.start(), history = [user('hello')];
  const a = (await first.request(history)).body;
  await h.select(h.b);
  history.push({ role: 'assistant', content: a.content }, user('new context from B'));
  const b = (await first.request(history)).body;
  await first.api.close(); await h.select(h.a);
  history.push({ role: 'assistant', content: b.content }, user('continue after restart'));
  const second = await h.start();
  assert.equal((await second.request(history)).status, 200);
  assert.equal(h.calls.at(-1).home, accountHome(h.dataDir, h.a));
  assert.ok(!h.calls.at(-1).methods.includes('session/load'));
  assert.ok(JSON.stringify(h.calls.at(-1).prompts).includes('new context from B'));
});
