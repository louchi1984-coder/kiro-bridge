// Exercises CC-owned ToolSearch and an MCP call without running Kiro.
import readline from 'node:readline';
import { readFile, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import assert from 'node:assert/strict';
const agent = JSON.parse(await readFile(join(process.cwd(), '.kiro/agents', `${process.argv[2]}.json`), 'utf8'));
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
let rpcId = 0;
async function mcp(method, params) {
  const res = await fetch(agent.mcpServers.cc.url, { method: 'POST', headers: { authorization: `Bearer ${process.env.KB_MCP_TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }) });
  const value = await res.json();
  if (value.error) throw new Error(value.error.message);
  return value.result;
}
async function run(id) {
  const list = await mcp('tools/list', {});
  assert.ok(list.tools.some(tool => tool.name === 'ToolSearch'));
  assert.ok(!list.tools.some(tool => tool.name === 'mcp__kb_probe__echo' || tool.name === 'DeferredToolPlaceholder'));
  await appendFile(process.env.KB_SEARCH_TRACE, JSON.stringify({ event: 'prompt', tools: list.tools.map(tool => tool.name) }) + '\n');
  const search = await mcp('tools/call', { name: 'ToolSearch', arguments: { query: 'select:mcp__kb_probe__echo', max_results: 1 } });
  await appendFile(process.env.KB_SEARCH_TRACE, JSON.stringify({ event: 'searchResult', result: search }) + '\n');
  assert.equal(search.isError, false);
  const definition = search.content.filter(item => item.type === 'text').map(item => { try { return JSON.parse(item.text); } catch { return {}; } }).find(item => item.type === 'tool_definition');
  assert.equal(definition?.name, 'mcp__kb_probe__echo');
  assert.equal(definition.input_schema.type, 'object');
  assert.ok(list.tools.some(tool => tool.name === definition.call_via));
  const result = await mcp('tools/call', { name: definition.call_via, arguments: { tool_name: definition.name, arguments: {} } });
  send({ method: 'session/update', params: { sessionId: 'fake-search', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(result) } } } });
  send({ id, result: { stopReason: 'end_turn' } });
}
for await (const line of readline.createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1 } });
  else if (msg.method === 'session/new') send({ id: msg.id, result: { sessionId: 'fake-search' } });
  else if (msg.method === 'session/prompt') void run(msg.id).catch(error => send({ id: msg.id, error: { code: -32000, message: error.message } }));
}
