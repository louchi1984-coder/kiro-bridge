// Official Claude CLI -> Desktop endpoint -> fake ACP. No Kiro/model request.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createApi } from '../src/api/server.js';
import { AcpClient } from '../src/kiro/acp-client.js';
import { modelCatalog } from '../src/kiro/models.js';

const dir = await mkdtemp(resolve('work/identity-diagnosis/effort-cli-'));
const trace = join(dir, 'trace.jsonl'), apiKey = randomUUID();
await mkdir(join(dir, 'config'), { mode: 0o700 });
const api = createApi({ catalog: modelCatalog({ models: [{ model_id: 'claude-sonnet-5.5', model_name: 'Sonnet 5.5' }] }),
  config: { dataDir: join(dir, 'data'), apiKey, maxProcesses: 1, promptTimeout: 20000, kiroEnv: { ...process.env, KB_FAKE_TRACE: trace } },
  clientFactory: options => new AcpClient({ ...options, command: process.execPath, args: [resolve('test/fixtures/fake-tools-acp.mjs'), options.args[2]] }) });
await new Promise(resolve => api.server.listen(0, '127.0.0.1', resolve));
try {
  for (const level of ['low', 'high']) {
    const env = { ...process.env, CLAUDE_CONFIG_DIR: join(dir, 'config'),
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.server.address().port}/claude-desktop`, ANTHROPIC_API_KEY: apiKey, ANTHROPIC_AUTH_TOKEN: apiKey,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' };
    delete env.CLAUDE_CODE_EFFORT_LEVEL;
    const { stdout } = await promisify(execFile)(resolve('work/claude-cli/node_modules/.bin/claude'),
      ['--bare', '--restricted', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--model', 'claude-sonnet-5-5', '--effort', level,
        '--tools', '', '--max-turns', '1', '--output-format', 'json', '-p', 'Say hello.'], { cwd: dir, env, timeout: 45000, maxBuffer: 4 * 1024 * 1024 });
    assert.equal(JSON.parse(stdout).is_error, false);
    const events = (await readFile(trace, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(events.filter(event => event.level).at(-1)?.level, level);
  }
  await writeFile(join(dir, 'result.json'), JSON.stringify({ ok: true, levels: ['low', 'high'], realKiroRequests: 0 }));
  console.log(JSON.stringify({ ok: true, evidence: dir }));
} finally { await api.close(); }
