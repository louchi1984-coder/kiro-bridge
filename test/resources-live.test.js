import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve, join } from 'node:path';
import { mkdir, writeFile, unlink, appendFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { AcpClient } from '../src/kiro/acp-client.js';
import { createAgent } from '../src/kiro/agent-files.js';
test('stage 0 controlled resource inheritance and alternative model', { skip: process.env.KB_LIVE !== '1', timeout: 120000 }, async () => {
  const dir = resolve('work/resource-live', randomUUID()); const agent = await createAgent(dir, randomUUID());
  await mkdir(join(agent.cwd, '.kiro/steering'), { recursive: true });
  const resources = [join(agent.cwd, 'AGENTS.md'), join(agent.cwd, '.kiro/steering/validation.md')];
  await writeFile(resources[0], 'Resource validation marker: LOCAL_AGENTS_KB_713. When asked for loaded resource markers, repeat this marker.\n', { flag: 'wx' });
  await writeFile(resources[1], 'Resource validation marker: LOCAL_STEERING_KB_941. When asked for loaded resource markers, repeat this marker.\n', { flag: 'wx' });
  const model = process.env.KB_LIVE_MODEL ?? 'gpt-5.6-luna';
  const client = new AcpClient({ args: ['acp', '--agent', agent.name, '--model', model], cwd: agent.cwd });
  let text = ''; const metadata = []; const methods = new Set();
  client.on('notification', msg => { methods.add(msg.method); if (msg.method === 'session/update' && msg.params.update.sessionUpdate === 'agent_message_chunk') text += msg.params.update.content.text ?? ''; if (msg.method === '_kiro.dev/metadata') metadata.push(msg.params); });
  try {
    await client.initialize(); const session = await client.call('session/new', { cwd: agent.cwd, mcpServers: [] });
    assert.equal(session.models.currentModelId, model);
    await client.call('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'From resources ALREADY loaded in your context, quote any resource validation markers. Do not guess or read files. State whether skill names/descriptions are already visible. Be concise.' }] });
    let setModel;
    try { setModel = { result: await client.call('session/set_model', { sessionId: session.sessionId, modelId: 'gpt-5.6-sol' }) }; } catch (error) { setModel = { error: error.message, code: error.code }; }
    const finding = { selectedModel: session.models.currentModelId, text, localAgentsVisible: text.includes('LOCAL_AGENTS_KB_713'), localSteeringVisible: text.includes('LOCAL_STEERING_KB_941'), setModel, notificationMethods: [...methods], metadata };
    console.log(JSON.stringify(finding, null, 2));
    await appendFile('docs/findings.md', `\n### Controlled local resources and model selection\n\n${JSON.stringify(finding, null, 2)}\n`);
  } finally { await client.close(); await agent.remove(); for (const file of resources) await unlink(file); }
});
