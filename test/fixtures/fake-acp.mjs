import readline from 'node:readline';
const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
let prompt;
for await (const line of readline.createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1 } });
  else if (msg.method === 'session/new') send({ id: msg.id, result: { sessionId: 'fake-session' } });
  else if (msg.method === 'session/cancel') { if (prompt) send({ id: prompt, result: { stopReason: 'cancelled' } }); }
  else if (msg.method === 'session/prompt') {
    const text = JSON.stringify(msg.params.prompt); prompt = msg.id;
    const failure = {
      NETWORK_ERROR: 'Encountered an error in the response stream: An unknown error occurred: dispatch failure',
      MODEL_ERROR: "The model 'claude-opus-5.5' is not available. Please use '/model' to select a different model",
      SUSPENDED_ERROR: 'Your User ID (PRIVATE_ACCOUNT) temporarily is suspended. We detected unusual user activity and locked it as a security precaution.',
      OVERLOADED_ERROR: 'ModelOverloadedError: service overloaded',
    };
    const reason = Object.entries(failure).find(([marker]) => text.includes(marker))?.[1];
    if (reason) { send({ id: msg.id, error: { code: -32603, message: 'Internal error', data: reason + ' PRIVATE_TOKEN' } }); continue; }
    if (text.includes('QUOTA_ERROR')) { send({ id: msg.id, error: { code: -32603, message: 'Internal error', data: 'The monthly usage limit has been reached' } }); continue; }
    if (text.includes('INTERNAL_ERROR')) {
      process.stderr.write('x'.repeat(20000) + 'PRIVATE_UPSTREAM_REASON');
      setTimeout(() => send({ id: msg.id, error: { code: -32603, message: 'Internal error', data: { reason: 'PRIVATE_ERROR_DATA' } } }), 20);
      continue;
    }
    if (text.includes('CRASH')) process.exit(7);
    if (text.includes('TIMEOUT')) continue;
    if (text.includes('PERMISSION')) { send({ id: 'permission', method: 'session/request_permission', params: { options: [{ kind: 'reject_once', optionId: 'deny' }] } }); continue; }
    if (text.includes('THINK_ONLY')) { const timer = setInterval(() => send({ method: 'session/update', params: { sessionId: 'fake-session', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'still thinking' } } } }), 50); timer.unref(); continue; }
    if (text.includes('THINK')) send({ method: 'session/update', params: { sessionId: 'fake-session', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'pondering' } } } });
    for (const [i, chunk] of ['hello ', 'world'].entries()) setTimeout(() => send({ method: 'session/update', params: { sessionId: 'fake-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } } } }), i * 60);
    setTimeout(() => { send({ method: '_kiro.dev/metadata', params: { sessionId: 'fake-session', meteringUsage: [{ value: 0.125, unit: 'credit' }] } }); send({ id: msg.id, result: { stopReason: 'end_turn' } }); }, 180);
  } else if (msg.id === 'permission') send({ id: prompt, result: msg.result });
}
