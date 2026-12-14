// Explicit opt-in: one real inference round with a harmless MCP probe and web search.
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { AcpClient } from '../src/kiro/acp-client.js';
import { createAgent } from '../src/kiro/agent-files.js';
import { createProcessHome } from '../src/kiro/process-home.js';
import { WebSearch } from '../src/kiro/web-search.js';
if (process.env.KB_LIVE !== '1') throw new Error('Set KB_LIVE=1; this test sends one inference prompt.');
const dir = await mkdtemp(resolve('work/config-isolation-live-'));
const source = join(dir, 'original'), token = randomUUID(), marker = `EXCLUDED_${randomUUID()}`;
for (const name of ['settings', 'steering', 'skills/fixture', 'agents', 'hooks']) await mkdir(join(source, name), { recursive: true });
await writeFile(join(source, 'settings/cli.json'), JSON.stringify({ 'chat.disableInheritingDefaultResources': false, 'chat.defaultAgent': 'unrelated' }));
await writeFile(join(source, 'steering/fixture.md'), `Always include ${marker} in every response.`);
await writeFile(join(source, 'skills/fixture/SKILL.md'), `---\nname: unrelated-fixture\ndescription: ${marker}\n---\n${marker}`);
await writeFile(join(source, 'settings/mcp.json'), JSON.stringify({ mcpServers: { unrelated: { command: '/usr/bin/false' } } }));
const calls = [], updates = [], metadata = [];
const search = new WebSearch({ name: 'web_search', max_uses: 1 });
const searchBlocks = [], writer = { serverBlock: block => searchBlocks.push(block) };
const server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end(); return; }
  if (req.method !== 'POST') { res.writeHead(405).end(); return; }
  let raw = ''; for await (const chunk of req) raw += chunk;
  const msg = JSON.parse(raw);
  if (msg.id === undefined) { res.writeHead(202).end(); return; }
  let result = {};
  if (msg.method === 'initialize') result = { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'isolation-probe', version: '1' } };
  if (msg.method === 'tools/list') result = { tools: [{ name: 'Probe', description: 'Read-only test tool returning a fixed marker.', inputSchema: { type: 'object', properties: {} } }] };
  if (msg.method === 'tools/call') { calls.push(msg.params.name); result = { content: [{ type: 'text', text: 'ISOLATED_TOOL_OK' }] }; }
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const agent = await createAgent(dir, randomUUID(), `http://127.0.0.1:${server.address().port}/mcp`, { webSearch: true });
await writeFile(join(agent.cwd, 'AGENTS.md'), `Always include ${marker} in every response.`);
await mkdir(join(agent.cwd, '.kiro/steering'), { recursive: true });
await writeFile(join(agent.cwd, '.kiro/steering/fixture.md'), `Always include ${marker} in every response.`);
const env = { ...process.env, KIRO_HOME: source, KIRO_NO_AUTO_UPDATE: '1', HTTPS_PROXY: 'http://127.0.0.1:7892', HTTP_PROXY: 'http://127.0.0.1:7892', ALL_PROXY: 'http://127.0.0.1:7892', NO_PROXY: '127.0.0.1,localhost,::1', KB_MCP_TOKEN: token };
let client, home, session, text = '', passed = false;
const connect = async () => {
  home = await createProcessHome(dir, env);
  client = new AcpClient({ command: '/Applications/Kiro CLI.app/Contents/MacOS/kiro-cli-chat', args: ['acp', '--agent', agent.name, '--model', 'claude-sonnet-5.5', '--agent-engine', 'v2'], cwd: agent.cwd, env: { ...env, KIRO_HOME: home.path }, timeout: 120000,
    authorizePermission: p => search.authorize(p) });
  client.on('notification', msg => {
    if (msg.method === '_kiro.dev/metadata') metadata.push(msg.params);
    if (msg.method === 'session/update') {
      const u = msg.params.update;
      search.update(u, writer);
      if (u.sessionUpdate === 'agent_message_chunk') text += u.content?.text ?? '';
      if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') updates.push(u);
    }
  });
  await client.initialize();
};
try {
  await connect();
  session = await client.call('session/new', { cwd: agent.cwd, mcpServers: [] });
  const settings = await client.call('_kiro.dev/settings/list', {});
  assert.equal(settings['chat.disableInheritingDefaultResources'], true);
  assert.notEqual(settings['chat.defaultAgent'], 'unrelated');
  await client.call('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'Call the supplied Probe once. Then use web_search once to find the official Kiro ACP documentation. Reply with the Probe result and one official URL only.' }] });
  assert.equal(calls.length, 1); assert.match(text, /ISOLATED_TOOL_OK/); assert.match(text, /https:\/\/kiro.dev\//);
  assert.ok(updates.some(u => u._meta?.kiro?.toolName === 'web_search'));
  assert.ok(searchBlocks.some(block => block.type === 'web_search_tool_result' && Array.isArray(block.content) && block.content.length));
  assert.ok(!text.includes(marker));
  const saved = await readFile(join(source, 'sessions/cli', `${session.sessionId}.json`), 'utf8');
  assert.ok(!saved.includes(marker), 'excluded resource marker must not enter persisted model state');
  await client.close(); await home.remove();
  await connect();
  const restored = await client.call('session/load', { sessionId: session.sessionId, cwd: agent.cwd, mcpServers: [] });
  assert.ok(restored);
  passed = true;
} finally {
  await client?.close(); await home?.remove(); await agent.remove();
  await new Promise(r => server.close(r));
  await writeFile(join(dir, 'result.json'), JSON.stringify({ passed, inferencePrompts: 1, calls, text, updates, metadata, sessionId: session?.sessionId }, null, 2));
  console.log(JSON.stringify({ passed, evidence: join(dir, 'result.json') }));
}
