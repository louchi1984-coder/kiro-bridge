import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createApi } from '../src/api/server.js';
import { AcpClient } from '../src/kiro/acp-client.js';
import { toolsForMcp, dispatchName, discoveredToolNames, expandToolReferences, resolveToolCall } from '../src/conv/cc-tools.js';
import { replayPrompt } from '../src/conv/replay.js';
const search = { name: 'ToolSearch', description: 'CC search', input_schema: { type: 'object', properties: { query: { type: 'string' } } } };
const deferred = { name: 'mcp__kb_probe__echo', description: 'Echo', defer_loading: true, input_schema: { type: 'object', properties: {}, additionalProperties: false } };
const placeholder = { name: 'DeferredToolPlaceholder', defer_loading: true, input_schema: { type: 'object' } };
const reference = { type: 'tool_reference', tool_name: deferred.name };
const result = id => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [reference] }] });

test('CC deferred discovery keeps a stable MCP list and hides deferred schemas', () => {
  const first = toolsForMcp([placeholder, search]);
  assert.deepEqual(first, toolsForMcp([deferred, search, placeholder]));
  assert.ok(!JSON.stringify(first).includes('mcp__kb_probe__echo'));
  assert.deepEqual(toolsForMcp([search, { name: 'Read' }]), toolsForMcp([{ name: 'Read' }, search]));
  assert.notDeepEqual(first, toolsForMcp([{ ...search, description: 'changed' }, placeholder]));
  assert.deepEqual(toolsForMcp([deferred]).map(tool => tool.name), [deferred.name]);
});

test('references become schemas; unknown references do not invent tools', () => {
  const expanded = expandToolReferences([reference], [search, deferred]);
  assert.deepEqual(JSON.parse(expanded[0].text).input_schema, deferred.input_schema);
  assert.equal(JSON.parse(expanded[0].text).call_via, dispatchName([search, deferred]));
  assert.equal(JSON.parse(expandToolReferences([reference], [search])[0].text).type, 'unavailable_tool_reference');
  const text = { type: 'text', text: 'ordinary result' }; assert.deepEqual(expandToolReferences([text], [search]), [text]);
});

test('dispatch needs a current definition and successful CC discovery', () => {
  const tools = [search, deferred], call = { name: dispatchName(tools), arguments: { tool_name: deferred.name, arguments: { example: 1 } } };
  const found = discoveredToolNames([result('search')]);
  assert.deepEqual(resolveToolCall(call, tools, found), { name: deferred.name, arguments: { example: 1 } });
  assert.throws(() => resolveToolCall(call, tools, new Set()), /discover/);
  assert.throws(() => resolveToolCall(call, [search], found), /unavailable/);
  assert.throws(() => resolveToolCall({ ...call, arguments: { ...call.arguments, arguments: [] } }, tools, found), /object/);
  const failed = result('search'); failed.content[0].is_error = true;
  assert.equal(discoveredToolNames([failed]).size, 0);
  assert.throws(() => resolveToolCall({ name: deferred.name }, tools, found), /Unknown tool/);
  assert.throws(() => resolveToolCall({ name: 'tool_search' }, tools, found), /Unknown tool/);
});

test('dispatch name cannot mask a client tool and historical replay includes discovered schemas', () => {
  const base = dispatchName([search]);
  const tools = [search, deferred, { name: base }];
  assert.notEqual(dispatchName(tools), base);
  const blocks = replayPrompt({ tools, messages: [result('search'), { role: 'user', content: 'continue' }] });
  const text = JSON.stringify(blocks);
  assert.ok(text.includes('tool_definition')); assert.ok(text.includes('input_schema')); assert.ok(text.includes(dispatchName(tools)));
});

test('CC ToolSearch -> newly discovered tool -> result stays in one ACP process and prompt', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-search-')), trace = join(dir, 'trace.jsonl'); let launches = 0;
  const api = createApi({ config: { dataDir: dir, apiKey: 'test', defaultModel: 'test', maxProcesses: 1, promptTimeout: 5000, toolTimeout: 5000, kiroEnv: { ...process.env, KB_SEARCH_TRACE: trace } }, catalog: { data: [], defaultModel: 'test' },
    clientFactory: options => { launches++; return new AcpClient({ ...options, command: process.execPath, args: [resolve('test/fixtures/fake-tool-search-acp.mjs'), options.args[2]] }); } });
  await new Promise(resolve => api.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await api.close(); await rm(dir, { recursive: true, force: true }); });
  const messages = [{ role: 'user', content: 'find the tool' }];
  const request = async tools => {
    const res = await fetch(`http://127.0.0.1:${api.server.address().port}/v1/messages`, { method: 'POST', headers: { 'x-api-key': 'test', 'x-claude-code-session-id': 'search-session' }, body: JSON.stringify({ tools, messages }) });
    assert.equal(res.status, 200); return res.json();
  };
  const first = await request([placeholder, search]);
  assert.equal(first.content.find(b => b.type === 'tool_use').name, 'ToolSearch');
  messages.push({ role: 'assistant', content: first.content }, result(first.content.find(b => b.type === 'tool_use').id));
  const second = await request([search, deferred, placeholder]);
  const call = second.content.find(b => b.type === 'tool_use');
  assert.equal(call.name, deferred.name); assert.deepEqual(call.input, {});
  messages.push({ role: 'assistant', content: second.content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: 'CC_TOOL_SEARCH_OK' }] });
  const end = await request([placeholder, deferred, search]);
  assert.equal(end.stop_reason, 'end_turn'); assert.ok(end.content[0].text.includes('CC_TOOL_SEARCH_OK')); assert.equal(launches, 1);
  const events = (await readFile(trace, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(events.filter(event => event.event === 'prompt').length, 1);
  messages.push({ role: 'assistant', content: end.content }, { role: 'user', content: 'continue after restart' });
  const checkpoint = await api.manager.store.read('search-session', { tools: [search, deferred, { ...deferred, name: 'mcp__new_tool', description: 'newly available' }], messages }, 'test');
  assert.equal(checkpoint?.sessionId, 'fake-search', 'deferred additions must not invalidate a completed checkpoint');
  assert.ok(discoveredToolNames(messages).has(deferred.name), 'discovery survives reconstructed client history');
});
