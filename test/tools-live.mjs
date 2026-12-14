import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, appendFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve, join, relative } from 'node:path';
import { randomUUID } from 'node:crypto';
if (process.env.KB_LIVE !== '1') throw new Error('Set KB_LIVE=1 to run real Kiro tool requests');
const { apiKey } = JSON.parse(await readFile('work/data/config.json', 'utf8'));
const folder = resolve('work/stage2-tool-client', randomUUID()); await mkdir(folder, { recursive: true });
await writeFile(join(folder, 'README.md'), 'KIRO_BRIDGE_TOOL_READ_OK\nThis is a bridge validation workspace.\n');
await writeFile(join(folder, 'arithmetic.mjs'), 'export const add = (a, b) => a - b;\n');
await writeFile(join(folder, 'arithmetic.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './arithmetic.mjs';\ntest('positive values', () => assert.equal(add(3, 4), 7));\ntest('negative values', () => assert.equal(add(-2, 3), 1));\n");
const sessionId = `kb-live-${randomUUID()}`; const messages = []; const calls = [];
const tools = [
  { name: 'Bash', description: 'Run a command in the validation workspace. Only ls -1 and node --test arithmetic.test.mjs are available.', input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'], additionalProperties: false } },
  { name: 'Read', description: 'Read a file in the validation workspace; file_path may be a relative filename.', input_schema: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'], additionalProperties: false } },
  { name: 'Write', description: 'Write a file in the validation workspace.', input_schema: { type: 'object', properties: { file_path: { type: 'string' }, content: { type: 'string' } }, required: ['file_path', 'content'], additionalProperties: false } },
];
const safePath = value => { const path = resolve(folder, value); const rel = relative(folder, path); if (rel.startsWith('..') || rel.startsWith('/')) throw new Error('Outside validation workspace'); return path; };
async function execute(call) {
  calls.push({ name: call.name, input: call.input, executor: 'external HTTP client', time: new Date().toISOString() }); console.log(`EXTERNAL TOOL ${calls.length}: ${call.name} ${JSON.stringify(call.input)}`);
  try {
    let content;
    if (call.name === 'Read') content = await readFile(safePath(call.input.file_path), 'utf8');
    else if (call.name === 'Write') { if (relative(folder, safePath(call.input.file_path)) !== 'arithmetic.mjs') throw new Error('Only arithmetic.mjs can be modified'); await writeFile(safePath(call.input.file_path), call.input.content); content = 'File written'; }
    else if (call.name === 'Bash') {
      const command = call.input.command.trim(); let result;
      if (command === 'ls -1') result = await promisify(execFile)('ls', ['-1'], { cwd: folder, timeout: 10000 });
      else if (command === 'node --test arithmetic.test.mjs') result = await promisify(execFile)(process.execPath, ['--test', 'arithmetic.test.mjs'], { cwd: folder, timeout: 10000 });
      else throw new Error('Command not in validation allowlist');
      content = result.stdout + result.stderr;
    } else throw new Error('Unknown tool');
    return { type: 'tool_result', tool_use_id: call.id, content };
  } catch (error) { return { type: 'tool_result', tool_use_id: call.id, is_error: true, content: error.stdout ?? error.message }; }
}
async function request() {
  const response = await fetch('http://127.0.0.1:47810/v1/messages?beta=true', { method: 'POST', headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', 'x-claude-code-session-id': sessionId }, body: JSON.stringify({ model: 'claude-kiro-opus-5.5', stream: true, system: `You are validating a local coding bridge. Only act through supplied tools. All files and commands operate in ${folder}. Follow the requested sequence exactly; no parallel calls or combined commands.`, tools, messages }), signal: AbortSignal.timeout(180000) });
  assert.equal(response.status, 200); const stream = await response.text();
  const events = stream.trim().split('\n\n').map(event => JSON.parse(event.split('\ndata: ')[1]));
  assert.ok(!events.some(e => e.type === 'error'), stream); assert.equal(events.at(-1).type, 'message_stop');
  const message = events.find(e => e.type === 'message_start').message; const blocks = new Map(); const inputs = new Map();
  for (const event of events) {
    if (event.type === 'content_block_start') blocks.set(event.index, event.content_block);
    if (event.delta?.type === 'text_delta') blocks.get(event.index).text += event.delta.text;
    if (event.delta?.type === 'input_json_delta') inputs.set(event.index, (inputs.get(event.index) ?? '') + event.delta.partial_json);
    if (event.type === 'message_delta') message.stop_reason = event.delta.stop_reason;
  }
  for (const [index, input] of inputs) blocks.get(index).input = JSON.parse(input);
  message.content = [...blocks].sort((a, b) => a[0] - b[0]).map(([, block]) => block);
  return message;
}
async function turn(text) {
  messages.push({ role: 'user', content: text }); let result;
  for (let i = 0; i < 30; i++) {
    result = await request(); messages.push({ role: 'assistant', content: result.content });
    const call = result.content.find(block => block.type === 'tool_use'); if (!call) break;
    assert.equal(result.stop_reason, 'tool_use'); assert.equal(result.content.filter(b => b.type === 'tool_use').length, 1);
    messages.push({ role: 'user', content: [await execute(call)] });
  }
  assert.equal(result.stop_reason, 'end_turn'); console.log('FINAL', JSON.stringify(result.content)); return result;
}
await turn('Call Bash with command ls -1, then Read README.md, then report its first line verbatim.');
assert.ok(calls.some(c => c.name === 'Bash')); assert.ok(calls.some(c => c.name === 'Read')); assert.ok(JSON.stringify(messages.at(-1)).includes('KIRO_BRIDGE_TOOL_READ_OK'));
const before = calls.length;
await turn('Repair the add function. Execute these 12 tool calls in order, each as a separate call: (1) Bash ls -1; (2) Read README.md; (3) Read arithmetic.mjs; (4) Read arithmetic.test.mjs; (5) Bash node --test arithmetic.test.mjs, which should fail; (6) Write arithmetic.mjs with the corrected add function; (7) Bash node --test arithmetic.test.mjs; (8) Read arithmetic.mjs; (9) Read arithmetic.test.mjs; (10) Read README.md; (11) Bash node --test arithmetic.test.mjs again; (12) Read arithmetic.mjs. Then summarize the change and passing tests. Do not skip any step.');
assert.ok(calls.length - before >= 12, `only ${calls.length - before} calls`);
const { stdout } = await promisify(execFile)(process.execPath, ['--test', 'arithmetic.test.mjs'], { cwd: folder }); console.log(stdout);
await writeFile(join(folder, 'tool-calls.json'), JSON.stringify({ sessionId, calls, messages }, null, 2));
await appendFile('docs/validation.md', `\n### Stage 2 real Opus external-tool client ${new Date().toISOString()}\n\nKB_LIVE=1 node test/tools-live.mjs passed. Directory/README task and function repair passed; ${calls.length - before} tool calls in repair turn, ${calls.length} total. Commands and file operations executed by the external HTTP client, not the bridge/Kiro. Evidence: ${folder}/tool-calls.json. This is API-level acceptance, not Claude Code CLI acceptance.\n`);
