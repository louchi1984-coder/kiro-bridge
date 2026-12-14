import { readFile, writeFile, appendFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
if (process.env.KB_LIVE !== '1') throw new Error('Set KB_LIVE=1 to run real requests');
const { apiKey } = JSON.parse(await readFile('work/data/config.json', 'utf8'));
const base = 'http://127.0.0.1:47810';
const curl = args => promisify(execFile)('curl', ['--silent', '--show-error', '--fail-with-body', ...args], { timeout: 120000 });
const checks = [];
for (const [name, args] of [
  ['hello', ['--head', '-H', `Authorization: Bearer ${apiKey}`, `${base}/api/hello`]],
  ['models', ['-H', `x-api-key: ${apiKey}`, `${base}/v1/models?limit=1000`]],
  ['count_tokens', ['-H', `x-api-key: ${apiKey}`, '-H', 'Content-Type: application/json', '--data', JSON.stringify({ messages: [{ role: 'user', content: '你好' }] }), `${base}/v1/messages/count_tokens`]],
  ['nonstream', ['-H', `x-api-key: ${apiKey}`, '-H', 'Content-Type: application/json', '--data', JSON.stringify({ model: process.env.KB_SMOKE_MODEL ?? 'claude-kiro-opus-5.5', system: 'Respond concisely in Chinese.', messages: [{ role: 'user', content: '你好，请只回复：桥接非流式正常' }], stream: false }), `${base}/v1/messages?beta=true`]],
  ['stream', ['--no-buffer', '-H', `Authorization: Bearer ${apiKey}`, '-H', 'Content-Type: application/json', '--data', JSON.stringify({ model: process.env.KB_SMOKE_MODEL ?? 'claude-kiro-opus-5.5', messages: [{ role: 'user', content: '你好，请只回复：桥接流式正常' }], stream: true }), `${base}/v1/messages?beta=true`]],
]) {
  const { stdout } = await curl(args); checks.push({ name, output: stdout }); console.log(name, stdout);
}
const outputPath = `work/curl-smoke-${Date.now()}.json`;
await writeFile(outputPath, JSON.stringify(checks, null, 2));
await appendFile('docs/validation.md', `\n## Real curl smoke ${new Date().toISOString()}\n\nAll five curl requests exited 0. Raw non-secret responses: ${outputPath}. Model: ${process.env.KB_SMOKE_MODEL ?? 'claude-kiro-opus-5.5'}. Tested authenticated HEAD /api/hello, model discovery, count_tokens, live nonstream and live stream /v1/messages?beta=true.\n`);
