// Isolated client/CC Switch probe: synthetic reasoning only, no Kiro requests.
import http from 'node:http';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { MessageWriter } from '../src/cc-switch/message-writer.js';

const dir = await mkdtemp(resolve('work/accept/thinking-client-'));
const key = randomUUID(), requests = [];
const server = http.createServer(async (req, res) => {
  if (req.headers['x-api-key'] !== key && req.headers.authorization !== `Bearer ${key}`) { res.writeHead(401).end(); return; }
  let raw = ''; for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  requests.push({ model: body.model, thinking: body.thinking, output_config: body.output_config });
  const writer = new MessageWriter(res, body);
  try {
    await writer.ready(); writer.thinking('SYNTHETIC_THINKING_MARKER'); writer.chunk('PROBE_OK'); await writer.finish();
    requests.at(-1).forwardedThinkingChars = writer.reasoning.length;
  } catch { res.destroy(); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const results = [];
try {
  for (const model of ['claude-sonnet-5-5', 'claude-sonnet-5.5']) {
    const configDir = join(dir, model); await mkdir(configDir);
    const env = { ...process.env, CLAUDE_CONFIG_DIR: configDir, CLAUDE_CODE_ENTRYPOINT: 'claude-desktop-3p',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
      ANTHROPIC_API_KEY: key, ANTHROPIC_AUTH_TOKEN: key, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' };
    delete env.CLAUDE_CODE_EFFORT_LEVEL;
    const { stdout } = await promisify(execFile)(process.env.KB_PROBE_CLAUDE ?? resolve('work/claude-cli/node_modules/.bin/claude'),
      ['--bare', '--restricted', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--tools', '', '--model', model,
        '--effort', 'medium', '--max-turns', '1', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '-p', 'Reply PROBE_OK'],
      { cwd: dir, env, timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
    const events = stdout.trim().split('\n').map(JSON.parse);
    results.push({ model, request: requests.at(-1),
      thinkingDeltaChars: events.reduce((n, e) => n + (e.event?.delta?.thinking?.length ?? 0), 0),
      assistantThinkingChars: events.filter(e => e.type === 'assistant').flatMap(e => e.message.content).reduce((n, b) => n + (b.thinking?.length ?? 0), 0),
      finalError: events.find(e => e.type === 'result')?.is_error });
  }
  await writeFile(join(dir, 'result.json'), JSON.stringify({ realKiroRequests: 0, results }, null, 2));
  console.log(JSON.stringify({ dir, results }));
} finally { await new Promise(r => server.close(r)); }
