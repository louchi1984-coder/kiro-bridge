// Offline acceptance backend: asks the real Claude CLI to Read one generated file.
import readline from 'node:readline';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
const agent = JSON.parse(await readFile(join(process.cwd(), '.kiro/agents', `${process.argv[2]}.json`), 'utf8'));
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
const mcp = agent.mcpServers.cc;
let promptId;
async function run(id) {
  const res = await fetch(mcp.url, { method: 'POST', headers: { authorization: `Bearer ${process.env.KB_MCP_TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'Read', arguments: { file_path: process.env.KB_FAKE_READ_FILE } } }) });
  const result = (await res.json()).result;
  send({ method: 'session/update', params: { sessionId: 'fake-cc', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(result) } } } });
  send({ id, result: { stopReason: 'end_turn' } });
}
for await (const line of readline.createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1 } });
  else if (msg.method === 'session/new') send({ id: msg.id, result: { sessionId: 'fake-cc' } });
  else if (msg.method === 'session/prompt') { promptId = msg.id; void run(msg.id).catch(() => send({ id: msg.id, error: { code: -32000, message: 'offline fixture failed' } })); }
  else if (msg.method === 'session/cancel') send({ id: promptId, result: { stopReason: 'cancelled' } });
}
