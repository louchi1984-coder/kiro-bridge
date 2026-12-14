import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createAgent } from '../src/kiro/agent-files.js';
import { createProcessHome } from '../src/kiro/process-home.js';
import { AcpClient } from '../src/kiro/acp-client.js';
import { effortCommand } from '../src/kiro/effort.js';
import { createProcessHome as baselineHome } from '../work/isolated-kiro-config/baseline/process-home.js';
import { createAgent as baselineAgent } from '../work/isolated-kiro-config/baseline/agent-files.js';
if (process.env.KB_LIVE !== '1') throw new Error('Set KB_LIVE=1; control requests only.');
const dir = await mkdtemp(resolve('work/isolation-controls-'));
const source = join(dir, 'original');
await mkdir(join(source, 'settings'), { recursive: true });
const initial = JSON.stringify({ 'chat.disableInheritingDefaultResources': true });
await writeFile(join(source, 'settings/cli.json'), initial);
const env = { ...process.env, KIRO_HOME: source, KIRO_NO_AUTO_UPDATE: '1', HTTPS_PROXY: 'http://127.0.0.1:7892', HTTP_PROXY: 'http://127.0.0.1:7892', ALL_PROXY: 'http://127.0.0.1:7892', NO_PROXY: '127.0.0.1,localhost,::1' };
const results = [];
for (const isolated of [false, true]) {
 const agent = await (isolated ? createAgent : baselineAgent)(dir, String(isolated));
 const home = await (isolated ? createProcessHome : baselineHome)(dir, env);
 const client = new AcpClient({ command: '/Applications/Kiro CLI.app/Contents/MacOS/kiro-cli-chat', args: ['acp', '--agent', agent.name, '--model', 'claude-sonnet-5.5', '--agent-engine', 'v2'], cwd: agent.cwd, env: { ...env, KIRO_HOME: home.path }, timeout: 30000 });
 const result = { isolated, models: [] }; results.push(result);
 try {
  await client.initialize();
  const session = await client.call('session/new', { cwd: agent.cwd, mcpServers: [] });
  assert.ok(session.models?.availableModels?.length,
    'Kiro model catalog was not loaded; effort/max_tokens capability cannot be assessed');
  for (const model of ['claude-sonnet-5.5', 'claude-opus-5.5']) {
   await client.call('session/set_model', { sessionId: session.sessionId, modelId: model });
   const before = (await effortCommand(client, session.sessionId)).reasoning;
   const supported = before.effortLevels?.[0];
   const changed = supported ? (await effortCommand(client, session.sessionId, supported)).reasoning : null;
   await client.call('_kiro.dev/settings/set', { key: 'chat.modelDefaults', value: { [model]: { max_tokens: 32768 } } });
   await client.call('session/set_model', { sessionId: session.sessionId, modelId: model });
   const after = (await effortCommand(client, session.sessionId)).reasoning;
   let state;
   for (let n = 0; n < 50; n++) {
    await new Promise(r => setTimeout(r, 100));
    state = JSON.parse(await readFile(join(source, 'sessions/cli', `${session.sessionId}.json`), 'utf8')).session_state.rts_model_state;
    if (state.additional_fields?.overrides?.max_tokens === 32768) break;
   }
   result.models.push({ model, before, changed, after, maxTokens: state.additional_fields?.overrides?.max_tokens });
  }
 } finally { await client.close(); await home.remove(); await agent.remove(); }
}
await writeFile(join(dir, 'result.json'), JSON.stringify({ inferencePrompts: 0, results }, null, 2));
assert.deepEqual(results[0].models, results[1].models);
assert.equal(await readFile(join(source, 'settings/cli.json'), 'utf8'), initial);
console.log(JSON.stringify({ passed: true, evidence: join(dir, 'result.json'), results }));
