import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRequest } from '../src/api/anthropic.js';
test('Desktop inline system messages preserve instructions and leave user history', () => {
  const body = parseRequest({ system: 'top', messages: [{ role: 'user', content: 'task' }, { role: 'system', content: 'desktop' }] });
  assert.deepEqual(body.system, [{ type: 'text', text: 'top' }, { type: 'text', text: 'desktop' }]);
  assert.deepEqual(body.messages, [{ role: 'user', content: 'task' }]);
  assert.throws(() => parseRequest({ messages: [{ role: 'system', content: 'only system' }] }));
});

test('Desktop one-token dot probe reaches ACP with a minimal response instruction', async () => {
  const { replayPrompt } = await import('../src/conv/replay.js');
  const probe = { model: 'claude-opus-5.5', max_tokens: 1, messages: [{ role: 'user', content: '.' }] };
  assert.ok(replayPrompt(probe).some(block => block.text?.includes('single period')));
  assert.ok(!replayPrompt({ ...probe, max_tokens: 100 }).some(block => block.text?.includes('single period')));
  assert.ok(!replayPrompt({ ...probe, system: 'Follow my instructions' }).some(block => block.text?.includes('single period')));
});
