import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageWriter } from '../src/api/anthropic.js';
import { normalizeMessage, prefixMatches, systemIdentity } from '../src/conv/replay.js';
import { configureDesktop, profilePaths, atomicWrite } from '../src/desktop/profiles.js';

function response() {
  const res = new EventEmitter(); res.output = '';
  res.writeHead = () => {}; res.flushHeaders = () => {};
  res.write = text => { res.output += text; return true; };
  res.end = text => { res.output += text ?? ''; res.writableEnded = true; res.emit('close'); };
  return res;
}
function collect(output) {
  const content = [];
  for (const event of output.trim().split('\n\n').map(block => JSON.parse(block.split('\ndata: ')[1]))) {
    if (event.type === 'content_block_start') content[event.index] = { ...event.content_block };
    if (event.delta?.type === 'text_delta') content[event.index].text += event.delta.text;
    if (event.delta?.type === 'thinking_delta') content[event.index].thinking += event.delta.thinking;
  }
  return content;
}
const body = { model: 'claude-sonnet-5.5', messages: [{ role: 'user', content: 'hi' }], thinking: { type: 'enabled', budget_tokens: 1024 } };

test('audit: nonstream thinking content must agree with streaming content', async () => {
  const run = async stream => {
    const res = response(), writer = new MessageWriter(res, { ...body, stream });
    writer.thinking('reason'); writer.chunk('answer'); await writer.finish();
    return stream ? collect(res.output) : JSON.parse(res.output).content;
  };
  assert.deepEqual(await run(false), await run(true));
});

test('audit: interleaved text/thinking echoed by Claude must match saved history', async () => {
  const res = response(), writer = new MessageWriter(res, { ...body, stream: true });
  writer.chunk('first'); writer.thinking('reason'); writer.chunk('second'); await writer.finish();
  const history = [normalizeMessage({ role: 'assistant', content: writer.message.content })];
  const echoed = [{ role: 'assistant', content: collect(res.output) }];
  assert.ok(prefixMatches(history, echoed), 'wire block boundaries must survive in saved history');
});

test('audit: Desktop profile rejects model IDs outside CC Switch role allowlist before writing', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kb-cc-audit-')); t.after(() => rm(root, { recursive: true, force: true }));
  const options = { home: root, backupRoot: join(root, 'backup'), baseUrl: 'http://127.0.0.1:47810', apiKey: 'test', mode: 'bridge' };
  await atomicWrite(profilePaths(root)[3], JSON.stringify({ inferenceModels: ['claude-kiro-auto'] }));
  await assert.rejects(configureDesktop(options), /model|模型/i);
});

test('audit: rotating Claude billing metadata must not rebuild the same conversation', () => {
  const a = 'x-anthropic-billing-header: cc_version=2; cch=aaa;\n\nFollow these rules.';
  const b = 'x-anthropic-billing-header: cc_version=2; cch=bbb;\n\nFollow these rules.';
  assert.equal(systemIdentity(a), systemIdentity(b));
  const quoted = 'Keep this example:\nx-anthropic-billing-header: literal';
  assert.equal(systemIdentity(quoted), quoted, 'later occurrences are instructions, not transport metadata');
});

test('audit: thinking display omitted must not leak reasoning text', async () => {
  const res = response(), writer = new MessageWriter(res, { ...body, stream: true, thinking: { type: 'adaptive', display: 'omitted' } });
  writer.thinking('hidden reason'); writer.chunk('answer'); await writer.finish();
  assert.ok(!res.output.includes('hidden reason'));
});
