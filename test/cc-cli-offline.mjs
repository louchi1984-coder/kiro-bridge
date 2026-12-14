// Runs the already installed official CLI against fake ACP and the real CC converter.
// No Kiro executable, account login, 47810, or remote model endpoint is used.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { createApi } from '../src/api/server.js';
import { AcpClient } from '../src/kiro/acp-client.js';
import { modelCatalog } from '../src/kiro/models.js';
const root = resolve('work/cc-compat-research');
const dir = await mkdtemp(join(root, 'cli-offline-'));
const file = join(dir, 'README.md'), marker = `CC_COMPAT_READ_${randomUUID()}`;
await writeFile(file, marker + '\n'); await mkdir(join(dir, 'config'), { mode: 0o700 });
const apiKey = randomUUID(); let launches = 0;
const api = createApi({ catalog: modelCatalog({ models: [{ model_id: 'claude-sonnet-5.5', model_name: 'Sonnet 5.5' }] }),
  config: { dataDir: join(dir, 'data'), apiKey, defaultModel: 'claude-sonnet-5.5', maxProcesses: 1, promptTimeout: 20000, toolTimeout: 20000, kiroEnv: { ...process.env, KB_FAKE_READ_FILE: file } },
  clientFactory: options => { launches++; return new AcpClient({ ...options, command: process.execPath, args: [resolve('test/fixtures/fake-cc-read-acp.mjs'), options.args[2]] }); } });
await new Promise(resolve => api.server.listen(0, '127.0.0.1', resolve));
try {
  const env = { ...process.env, HOME: dir, CLAUDE_CONFIG_DIR: join(dir, 'config'), ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.server.address().port}/claude-desktop`, ANTHROPIC_API_KEY: apiKey, ANTHROPIC_AUTH_TOKEN: apiKey, ANTHROPIC_MODEL: 'claude-sonnet-5.5', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-sonnet-5.5', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' };
  const { stdout } = await promisify(execFile)(resolve('work/claude-cli/node_modules/.bin/claude'), ['--bare', '--restricted', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--model', 'claude-sonnet-5.5', '--tools', 'Read', '--allowedTools', 'Read', '--max-turns', '3', '--output-format', 'json', '-p', 'Read README.md and return its first line.'], { cwd: dir, env, timeout: 45000, maxBuffer: 4 * 1024 * 1024 });
  const result = JSON.parse(stdout); assert.equal(result.is_error, false); assert.ok(result.result.includes(marker)); assert.equal(launches, 1);
  await writeFile(join(dir, 'result.json'), JSON.stringify({ ok: true, launches, marker, cliResult: result.result }, null, 2));
  console.log(JSON.stringify({ ok: true, launches, evidence: dir }));
} finally { await api.close(); }
