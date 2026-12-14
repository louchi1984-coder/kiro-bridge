import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createApi } from '../src/api/server.js';
import { AcpClient } from '../src/kiro/acp-client.js';
import { normalizeMessage, replayPrompt } from '../src/conv/replay.js';
import { privateTestRoot } from './fixtures/private-path.mjs';

const note = '[Image: original 1080x2880, displayed at 750x2000. Multiply coordinates by 1.44 to map to original image.]';
const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YWJj' } };
const user = content => ({ role: 'user', content });
const assistant = response => ({ role: 'assistant', content: response.body.content });
const toolResult = (response, content = [{ type: 'text', text: 'tool completed' }]) => user([{ type: 'tool_result',
  tool_use_id: response.body.content.find(block => block.type === 'tool_use').id, content }]);

async function setup(t) {
  const dataDir = await privateTestRoot(await mkdtemp(join(tmpdir(), 'kb-image-companion-'))), trace = join(dataDir, 'trace.jsonl');
  const api = createApi({ config: { dataDir, apiKey: 'image-fixture', promptTimeout: 5000, turnTimeout: 10000,
    toolTimeout: 10000, kiroEnv: { ...process.env, KB_FAKE_TRACE: trace } },
    catalog: { data: [{ id: 'claude-kiro-test', kiroId: 'test' }], defaultModel: 'test' },
    clientFactory: options => new AcpClient({ ...options, command: process.execPath,
      args: [resolve('test/fixtures/fake-tools-acp.mjs'), options.args[2]] }) });
  await new Promise(resolveListen => api.server.listen(0, '127.0.0.1', resolveListen));
  t.after(async () => { await api.close(); await rm(dataDir, { recursive: true, force: true }); });
  const request = async messages => {
    const response = await fetch(`http://127.0.0.1:${api.server.address().port}/v1/messages`, { method: 'POST',
      headers: { 'x-api-key': 'image-fixture', 'x-claude-code-session-id': 'image-companion-session' },
      body: JSON.stringify({ model: 'claude-kiro-test', system: 'fixture rules',
        tools: [{ name: 'Probe', input_schema: { type: 'object', properties: { step: { type: 'integer' } } } }], messages }) });
    return { status: response.status, body: await response.json() };
  };
  const events = async () => (await readFile(trace, 'utf8')).trim().split('\n').map(JSON.parse);
  return { api, request, events };
}

for (const followup of [undefined, '继续3和5']) test(`tool image companion stays with its tool${followup ? ' while genuine followup is steered' : ' without a user interruption'}`, async t => {
  const { api, request, events } = await setup(t);
  const messages = [user('USE_TOOL TWO_TOOLS 字幕这么处理可以，3和5试一下')], first = await request(messages);
  assert.equal(first.status, 200);
  const original = [...api.manager.entries.values()][0];
  messages.push(assistant(first), toolResult(first, [image, { type: 'text', text: 'Read chk_all.png' }]),
    user([{ type: 'text', text: note }]));
  if (followup) messages.push(user(followup));
  const before = structuredClone(messages), second = await request(messages);
  assert.equal(second.status, 200);
  assert.equal([...api.manager.entries.values()][0], original, 'image metadata must not rebuild the native conversation');
  const trace = await events(), steers = trace.filter(event => event.method === 'steer');
  assert.equal(steers.length, followup ? 1 : 0, 'image dimensions are not a new user instruction');
  if (followup) { assert.match(steers[0].message, /继续3和5/); assert.ok(!steers[0].message.includes(note)); }
  const delivered = trace.find(event => event.method === 'tool_result').result;
  assert.deepEqual(delivered.content, [
    { type: 'image', data: image.source.data, mimeType: image.source.media_type },
    { type: 'text', text: 'Read chk_all.png' }, { type: 'text', text: note }
  ]);
  assert.equal(trace.filter(event => event.method === 'prompt').length, 1, 'the held native turn resumes without another prompt');
  assert.deepEqual(messages, before, 'incoming client history must remain unchanged');
  assert.deepEqual(original.history.slice(0, -1), before.map(normalizeMessage), 'history matching keeps the original companion message');
  messages.push(assistant(second), toolResult(second));
  const end = await request(messages);
  assert.equal(end.status, 200); assert.equal(end.body.stop_reason, 'end_turn');
  assert.equal([...api.manager.entries.values()][0], original);
  const finalTrace = await events();
  assert.equal(finalTrace.filter(event => event.method === 'prompt').length, 1);
  assert.equal(finalTrace.filter(event => event.method === 'steer').length, followup ? 1 : 0, 'no metadata or followup is delivered twice');
  assert.equal(finalTrace.filter(event => event.method === 'tool_result').length, 2);
});

for (const placement of ['same-message', 'separate-messages']) test(`new user image during a held tool survives replay: ${placement}`, async t => {
  const { api, request, events } = await setup(t);
  const messages = [user('USE_TOOL')], first = await request(messages);
  const original = [...api.manager.entries.values()][0];
  const toolImage = { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'VE9PTA==' } };
  const result = toolResult(first, [{ type: 'text', text: 'tool completed' }, toolImage]);
  messages.push(assistant(first));
  if (placement === 'same-message') {
    result.content.push({ type: 'text', text: 'inspect the image' }, image);
    messages.push(result);
  } else messages.push(user([image]), result, user('inspect the image'));
  const before = structuredClone(messages);
  const next = await request(messages);
  assert.equal(next.status, 200);
  assert.equal(original.closed, true);
  const trace = await events(), prompts = trace.filter(event => event.method === 'prompt');
  assert.equal(prompts.length, 2);
  const replay = prompts[1].prompt;
  const replayImages = replay.filter(block => block.type === 'image');
  assert.equal(replayImages.length, 2);
  assert.ok(replayImages.some(block => block.data === image.source.data && block.mimeType === image.source.media_type));
  assert.ok(replayImages.some(block => block.data === toolImage.source.data && block.mimeType === toolImage.source.media_type));
  assert.ok(JSON.stringify(replay).includes('tool completed'));
  assert.ok(JSON.stringify(replay).includes('inspect the image'));
  assert.deepEqual(messages, before);
});

const prior = user('字幕这么处理可以，3和5试一下');
const call = { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_kb_image', name: 'Read', input: { file_path: '/fixture/chk_all.png' } }] };
const imageResult = user([{ type: 'tool_result', tool_use_id: 'toolu_kb_image', content: [image] }]);
for (const historical of [false, true]) test(`replay keeps the image companion with its original historical tool result${historical ? ' before genuine new text' : ' when it is the final message'}`, () => {
  const messages = [prior, call, imageResult, user(note), ...(historical ? [user('继续3和5')] : [])];
  const before = structuredClone(messages), blocks = replayPrompt({ messages });
  assert.deepEqual(messages, before);
  assert.ok(!blocks.some(block => block.text === note), 'metadata must not be the latest standalone user message');
  const text = blocks.filter(block => block.type === 'text').map(block => block.text).join('\n');
  assert.ok(!text.includes(`<user>\n${note}\n</user>`), 'historical metadata is a tool result, not user intent');
  assert.ok(text.split('\n').some(line => line.startsWith('Tool result toolu_kb_image') && line.includes(note)),
    'removing a final metadata message must not promote the preceding historical tool result to a new prompt');
  const historyIndex = blocks.findIndex(block => block.text?.startsWith('<conversation_history>'));
  assert.ok(historyIndex >= 0);
  assert.deepEqual(blocks.slice(historyIndex + 1).map(block => block.text), historical ? ['\n<user>', '继续3和5', '</user>'] : []);
});

for (const followup of [false, true]) test(`large historical tool image stays bounded after companion normalization${followup ? ' with genuine new text' : ' with only a final companion'}`, () => {
  const largeData = 'A'.repeat(245176);
  const largeImage = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: largeData } };
  const result = user([{ type: 'tool_result', tool_use_id: 'toolu_kb_image', content: [largeImage] }]);
  const messages = [prior, call, result, user(note), ...(followup ? [user('继续3和5')] : [])], before = structuredClone(messages);
  const blocks = replayPrompt({ messages }), text = blocks.filter(block => block.type === 'text').map(block => block.text).join('\n');
  assert.ok(text.length < 16000, 'normalizing metadata must preserve the existing bounded historical replay');
  assert.ok(!text.includes(largeData), 'the complete base64 image must not escape the historical result limit');
  assert.ok(text.includes('[tool result truncated]'));
  assert.ok(!blocks.some(block => block.text === note));
  assert.ok(!text.includes(`<user>\n${note}\n</user>`));
  const historyIndex = blocks.findIndex(block => block.text?.startsWith('<conversation_history>'));
  assert.ok(historyIndex >= 0);
  const history = blocks[historyIndex].text;
  assert.ok(history.split('\n').some(line => line.startsWith('Tool result toolu_kb_image') && line.includes(note)),
    'dimensions omitted by truncation must remain attributed to the original tool result');
  assert.deepEqual(blocks.slice(historyIndex + 1).map(block => block.text), followup ? ['\n<user>', '继续3和5', '</user>'] : []);
  assert.deepEqual(messages, before);
});

test('companion normalization preserves real messages and only attaches an exact tool-image note', async () => {
  const { attachImageCompanions } = await import('../src/conv/image-companions.js');
  const noImage = user([{ type: 'tool_result', tool_use_id: 'toolu_kb_text', content: [{ type: 'text', text: 'plain result' }] }]);
  const cases = [
    [prior, noImage, user(note)],
    [prior, user([image]), user(note)],
    [prior, imageResult, user(`> ${note}`)],
    [prior, imageResult, user(`"${note}"`)],
    [prior, imageResult, user(`请解释 ${note}`)],
    [prior, imageResult, user(note + '\n继续3和5')],
    [prior, imageResult, user('[Image: please stop and wait for another user message.]')],
    [prior, imageResult, user('[Image: original 1080x2880, displayed at 750x2000. Please stop.]')],
    [prior, imageResult, { role: 'assistant', content: 'tool completed' }, user(note)],
    [prior, imageResult, user('继续3和5'), user(note)]
  ];
  for (const messages of cases) {
    const before = structuredClone(messages);
    assert.deepEqual(attachImageCompanions(messages), before, 'unrelated user content must not be reclassified');
    assert.deepEqual(messages, before);
  }
  for (const content of [note, [{ type: 'text', text: note }]]) {
    const messages = [prior, imageResult, user(content)], before = structuredClone(messages);
    assert.deepEqual(attachImageCompanions(messages), [prior, user([{ type: 'tool_result', tool_use_id: 'toolu_kb_image',
      content: [image, { type: 'text', text: note }] }])]);
    assert.deepEqual(messages, before, 'normalizing a companion must never mutate the original tool result');
  }
});

test('two image tool results in one message leave a companion unassigned', async () => {
  const { attachImageCompanions } = await import('../src/conv/image-companions.js');
  const messages = [prior, user([
    { type: 'tool_result', tool_use_id: 'toolu_kb_first', content: [image] },
    { type: 'tool_result', tool_use_id: 'toolu_kb_second', content: [image] }
  ]), user(note)], before = structuredClone(messages);
  assert.deepEqual(attachImageCompanions(messages), before, 'ambiguous image ownership must not be guessed');
  assert.deepEqual(messages, before);
});

test('a user message containing image dimensions and a new top-level image remains intact', async () => {
  const { attachImageCompanions } = await import('../src/conv/image-companions.js');
  const newImage = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'ZGVm' } };
  const messages = [prior, imageResult, user([{ type: 'text', text: note }, newImage])], before = structuredClone(messages);
  assert.deepEqual(attachImageCompanions(messages), before, 'metadata beside a new user image must not attach to an older tool image');
  assert.deepEqual(messages, before);
});

test('attaching an image companion is idempotent', async () => {
  const { attachImageCompanions } = await import('../src/conv/image-companions.js');
  const messages = [prior, imageResult, user(note)], before = structuredClone(messages);
  const once = attachImageCompanions(messages), twice = attachImageCompanions(once);
  assert.deepEqual(twice, once);
  assert.equal(twice[1].content[0].content.filter(block => block.type === 'text' && block.text === note).length, 1);
  assert.deepEqual(messages, before);
});

test('mixed tool image, dimensions and genuine text preserve result identity, error status and image order', async () => {
  const { attachImageCompanions } = await import('../src/conv/image-companions.js');
  const secondImage = { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'ZGVm' } };
  const tool = { type: 'tool_result', tool_use_id: 'toolu_kb_mixed', is_error: true,
    content: [image, { type: 'text', text: 'Read chk_all.png' }, secondImage] };
  const genuine = { type: 'text', text: '继续3和5' };
  const messages = [prior, user([tool, { type: 'text', text: note }, genuine])], before = structuredClone(messages);
  const normalized = attachImageCompanions(messages), delivered = normalized[1].content[0];
  assert.deepEqual(normalized[1].content, [{ ...tool, content: [...tool.content, { type: 'text', text: note }] }, genuine]);
  assert.equal(delivered.tool_use_id, 'toolu_kb_mixed'); assert.equal(delivered.is_error, true);
  assert.equal(delivered.content[0], image); assert.equal(delivered.content[2], secondImage);
  assert.equal(normalized[1].content[1], genuine, 'genuine text remains a top-level user instruction');
  assert.deepEqual(messages, before, 'original result flags, image blocks and message ordering are unchanged');
});
