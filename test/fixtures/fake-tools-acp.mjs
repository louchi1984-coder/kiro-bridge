import readline from 'node:readline';
import { readFile, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
const agent = JSON.parse(await readFile(join(process.cwd(), '.kiro/agents', `${process.argv[2]}.json`), 'utf8'));
const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
const chunk = text => send({ method: 'session/update', params: { sessionId: 'fake-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
let rpcId = 0, generation = 0; const tool = agent.mcpServers.cc;
let defaults = {}, maxTokens;
const receiptId = 'steer-132e7efa5c9d4289b1294ba7684febc7';
const queuedId = 'steer-05db76a9125f40f0b2b4c8f59e2a25d5';
let steeringMessage;
const receipt = [`[STEERING ${receiptId}: 只是工作目录更新，没有改变任务。]`,
  '[STEERING: steer-f22ec1745b604e69bd4af139718bfcc9 说明已进入计划模式、只能读不能写。]',
  '[STEERING: 无新的转向消息,本条不适用]',
  '[STEERING steer-d5b4b0cc]'].join('\n');
const mcp = async (method, params) => {
  const response = await fetch(tool.url, { method: 'POST', headers: { authorization: `Bearer ${process.env.KB_MCP_TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }) });
  const result = (await response.json()).result;
  if (method === 'tools/call' && process.env.KB_FAKE_TRACE) await appendFile(process.env.KB_FAKE_TRACE, JSON.stringify({ pid: process.pid, method: 'tool_result', result }) + '\n');
  return result;
};
async function prompt(msg, round) {
  const text = JSON.stringify(msg.params.prompt);
  if (process.env.KB_FAKE_TRACE) await appendFile(process.env.KB_FAKE_TRACE, JSON.stringify({ pid: process.pid, method: 'prompt', prompt: msg.params.prompt, maxTokens, effort, kiroHome: process.env.KIRO_HOME }) + '\n');
  if (text.includes('CRASH')) { process.exit(7); }
  if (text.includes('TIMEOUT')) return;
  if (text.includes('USE_TOOL') && tool) {
    chunk('working');
    const count = text.includes('MANY_TOOLS') ? 12 : text.includes('TWO_TOOLS') ? 2 : 1;
    for (let i = 0; i < count; i++) {
      const result = await mcp('tools/call', { name: 'Probe', arguments: { step: i } });
      if (round !== generation) return;
      if (steeringMessage) {
        send({ method: '_kiro.dev/session/update', params: { sessionId: 'fake-session', update: { sessionUpdate: 'AgentExecutionSteeringInjected', messageId: queuedId, content: steeringMessage } } });
        steeringMessage = undefined;
      }
      chunk(JSON.stringify(result));
      if (process.env.KB_FAKE_STEERING_RECEIPT) for (const part of '\n' + receipt) chunk(part);
    }
  } else if (text.includes('REPEAT_RECEIPT')) {
    chunk('answer\n' + receipt);
  } else if (text.includes('INTERLEAVE')) {
    chunk('first');
    send({ method: 'session/update', params: { sessionId: 'fake-session', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'reason' } } } });
    chunk('second');
  } else chunk('hello world');
  if (round !== generation) return;
  send({ method: '_kiro.dev/metadata', params: { sessionId: 'fake-session', meteringUsage: [{ value: 0.125, unit: 'credit' }] } });
  send({ id: msg.id, result: { stopReason: 'end_turn' } });
}
let current, effort;
for await (const line of readline.createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1 } });
  else if (msg.method === '_session/steer') {
    if (process.env.KB_FAKE_TRACE) await appendFile(process.env.KB_FAKE_TRACE, JSON.stringify({ pid: process.pid, method: 'steer', sessionId: msg.params.sessionId, message: msg.params.message }) + '\n');
    if (process.env.KB_FAKE_STEERING_RECEIPT) {
      steeringMessage = msg.params.message;
      send({ method: '_kiro.dev/session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'AgentExecutionUserMessageQueued', messageId: queuedId, content: msg.params.message } } });
    }
    send({ id: msg.id, result: { queued: true } });
  }
  else if (msg.method === 'session/set_model') {
    maxTokens = defaults[msg.params.modelId]?.max_tokens; effort = undefined;
    if (process.env.KB_FAKE_TRACE) await appendFile(process.env.KB_FAKE_TRACE, JSON.stringify({ pid: process.pid, method: 'model', modelId: msg.params.modelId, sessionId: msg.params.sessionId }) + '\n');
    send({ id: msg.id, result: {} });
  }
  else if (msg.method === '_kiro.dev/settings/list') send({ id: msg.id, result: { 'chat.modelDefaults': defaults } });
  else if (msg.method === '_kiro.dev/settings/set') { defaults = msg.params.value; send({ id: msg.id, result: {} }); }
  else if (msg.method === '_kiro.dev/commands/execute') {
    const level = msg.params.command.args.level, supported = process.env.KB_FAKE_NO_EFFORT !== '1';
    if (level && supported) effort = level;
    if (process.env.KB_FAKE_TRACE) await appendFile(process.env.KB_FAKE_TRACE, JSON.stringify({ pid: process.pid, method: 'effort', level, supported }) + '\n');
    send({ id: msg.id, result: { success: supported } });
    send({ method: '_kiro.dev/metadata', params: { sessionId: 'fake-session', reasoning: { support: supported ? 'alwaysOn' : 'unavailable', effort, effortLevels: supported ? ['low', 'medium', 'high', 'xhigh', 'max'] : [] } } });
  }
  else if (msg.method === 'session/new') { if (tool) { await mcp('initialize', { protocolVersion: '2025-03-26' }); await mcp('tools/list', {}); } send({ id: msg.id, result: { sessionId: 'fake-session' } }); }
  else if (msg.method === 'session/load') { if (process.env.KB_FAKE_LOAD_FAIL) send({ id: msg.id, error: { code: -32000, message: 'Session missing' } }); else { if (tool) { await mcp('initialize', { protocolVersion: '2025-03-26' }); await mcp('tools/list', {}); } send({ id: msg.id, result: {} }); } }
  else if (msg.method === 'session/prompt') { current = msg.id; void prompt(msg, ++generation).catch(error => send({ id: msg.id, error: { code: -32000, message: error.message } })); }
  else if (msg.method === 'session/cancel') { generation++; if (current) send({ id: current, result: { stopReason: 'cancelled' } }); }
}
