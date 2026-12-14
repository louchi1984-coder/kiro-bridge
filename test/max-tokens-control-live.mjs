// Real ACP control-plane verification, isolated settings, no session/prompt.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { AcpClient } from '../src/kiro/acp-client.js';

if (process.env.KB_LIVE !== '1') throw new Error('Set KB_LIVE=1; reads the current model catalog but sends no inference prompts.');
const dir = await mkdtemp(resolve('work/max-tokens-control-'));
const models = ['claude-sonnet-5.5', 'claude-opus-5.5'];
const evidence = [];
let passed = false;
try {
  for (const model of models) {
    const base = join(dir, model), kiroHome = join(base, 'kiro'), cwd = join(base, 'workspace');
    for (const path of [cwd, join(kiroHome, 'settings'), join(kiroHome, 'agents')]) await mkdir(path, { recursive: true });
    await writeFile(join(kiroHome, 'settings/cli.json'), JSON.stringify({
      'chat.modelDefaults': { [model]: { max_tokens: 2048 } }, 'chat.disableInheritingDefaultResources': true,
    }));
    await writeFile(join(kiroHome, 'agents/probe.json'), JSON.stringify({
      name: 'probe', prompt: 'Control-only probe', tools: [], allowedTools: [], resources: [], mcpServers: {},
    }));
    const client = new AcpClient({ command: '/Applications/Kiro CLI.app/Contents/MacOS/kiro-cli-chat',
      args: ['acp', '--agent-engine', 'v2', '--agent', 'probe', '--model', model], cwd,
      env: { ...process.env, KIRO_HOME: kiroHome, HTTP_PROXY: 'http://127.0.0.1:7892',
        HTTPS_PROXY: 'http://127.0.0.1:7892', ALL_PROXY: 'http://127.0.0.1:7892', NO_PROXY: '127.0.0.1,localhost,::1' }, timeout: 25000 });
    const metadata = [], steps = [];
    let sessionId, conversationId;
    client.on('notification', message => { if (message.method === '_kiro.dev/metadata') metadata.push(message.params); });
    async function snapshot(label, level, expectedLimit) {
      const result = await client.call('_kiro.dev/commands/execute', { sessionId, command: { command: 'effort', args: { level } } });
      assert.equal(result.success, true);
      // The command response precedes persistence. A unique effort value confirms
      // this snapshot belongs to the latest operation, not the preceding one.
      let state;
      const deadline = Date.now() + 5000;
      do {
        await sleep(100);
        state = JSON.parse(await readFile(join(kiroHome, 'sessions/cli', `${sessionId}.json`), 'utf8')).session_state.rts_model_state;
        if (state.additional_fields?.overrides?.output_config?.effort === level) break;
      } while (Date.now() < deadline);
      assert.equal(state.additional_fields?.overrides?.output_config?.effort, level);
      conversationId ??= state.conversation_id;
      assert.equal(state.conversation_id, conversationId);
      assert.equal(state.model_info?.model_id, model);
      const step = { label, pid: client.process.pid, sessionId, conversationId, overrides: state.additional_fields.overrides };
      steps.push(step);
      assert.equal(step.overrides.max_tokens, expectedLimit);
    }
    async function defaults(value) {
      await client.call('_kiro.dev/settings/set', { key: 'chat.modelDefaults', value });
      assert.deepEqual((await client.call('_kiro.dev/settings/list', {}))['chat.modelDefaults'], value);
    }
    async function reselect() { await client.call('session/set_model', { sessionId, modelId: model }); }
    try {
      await client.initialize();
      const session = await client.call('session/new', { cwd, mcpServers: [] });
      sessionId = session.sessionId;
      assert.ok(session.models?.availableModels?.length, 'A real model catalog is required');
      await snapshot('initial-default2048', 'low', 2048);
      await defaults({ [model]: { max_tokens: 4096 } });
      await snapshot('settings-only4096', 'high', 2048);
      await reselect();
      await snapshot('same-model-applies4096', 'medium', 4096);
      await defaults({ [model]: { max_tokens: 8192 } });
      await reselect();
      await snapshot('same-model-applies8192', 'xhigh', 8192);
      await defaults({});
      await reselect();
      await snapshot('same-model-clears-limit', 'max', undefined);
      assert.ok(metadata.every(event => !event.meteringUsage?.length));
    } finally {
      await client.close();
      evidence.push({ model, steps, metadata });
    }
  }
  passed = true;
} finally {
  await writeFile(join(dir, 'result.json'), JSON.stringify({ passed, inferencePrompts: 0, evidence }, null, 2));
  console.log(JSON.stringify({ passed, inferencePrompts: 0, evidence: join(dir, 'result.json') }));
}
