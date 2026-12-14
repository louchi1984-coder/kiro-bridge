import { readFile, writeFile, mkdir, appendFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
if (process.env.KB_LIVE !== '1') throw new Error('Set KB_LIVE=1');
const { apiKey } = JSON.parse(await readFile('work/data/config.json', 'utf8'));
const folder = resolve('work/claude-cli-validation', randomUUID()); await mkdir(folder, { recursive: true });
await writeFile(join(folder, 'README.md'), 'CLAUDE_CLI_READ_OK\nBridge acceptance workspace.\n');
await writeFile(join(folder, 'arithmetic.mjs'), 'export const add = (a, b) => a - b;\n');
await writeFile(join(folder, 'arithmetic.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './arithmetic.mjs';\ntest('positive', () => assert.equal(add(3, 4), 7));\ntest('negative', () => assert.equal(add(-2, 3), 1));\n");
const configDir = resolve('work/claude-config'); await mkdir(configDir, { recursive: true, mode: 0o700 });
const env = { ...process.env, CLAUDE_CONFIG_DIR: configDir, ANTHROPIC_BASE_URL: 'http://127.0.0.1:47810', ANTHROPIC_AUTH_TOKEN: apiKey, ANTHROPIC_API_KEY: apiKey, ANTHROPIC_MODEL: 'claude-kiro-opus-5.5', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-kiro-opus-5.5', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' };
const command = resolve('work/claude-cli/node_modules/.bin/claude');
const common = ['--bare', '--restricted', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--model', 'claude-kiro-opus-5.5', '--permission-mode', 'acceptEdits', '--tools', 'Bash,Read,Write,Edit', '--allowedTools', 'Read', 'Write', 'Edit', 'Bash(ls -1)', 'Bash(node --test arithmetic.test.mjs)'];
await writeFile('work/claude-cli-validation-state.json', JSON.stringify({ folder, configDir, command, common }, null, 2));
if (process.argv.includes('--interactive')) {
  const child = spawn(command, [...common, '--ax-screen-reader'], { cwd: folder, env, stdio: 'inherit' }); child.once('exit', code => process.exit(code ?? 1));
} else {
  async function run(name, text, args = []) {
    console.log('CLI TASK', name);
    const child = spawn(command, [...common, ...args, '--output-format', 'stream-json', '--verbose', '-p', text], { cwd: folder, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = ''; child.stdout.on('data', data => { stdout += data; process.stdout.write(data); }); child.stderr.on('data', data => { stderr += data; process.stderr.write(data); });
    const timer = setTimeout(() => child.kill('SIGTERM'), 600000);
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); }); clearTimeout(timer);
    await writeFile(join(folder, `${name}.jsonl`), stdout); await writeFile(join(folder, `${name}.stderr`), stderr);
    assert.equal(code, 0, stderr); const records = stdout.trim().split('\n').filter(Boolean).map(JSON.parse); const result = records.findLast(record => record.type === 'result'); assert.equal(result?.is_error, false, stdout);
    return { records, result };
  }
  const greeting = await run('greeting', '你好，请只回复 CLAUDE_CLI_CHAT_OK。', ['--tools', '']); assert.ok(greeting.result.result.includes('CLAUDE_CLI_CHAT_OK'));
  const listed = await run('list-read', 'Use Bash with exactly ls -1 to list the current directory, then Read README.md. Report the first line verbatim.'); assert.ok(listed.result.result.includes('CLAUDE_CLI_READ_OK'));
  const repaired = await run('repair', 'Repair the add function by executing these 12 separate tool calls in exact order: (1) Bash command ls -1; (2) Read README.md; (3) Read arithmetic.mjs; (4) Read arithmetic.test.mjs; (5) Bash command node --test arithmetic.test.mjs (expect failures); (6) Write arithmetic.mjs with add corrected to a+b; (7) Bash command node --test arithmetic.test.mjs; (8) Read arithmetic.mjs; (9) Read arithmetic.test.mjs; (10) Read README.md; (11) Bash command node --test arithmetic.test.mjs again; (12) Read arithmetic.mjs. Then summarize. Do not combine commands, skip steps, use other shell commands, or act outside this directory.');
  const calls = repaired.records.filter(record => record.type === 'assistant').flatMap(record => record.message.content).filter(block => block.type === 'tool_use'); assert.ok(calls.length >= 12, `only ${calls.length} tool calls`);
  assert.ok((await readFile(join(folder, 'arithmetic.mjs'), 'utf8')).includes('a + b'));
  console.log('CLI ACCEPTANCE PASSED', JSON.stringify({ folder, tools: calls.length }));
  await appendFile('docs/validation.md', `\n### Claude Code CLI 2.1.291 real acceptance ${new Date().toISOString()}\n\nKB_LIVE=1 node test/claude-cli-live.mjs passed. Official project-local CLI, isolated CLAUDE_CONFIG_DIR, no account login. Greeting and directory/README task passed; function repair completed ${calls.length} tool calls. Evidence: ${folder}. Permissions: acceptEdits plus restricted file scope and explicit Bash allowlist; no permission bypass flags.\n`);
}
