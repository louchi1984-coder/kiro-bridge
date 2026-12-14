import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApi } from '../src/api/server.js';
import { AcpClient } from '../src/kiro/acp-client.js';
import { modelCatalog } from '../src/kiro/models.js';
const catalog = modelCatalog({ models: [{ model_id: 'actual', model_name: 'Actual', context_window_tokens: 1000, rate_multiplier: 1 }], default_model: 'actual' });
async function setup(t, fixture = 'fake-acp.mjs', extra = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'kb-stop-')); const trace = join(dataDir, 'trace.jsonl'); const launches = [];
  const api = createApi({ config: { dataDir, apiKey: 'k', maxProcesses: 4, promptTimeout: 1000, turnTimeout: 1000, toolTimeout: 1000, kiroEnv: { ...process.env, KB_FAKE_TRACE: trace }, ...extra }, catalog, clientFactory: options => { launches.push(options.args); return new AcpClient({ ...options, command: process.execPath, args: [resolve('test/fixtures', fixture), options.args[2]] }); }, pingMs: 20 });
  await new Promise(r => api.server.listen(0, '127.0.0.1', r)); t.after(async () => { await api.close(); await rm(dataDir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${api.server.address().port}`;
  const request = async (body, id = 's1') => { const res = await fetch(base + '/v1/messages', { method: 'POST', headers: { 'x-api-key': 'k', 'x-claude-code-session-id': id }, body: JSON.stringify({ model: 'claude-kiro-actual', messages: [{ role: 'user', content: 'hi' }], ...body }) }); return { status: res.status, body: body.stream ? await res.text() : await res.json() }; };
  return { request, launches, trace, api };
}
test('stop_sequences spanning ACP chunks end the response before the sequence', async t => {
  const { request } = await setup(t);
  const stopped = await request({ stop_sequences: ['lo wo'] });
  assert.equal(stopped.body.content[0].text, 'hel'); assert.equal(stopped.body.stop_reason, 'stop_sequence'); assert.equal(stopped.body.stop_sequence, 'lo wo');
  const earliest = await request({ stop_sequences: ['wor', 'ell'] });
  assert.equal(earliest.body.content[0].text, 'h'); assert.equal(earliest.body.stop_sequence, 'ell');
  const unmatched = await request({ stop_sequences: ['zzz'] });
  assert.equal(unmatched.body.content[0].text, 'hello world'); assert.equal(unmatched.body.stop_reason, 'end_turn'); assert.equal(unmatched.body.stop_sequence, null);
});
test('stop_sequences in SSE never leak held text and report the sequence', async t => {
  const { request } = await setup(t);
  const { body } = await request({ stream: true, stop_sequences: ['wor'] });
  const events = body.trim().split('\n\n').map(block => JSON.parse(block.split('\ndata: ')[1]));
  assert.equal(events.filter(e => e.delta?.type === 'text_delta').map(e => e.delta.text).join(''), 'hello ');
  const delta = events.find(e => e.type === 'message_delta').delta; assert.equal(delta.stop_reason, 'stop_sequence'); assert.equal(delta.stop_sequence, 'wor');
  assert.equal(events.at(-1).type, 'message_stop');
  const noMatch = await request({ stream: true, stop_sequences: ['hello worlds'] });
  assert.ok(noMatch.body.includes('hello world')); assert.ok(noMatch.body.includes('"stop_reason":"end_turn"'));
});
test('a stopped tool-enabled conversation is rebuilt and the next request still works', async t => {
  const tools = [{ name: 'Probe', input_schema: { type: 'object', properties: {} } }];
  const { request, trace, api } = await setup(t, 'fake-tools-acp.mjs');
  const first = await request({ tools, stop_sequences: ['lo wo'] });
  assert.equal(first.body.content[0].text, 'hel'); assert.equal(first.body.stop_reason, 'stop_sequence');
  await new Promise(r => setTimeout(r, 100)); assert.equal(api.manager.entries.size, 0);
  const second = await request({ tools, messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: first.body.content }, { role: 'user', content: 'again' }] });
  assert.equal(second.status, 200); assert.equal(second.body.stop_reason, 'end_turn');
  const records = (await readFile(trace, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.notEqual(records[0].pid, records.at(-1).pid); assert.ok(JSON.stringify(records.at(-1).prompt).includes('conversation_history'));
});
test('ACP processes are launched with the pinned v2 engine', async t => {
  const { request, launches } = await setup(t);
  await request({}); assert.deepEqual(launches[0].slice(-2), ['--agent-engine', 'v2']); assert.ok(!launches[0].includes('--trust-all-tools'));
});
