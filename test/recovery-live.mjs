import assert from 'node:assert/strict';
import { readFile, writeFile, appendFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
if (process.env.KB_LIVE !== '1') throw new Error('Set KB_LIVE=1');
const after = process.argv.includes('--after-restart'); const path = 'work/recovery-live-state.json';
const state = after ? JSON.parse(await readFile(path, 'utf8')) : { id: `kb-recovery-${randomUUID()}`, marker: `MEMORY_${randomUUID().slice(0, 8)}`, messages: [], system: 'Respond concisely. Never call tools during this memory validation.' };
const { apiKey } = JSON.parse(await readFile('work/data/config.json', 'utf8'));
const tools = [{ name: 'Probe', description: 'Not needed during this validation.', input_schema: { type: 'object', properties: {} } }];
async function turn(text, extra = {}) {
  state.messages.push({ role: 'user', content: text });
  const response = await fetch('http://127.0.0.1:47810/v1/messages', { method: 'POST', headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', 'x-claude-code-session-id': state.id }, body: JSON.stringify({ model: 'claude-kiro-opus-5.5', system: state.system, tools, messages: state.messages, stream: false, ...extra }), signal: AbortSignal.timeout(180000) });
  assert.equal(response.status, 200); const body = await response.json(); assert.equal(body.stop_reason, 'end_turn'); state.messages.push({ role: 'assistant', content: body.content }); console.log(JSON.stringify(body.content)); return JSON.stringify(body.content);
}
if (after) {
  assert.ok((await turn('What exact validation marker did we retain? Return it only.')).includes(state.marker));
  await appendFile('docs/validation.md', `\nReal bridge-process restart replay passed for ${state.id}; retained ${state.marker} from HTTP message history. This tests API replay, not interactive Claude /compact or Esc UI.\n`);
} else {
  await turn(`Remember this validation marker: ${state.marker}. Acknowledge it.`);
  assert.ok((await turn('What is the exact validation marker?')).includes(state.marker));
  state.messages = [{ role: 'user', content: `Compacted conversation summary: our validation marker is ${state.marker}.` }];
  assert.ok((await turn('Continue after compaction. Return our marker only.')).includes(state.marker));
  await appendFile('docs/validation.md', `\nReal Opus incremental memory and compacted-prefix reconstruction passed for ${state.id}; pending process-restart replay. Evidence: ${path}.\n`);
}
await writeFile(path, JSON.stringify(state, null, 2));
