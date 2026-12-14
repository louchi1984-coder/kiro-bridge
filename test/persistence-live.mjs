import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';

if (process.env.KB_LIVE !== '1') throw new Error('Set KB_LIVE=1 for real Kiro requests');
const dataDir = resolve('work/persistence-live', randomUUID()); await mkdir(dataDir, { recursive: true });
const apiKey = randomUUID(), session = randomUUID(), marker = `MEMORY_${randomUUID()}`, toolMarker = `PROBE_${randomUUID()}`;
const children = [], logs = [], messages = [], responses = [];
const tools = [{ name: 'Probe', description: 'Returns a fresh validation marker. Call once when asked.', input_schema: { type: 'object', properties: {}, additionalProperties: false } }];
async function start() {
  const child = spawn(process.execPath, ['src/main.js'], { cwd: resolve('.'), env: { ...process.env, KB_DATA_DIR: dataDir, KB_API_KEY: apiKey, KB_MODEL: 'claude-sonnet-5.5', KB_PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child); child.stderr.resume();
  child.done = new Promise(r => child.once('exit', r));
  const address = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Bridge startup timed out')), 120000); let buffer = '';
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`Bridge exited ${code}`)); });
    child.stdout.on('data', chunk => {
      buffer += chunk;
      let i; while ((i = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
        let record; try { record = JSON.parse(line); } catch { continue; }
        logs.push({ pid: child.pid, ...record });
        if (record.event === 'listening') { clearTimeout(timer); resolve(record.address); }
      }
    });
  });
  return { child, address };
}
async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM'); const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
  await child.done; clearTimeout(timer);
}
async function request(address) {
  const res = await fetch(address + '/v1/messages', { method: 'POST', headers: { 'x-api-key': apiKey, 'x-claude-code-session-id': session }, body: JSON.stringify({ model: 'claude-sonnet-5.5', tools, messages, system: 'Follow the user. Answer concisely and use only supplied tools.' }), signal: AbortSignal.timeout(180000) });
  const body = await res.json(); assert.equal(res.status, 200, JSON.stringify(body)); responses.push(body); messages.push({ role: 'assistant', content: body.content }); return body;
}
try {
  const a = await start(); console.log('FIRST_BRIDGE_STARTED');
  messages.push({ role: 'user', content: `Remember this marker: ${marker}. Reply only OK. Do not call tools.` });
  const first = await request(a.address); assert.equal(first.stop_reason, 'end_turn');
  await stop(a.child); console.log('FIRST_BRIDGE_STOPPED');
  const b = await start(); console.log('SECOND_BRIDGE_STARTED'); assert.notEqual(a.address, b.address);
  messages.push({ role: 'user', content: 'Recall the marker from my first message. Then call Probe exactly once and report both the remembered marker and the fresh tool marker verbatim.' });
  const toolResponse = await request(b.address); assert.equal(toolResponse.stop_reason, 'tool_use');
  const calls = toolResponse.content.filter(x => x.type === 'tool_use'); assert.equal(calls.length, 1); assert.equal(calls[0].name, 'Probe');
  messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: calls[0].id, content: toolMarker }] });
  const final = await request(b.address); assert.equal(final.stop_reason, 'end_turn');
  const text = final.content.filter(x => x.type === 'text').map(x => x.text).join(''); assert.ok(text.includes(marker)); assert.ok(text.includes(toolMarker));
  assert.equal(logs.filter(x => x.event === 'conversation_restored').length, 1);
  assert.equal(logs.filter(x => x.event === 'session_restore_failed').length, 0);
  const prompts = logs.filter(x => x.event === 'prompt_started'); assert.equal(prompts.length, 2); assert.ok(prompts.every(x => !x.replay && x.newMessages === 1));
  console.log('PASS: bridge process restart + new port/token + remembered history + MCP tool round, without replay');
} catch (error) { console.error(error); process.exitCode = 1; }
finally {
  for (const child of children) await stop(child);
  await writeFile(join(dataDir, 'result.json'), JSON.stringify({ logs, responses }, null, 2), { mode: 0o600 });
  const usage = JSON.parse(await readFile(join(dataDir, 'usage.json'), 'utf8').catch(() => '{}'));
  console.log('CAPTURED_CREDITS', usage.credits); console.log('EVIDENCE', dataDir);
}
