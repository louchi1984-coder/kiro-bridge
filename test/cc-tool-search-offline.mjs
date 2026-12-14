// Real Claude CLI + local MCP + fake ACP. No model requests or account changes.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, appendFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { createApi } from '../src/api/server.js';
import { AcpClient } from '../src/kiro/acp-client.js';
import { modelCatalog } from '../src/kiro/models.js';
const dir = await mkdtemp(resolve('work/cc-tool-search-'));
await mkdir(join(dir, 'config'), { mode: 0o700 });
const trace = join(dir, 'trace.jsonl'), apiKey = randomUUID();
let launches = 0;
const api = createApi({ catalog: modelCatalog({ models: [{ model_id: 'claude-sonnet-5.5', model_name: 'Sonnet 5.5' }] }),
  config: { dataDir: join(dir, 'data'), apiKey, defaultModel: 'claude-sonnet-5.5', maxProcesses: 1, promptTimeout: 20000, toolTimeout: 20000, kiroEnv: { ...process.env, KB_SEARCH_TRACE: trace } },
  clientFactory: options => { launches++; return new AcpClient({ ...options, command: process.execPath, args: [resolve('test/fixtures/fake-tool-search-acp.mjs'), options.args[2]] }); } });
const acquire = api.manager.acquire.bind(api.manager);
api.manager.acquire = async (body, headers) => {
  await appendFile(trace, JSON.stringify({ event: 'request', tools: body.tools?.map(({ name, type, defer_loading }) => ({ name, type, defer_loading })), results: body.messages.at(-1)?.content }) + '\n');
  if (!body.tools?.some(t => t.name === 'ToolSearch')) throw Object.assign(new Error('CLI did not enable ToolSearch'), {status: 400});
  return acquire(body, headers);
};
await new Promise(resolve => api.server.listen(0, '127.0.0.1', resolve));
try {
  const env = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, CLAUDE_CONFIG_DIR: join(dir, 'config'), ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.server.address().port}/claude-desktop`, ANTHROPIC_API_KEY: apiKey, ANTHROPIC_AUTH_TOKEN: apiKey, ANTHROPIC_MODEL: 'claude-sonnet-5.5', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-sonnet-5.5', ENABLE_TOOL_SEARCH: 'force', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', NO_PROXY: '127.0.0.1,localhost' };
  const mcp = JSON.stringify({ mcpServers: { kb_probe: { command: process.execPath, args: [resolve('test/fixtures/tool-search-mcp.mjs')] } } });
  const { stdout } = await promisify(execFile)(resolve('work/claude-cli/node_modules/.bin/claude'), ['--setting-sources', '', '--disable-slash-commands', '--no-session-persistence', '--tools', 'ToolSearch', '--debug-file', join(dir, 'cli-debug.log'), '--strict-mcp-config', '--mcp-config', mcp, '--model', 'claude-sonnet-5.5', '--allowedTools', 'ToolSearch,mcp__kb_probe__echo', '--max-turns', '4', '--output-format', 'json', '-p', 'Find the kb_probe echo tool with ToolSearch, call it, and return the marker.'], { cwd: dir, env, timeout: 45000, maxBuffer: 4 * 1024 * 1024 });
  const result = JSON.parse(stdout);
  await writeFile(join(dir, 'result.json'), JSON.stringify(result, null, 2));
  assert.equal(result.is_error, false); assert.ok(result.result.includes('CC_TOOL_SEARCH_OK')); assert.equal(launches, 1);
  console.log(JSON.stringify({ ok: true, launches, evidence: dir }));
} finally { await api.close(); console.log(JSON.stringify({ evidence: dir })); }
