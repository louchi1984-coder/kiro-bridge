import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { AcpClient } from '../src/kiro/acp-client.js';
import { createAgent } from '../src/kiro/agent-files.js';
import { handleMcp } from '../src/mcp/server.js';

if (process.env.KB_LIVE !== '1') throw new Error('Set KB_LIVE=1 for real Kiro requests');
const dir = resolve('work/session-load', randomUUID());
await mkdir(dir, { recursive: true });
const token = randomUUID(), memory = `MEMORY_${randomUUID()}`, toolMarker = `TOOL_${randomUUID()}`;
const calls = [], records = [], clients = [];
const conversation = {
  tools: [{ name: 'Probe', description: 'Return a fresh validation marker.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }],
  holdTool(params, reply) { calls.push(params); reply({ content: [{ type: 'text', text: toolMarker }] }); return {}; },
  toolDisconnected() {},
};
const server = createServer((req, res) => handleMcp(req, res, conversation, token));
await new Promise(r => server.listen(0, '127.0.0.1', r));
const agent = await createAgent(dir, randomUUID(), `http://127.0.0.1:${server.address().port}/mcp`);
function client() {
  const c = new AcpClient({ args: ['acp', '--agent', agent.name, '--model', 'claude-sonnet-5.5', '--agent-engine', 'v2'], cwd: agent.cwd, env: { ...process.env, KB_MCP_TOKEN: token }, timeout: 180000 });
  clients.push(c); return c;
}
async function prompt(c, sessionId, text) {
  let answer = '';
  const listener = msg => {
    if (msg.method === 'session/update' && msg.params.update.sessionUpdate === 'agent_message_chunk') answer += msg.params.update.content.text ?? '';
    if (msg.method === '_kiro.dev/metadata') records.push({ phase: 'metadata', data: msg.params });
  };
  c.on('notification', listener);
  try { await c.call('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }); }
  finally { c.off('notification', listener); }
  records.push({ phase: 'answer', answer }); console.log('ANSWER', answer); return answer;
}
try {
  const first = client(); await first.initialize();
  const session = await first.call('session/new', { cwd: agent.cwd, mcpServers: [] });
  records.push({ phase: 'new', session });
  await prompt(first, session.sessionId, `Remember this secret marker for the next turn: ${memory}. Reply only OK. Do not call tools.`);
  await first.close(); console.log('FIRST_PROCESS_CLOSED');
  const second = client(); await second.initialize();
  const loaded = await second.call('session/load', { sessionId: session.sessionId, cwd: agent.cwd, mcpServers: [] });
  records.push({ phase: 'loaded', loaded }); console.log('SESSION_LOADED');
  const answer = await prompt(second, session.sessionId, 'What secret marker did I ask you to remember? Then call Probe exactly once and report its returned marker. Report both markers verbatim.');
  assert.ok(answer.includes(memory), 'History marker was not recovered');
  assert.equal(calls.length, 1, 'Loaded session did not call the configured MCP exactly once');
  assert.ok(answer.includes(toolMarker), 'MCP result was not included');
  records.push({ phase: 'passed', calls }); console.log('PASS: history and agent MCP survived process restart');
} catch (error) {
  records.push({ phase: 'failed', error: error.message }); console.error(error); process.exitCode = 1;
} finally {
  for (const c of clients) await c.close();
  await agent.remove(); await new Promise(r => server.close(r));
  await writeFile(resolve(dir, 'result.json'), JSON.stringify(records, null, 2), { mode: 0o600 });
  console.log('EVIDENCE', dir);
}
