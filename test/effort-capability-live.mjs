// Real ACP control-plane verification only: never send session/prompt.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { AcpClient } from '../src/kiro/acp-client.js';
import { createAgent } from '../src/kiro/agent-files.js';
import { effortCommand, effortLevels } from '../src/kiro/effort.js';

if (process.env.KB_LIVE !== '1') throw new Error('Set KB_LIVE=1; this probe uses real Kiro but sends no inference prompts.');
const dir = await mkdtemp(resolve('work/effort-control-')), kiroHome = join(dir, 'kiro');
await mkdir(kiroHome);
const agent = await createAgent(dir, 'effort-probe');
const events = [], evidence = [];
const env = { ...process.env, KIRO_HOME: kiroHome, HTTP_PROXY: 'http://127.0.0.1:7892', HTTPS_PROXY: 'http://127.0.0.1:7892', ALL_PROXY: 'http://127.0.0.1:7892', NO_PROXY: '127.0.0.1,localhost,::1' };
async function connect(model, sessionId, launchEffort) {
  const client = new AcpClient({ args: ['acp', '--agent', agent.name, '--model', model, '--agent-engine', 'v2', ...(launchEffort ? ['--effort', launchEffort] : [])], cwd: agent.cwd, env, timeout: 20000 });
  client.on('notification', message => { if (message.method === '_kiro.dev/metadata') events.push(message.params); });
  try {
    await client.initialize();
    const session = await client.call(sessionId ? 'session/load' : 'session/new', { cwd: agent.cwd, mcpServers: [], ...(sessionId ? { sessionId } : {}) });
    if (!sessionId) assert.ok(session.models?.availableModels?.length,
      'Kiro model catalog was not loaded; reasoning support cannot be assessed');
    return { client, sessionId: sessionId ?? session.sessionId };
  } catch (error) { await client.close(); throw error; }
}
try {
  for (const model of ['claude-sonnet-5.5', 'claude-opus-5.5']) {
    const first = await connect(model, undefined, 'low');
    try {
      assert.equal((await effortCommand(first.client, first.sessionId)).reasoning.effort, 'low');
      for (const level of effortLevels) {
        const result = await effortCommand(first.client, first.sessionId, level);
        assert.equal(result.reasoning.effort, level); evidence.push({ model, phase: 'new', level, confirmed: result.reasoning });
      }
    } finally { await first.client.close(); }
    const restored = await connect(model, first.sessionId);
    try {
      const before = await effortCommand(restored.client, restored.sessionId);
      const after = await effortCommand(restored.client, restored.sessionId, 'high');
      assert.equal(after.reasoning.effort, 'high'); evidence.push({ model, phase: 'loaded', before: before.reasoning, after: after.reasoning });
    } finally { await restored.client.close(); }
  }
  const haiku = await connect('claude-haiku-4.5');
  try {
    const info = await effortCommand(haiku.client, haiku.sessionId);
    assert.equal(info.reasoning.support, 'unavailable');
    await assert.rejects(effortCommand(haiku.client, haiku.sessionId, 'high'), { status: 400 });
    evidence.push({ model: 'claude-haiku-4.5', confirmed: info.reasoning });
  } finally { await haiku.client.close(); }
  assert.deepEqual(JSON.parse(await readFile(join(kiroHome, 'settings/cli.json'), 'utf8')), {}, 'session effort must not become a global default');
  assert.ok(events.every(event => !event.meteringUsage), 'no inference metering expected');
  await writeFile(join(dir, 'result.json'), JSON.stringify({ passed: true, inferencePrompts: 0, evidence }, null, 2));
  console.log(JSON.stringify({ passed: true, inferencePrompts: 0, evidence: join(dir, 'result.json') }));
} finally { await agent.remove(); }
