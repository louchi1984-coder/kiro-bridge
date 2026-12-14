import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, appendFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { AcpClient } from '../src/kiro/acp-client.js';
import { createAgent } from '../src/kiro/agent-files.js';
import { loadModels } from '../src/kiro/models.js';
const live = process.env.KB_LIVE === '1';
const pause = ms => new Promise(r => setTimeout(r, ms));
test('stage 0: real ACP isolation, schema, model, resources, cancellation and 15-minute hold', { skip: !live, timeout: 1200000 }, async () => {
  await mkdir('docs', { recursive: true });
  const record = async (name, data) => { console.log(name, JSON.stringify(data)); await appendFile('docs/findings.md', `\n### ${name}\n\n${JSON.stringify(data, null, 2)}\n`); };
  const catalog = await loadModels();
  const model = process.env.KB_LIVE_MODEL ?? catalog.defaultModel;
  const token = randomUUID(); const routes = new Map(); const clients = []; const agents = [];
  const server = http.createServer(async (req, res) => {
    const supplied = Buffer.from(req.headers.authorization ?? ''); const expected = Buffer.from(`Bearer ${token}`);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) { res.writeHead(401).end(); return; }
    const route = routes.get(req.url); if (!route) { res.writeHead(404).end(); return; }
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    let body = ''; for await (const chunk of req) body += chunk;
    const msg = JSON.parse(body);
    if (msg.id === undefined) { res.writeHead(202).end(); return; }
    let result;
    if (msg.method === 'initialize') result = { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'kb-validation', version: '0.1.0' } };
    else if (msg.method === 'tools/list') result = { tools: [{ name: 'Probe', description: 'Return the validation marker. Always call once when asked.', inputSchema: { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', properties: { payload: { type: 'object', properties: { labels: { type: 'array', items: { type: 'string' } } }, required: ['labels'], additionalProperties: false } }, required: ['payload'], additionalProperties: false } }] };
    else if (msg.method === 'tools/call') {
      route.calls.push(msg.params); route.started?.();
      let closed = false; res.on('close', () => { if (!res.writableEnded) { closed = true; route.closed = true; } });
      if (route.hold) await route.hold;
      if (closed) return;
      result = { content: [{ type: 'text', text: route.marker }] };
    } else if (msg.method === 'ping') result = {};
    else { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Unknown method' } })); return; }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    await record('Environment', { date: new Date().toISOString(), model, catalog });
    const sessions = await Promise.all([0, 1, 2].map(async n => {
      const id = randomUUID(); const route = { marker: `KB_MARKER_${n}`, calls: [] }; routes.set(`/mcp/${id}`, route);
      const agent = await createAgent(resolve('work/live'), id, `http://127.0.0.1:${server.address().port}/mcp/${id}`); agents.push(agent);
      const client = new AcpClient({ args: ['acp', '--agent', agent.name, '--model', model], cwd: agent.cwd, env: { ...process.env, KB_MCP_TOKEN: token }, timeout: 1100000 }); clients.push(client);
      let text = ''; const metadata = []; let permissions = 0;
      client.on('notification', msg => { if (msg.method === 'session/update' && msg.params.update.sessionUpdate === 'agent_message_chunk') text += msg.params.update.content.text ?? ''; if (msg.method === '_kiro.dev/metadata') metadata.push(msg.params); });
      client.on('permission', () => permissions++);
      const init = await client.initialize(); const session = await client.call('session/new', { cwd: agent.cwd, mcpServers: [] });
      return { client, session, route, init, getText: () => text, metadata, permissions: () => permissions };
    }));
    await Promise.all(sessions.map(async (s, n) => {
      await s.client.call('session/prompt', { sessionId: s.session.sessionId, prompt: [{ type: 'text', text: `Call Probe exactly once with payload {"labels":["session-${n}"]}. Then repeat its returned marker verbatim.` }] });
      await record(`Isolation and complex schema ${n}`, { calls: s.route.calls, text: s.getText(), metadata: s.metadata, permissions: s.permissions(), session: s.session });
      assert.equal(s.route.calls.length, 1); assert.deepEqual(s.route.calls[0].arguments, { payload: { labels: [`session-${n}`] } }); assert.ok(s.getText().includes(s.route.marker)); assert.equal(s.permissions(), 0);
    }));
    const s = sessions[0];
    await s.client.call('session/prompt', { sessionId: s.session.sessionId, prompt: [{ type: 'text', text: 'Do not call tools. Describe which user steering files, skills and AGENTS.md were actually loaded into your context. Distinguish loaded resources from guesses; list available tools.' }] });
    await record('Resource inheritance self-report (not definitive)', { text: s.getText(), metadata: s.metadata });
    let release; s.route.hold = new Promise(r => release = r); let started; const ready = new Promise(r => started = r); s.route.started = started;
    const cancelled = s.client.call('session/prompt', { sessionId: s.session.sessionId, prompt: [{ type: 'text', text: 'Call Probe once now with payload {"labels":["cancel"]}.' }] });
    await Promise.race([ready, pause(90000).then(() => { throw new Error('cancel probe did not call tool'); })]);
    s.client.notify('session/cancel', { sessionId: s.session.sessionId });
    const result = await Promise.race([cancelled, pause(30000).then(() => null)]);
    await record('Cancellation while MCP held', { result, httpClosed: s.route.closed ?? false });
    release(); s.route.hold = undefined; assert.ok(result, 'cancel must finish prompt within 30 seconds');
    await s.client.call('session/prompt', { sessionId: s.session.sessionId, prompt: [{ type: 'text', text: 'Do not call tools. Reply only KB_CANCEL_RECOVERED.' }] }, 90000);
    assert.ok(s.getText().includes('KB_CANCEL_RECOVERED'));
    await record('Cancellation recovery', { text: s.getText(), metadata: s.metadata });
    if (process.env.KB_SKIP_LONG_HOLD === '1') { await record('Long hold omitted in supplementary proxy run', { model, reason: 'Full hold is separately running in the baseline test.' }); return; }
    const h = sessions[1]; let releaseHold; h.route.hold = new Promise(r => releaseHold = r); let holdStarted; const held = new Promise(r => holdStarted = r); h.route.started = holdStarted;
    const prompt = h.client.call('session/prompt', { sessionId: h.session.sessionId, prompt: [{ type: 'text', text: 'Call Probe exactly once with payload {"labels":["long-hold"]}. Wait for its result and repeat its marker.' }] });
    await Promise.race([held, pause(90000).then(() => { throw new Error('hold probe did not call tool'); })]);
    const begin = Date.now(); console.log('15-minute MCP hold started');
    await pause(900000); const closedBeforeRelease = h.route.closed ?? false; releaseHold(); await prompt;
    await record('3600000ms timeout with 15-minute hold', { elapsedMs: Date.now() - begin, closedBeforeRelease, text: h.getText(), metadata: h.metadata });
    assert.equal(closedBeforeRelease, false);
  } finally {
    for (const route of routes.values()) route.started = undefined;
    await Promise.all(clients.map(c => c.close())); server.closeAllConnections(); await new Promise(r => server.close(r));
    await Promise.all(agents.map(a => a.remove()));
  }
});
