import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApi } from '../src/api/server.js';
import { AcpClient } from '../src/kiro/acp-client.js';
import { modelCatalog } from '../src/kiro/models.js';
const catalog = modelCatalog({ models: [{ model_id: 'actual', model_name: 'Actual', context_window_tokens: 1000, rate_multiplier: 1 }], default_model: 'actual' });
test('multibyte characters split across request chunks reach Kiro intact', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'kb-body-')); const trace = join(dataDir, 'trace.jsonl');
  const api = createApi({ config: { dataDir, apiKey: 'k', maxProcesses: 4, promptTimeout: 1000, kiroEnv: { ...process.env, KB_FAKE_TRACE: trace } }, catalog, clientFactory: options => new AcpClient({ ...options, command: process.execPath, args: [resolve('test/fixtures/fake-tools-acp.mjs'), options.args[2]] }), pingMs: 20 });
  await new Promise(r => api.server.listen(0, '127.0.0.1', r)); t.after(async () => { await api.close(); await rm(dataDir, { recursive: true, force: true }); });
  const text = '桌面验收：保留与空闲。'; const bytes = Buffer.from(JSON.stringify({ model: 'claude-kiro-actual', messages: [{ role: 'user', content: text }] }));
  const split = bytes.indexOf(Buffer.from('保')) + 1;
  const status = await new Promise((resolveStatus, reject) => {
    const req = http.request({ host: '127.0.0.1', port: api.server.address().port, path: '/v1/messages', method: 'POST', headers: { 'x-api-key': 'k', 'content-length': bytes.length } }, res => { res.resume(); res.on('end', () => resolveStatus(res.statusCode)); });
    req.on('error', reject); req.write(bytes.subarray(0, split)); setTimeout(() => req.end(bytes.subarray(split)), 50);
  });
  assert.equal(status, 200);
  const prompt = JSON.stringify((await readFile(trace, 'utf8')).trim().split('\n').map(JSON.parse)[0].prompt);
  assert.ok(prompt.includes(text)); assert.ok(!prompt.includes('�'));
});
