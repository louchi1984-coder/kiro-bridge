// The one remaining request after the second account rejected the initial acceptance for quota.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { loadConfig } from '../src/config.js';
import { createApi } from '../src/api/server.js';
import { loadModels } from '../src/kiro/models.js';
import { SessionStore } from '../src/conv/session-store.js';
import { messageHash } from '../src/conv/replay.js';

assert.equal(process.env.KB_LIVE, '1');
assert.ok(process.env.KB_DATA_DIR);
const dataDir = resolve(process.env.KB_DATA_DIR), production = resolve('work/data');
assert.notEqual(dataDir, production);
const previous = JSON.parse(await readFile(join(dataDir, 'acceptance-result.json')));
assert.equal(previous.prompts, 2); assert.equal(previous.passed, false);
const evidence = join(dataDir, 'resume-result.json');
await writeFile(evidence, JSON.stringify({ started: true, additionalRequests: 0 }), { flag: 'wx', mode: 0o600 });
const fingerprint = async path => createHash('sha256').update(await readFile(path)).digest('hex');
const external = join(homedir(), 'Library/Application Support/kiro-cli/data.sqlite3');
const before = [await fingerprint(external), await fingerprint(join(production, 'config.json'))];
const firstId = 'b2449076cb0a986bac162de1', store = new SessionStore(dataDir, firstId), record = await store.read('account-a');
assert.ok(record);
const text = ['ACCOUNT_A_OK', 'ACCOUNT_A_OK.', 'ACCOUNT_A_OK\n', 'ACCOUNT_A_OK.\n'].find(text => messageHash({ role: 'assistant', content: [{ type: 'text', text }] }) === record.historyHashes[1]);
assert.ok(text, 'Use only the exact previous response, verified against its checkpoint hash');
const result = { additionalRequests: 0, previousSession: record.sessionId };
let api;
try {
  const env = { ...process.env, KB_PORT: '47811', KB_DATA_DIR: dataDir, HTTP_PROXY: 'http://127.0.0.1:7892', HTTPS_PROXY: 'http://127.0.0.1:7892', ALL_PROXY: 'http://127.0.0.1:7892', NO_PROXY: '127.0.0.1,localhost,::1' };
  const config = await loadConfig(env), catalog = await loadModels(config.command, config.kiroEnv);
  assert.notEqual(config.accountId, firstId, 'Keep second account selected while continuing the first conversation');
  api = createApi({ config, catalog });
  await new Promise((done, fail) => { api.server.once('error', fail); api.server.listen(47811, '127.0.0.1', done); });
  result.additionalRequests = 1;
  const response = await fetch('http://127.0.0.1:47811/v1/messages', { method: 'POST', headers: { 'x-api-key': config.apiKey, 'x-claude-code-session-id': 'account-a' }, signal: AbortSignal.timeout(120000), body: JSON.stringify({ model: 'claude-kiro-sonnet-5.5', messages: [{ role: 'user', content: 'Reply only ACCOUNT_A_OK.' }, { role: 'assistant', content: [{ type: 'text', text }] }, { role: 'user', content: 'Reply only ORIGINAL_ACCOUNT_OK.' }], tools: [{ name: 'UnusedTestTool', description: 'Not needed for this test. Do not call.', input_schema: { type: 'object', properties: {} } }] }) });
  result.status = response.status; const body = await response.json();
  assert.equal(response.status, 200); assert.equal(body.stop_reason, 'end_turn');
  assert.ok(body.content.some(c => c.type === 'text' && c.text.includes('ORIGINAL_ACCOUNT_OK')));
  const conversation = [...api.manager.entries.values()][0];
  result.account = conversation.config.accountId; result.restoredSession = conversation.sessionId;
  assert.equal(result.account, firstId); assert.equal(result.restoredSession, record.sessionId);
  result.passed = true;
} catch { result.passed = false; process.exitCode = 1; }
finally {
  if (api) await api.close();
  result.externalLoginUnchanged = before[0] === await fingerprint(external);
  result.productionConfigUnchanged = before[1] === await fingerprint(join(production, 'config.json'));
  if (!result.externalLoginUnchanged || !result.productionConfigUnchanged) { result.passed = false; process.exitCode = 1; }
  await writeFile(evidence, JSON.stringify(result, null, 2), { mode: 0o600 });
  console.log(JSON.stringify(result));
}
