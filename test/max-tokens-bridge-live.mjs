// Control-only acceptance through the production Conversation implementation.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Conversation } from '../src/conv/conversation.js';

if (process.env.KB_LIVE !== '1') throw new Error('Set KB_LIVE=1; no inference prompts are sent.');
const dir = await mkdtemp(resolve('work/max-tokens-bridge-'));
const source = join(dir, 'original');
await mkdir(join(source, 'settings'), { recursive: true });
const baseline = JSON.stringify({ 'chat.disableInheritingDefaultResources': true });
await writeFile(join(source, 'settings/cli.json'), baseline);
const config = { dataDir: dir, command: '/Applications/Kiro CLI.app/Contents/MacOS/kiro-cli-chat', promptTimeout: 25000,
  kiroEnv: { ...process.env, KIRO_HOME: source, HTTP_PROXY: 'http://127.0.0.1:7892', HTTPS_PROXY: 'http://127.0.0.1:7892', ALL_PROXY: 'http://127.0.0.1:7892', NO_PROXY: '127.0.0.1,localhost,::1' } };
const body = { model: 'claude-sonnet-5.5', messages: [{ role: 'user', content: 'control only' }] };
const metadata = [], steps = [], conversations = [];
const make = checkpoint => {
  const c = new Conversation({ body, model: body.model, config, token: 'control', onMetadata: data => metadata.push(data), checkpoint });
  conversations.push(c); return c;
};
async function snapshot(c, expected, effort, label) {
  await c.configureEffort({ output_config: { effort } });
  let state;
  for (let i = 0; i < 50; i++) {
    await sleep(100);
    state = JSON.parse(await readFile(join(source, 'sessions/cli', `${c.sessionId}.json`), 'utf8')).session_state.rts_model_state;
    if (state.additional_fields?.overrides?.output_config?.effort === effort) break;
  }
  assert.equal(state.additional_fields?.overrides?.output_config?.effort, effort);
  assert.equal(state.additional_fields.overrides.max_tokens, expected);
  steps.push({ label, sessionId: c.sessionId, conversationId: state.conversation_id, overrides: state.additional_fields.overrides });
}
let passed = false;
try {
  const a = make(); await a.start();
  await a.configureModel(body.model, 32768); await snapshot(a, 32768, 'low', 'initial');
  const b = make(); await b.start();
  await b.configureModel(body.model, 64000); await snapshot(b, 64000, 'high', 'parallel');
  await a.configureModel(body.model, 48000); await snapshot(a, 48000, 'medium', 'changed');
  await snapshot(b, 64000, 'xhigh', 'other session unchanged');
  const checkpoint = { id: a.id, sessionId: a.sessionId, maxTokens: a.maxTokens, historyHashes: [] };
  await a.close();
  const restored = make(checkpoint); await restored.start();
  await restored.configureModel(body.model, 48000); await snapshot(restored, 48000, 'max', 'restored');
  assert.equal(steps[0].conversationId, steps.at(-1).conversationId);
  await restored.configureModel(body.model); await snapshot(restored, undefined, 'low', 'cleared');
  await restored.configureModel(body.model, 1); await snapshot(restored, undefined, 'medium', 'native ignores max_tokens=1');
  assert.equal(await readFile(join(source, 'settings/cli.json'), 'utf8'), baseline);
  assert.ok(metadata.every(event => !event.meteringUsage?.length));
  passed = true;
} finally {
  for (const c of conversations) await c.close();
  await writeFile(join(dir, 'result.json'), JSON.stringify({ passed, inferencePrompts: 0, steps, metadata }, null, 2));
  console.log(JSON.stringify({ passed, evidence: join(dir, 'result.json') }));
}
