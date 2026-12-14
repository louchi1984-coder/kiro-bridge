// One small real inference with counters at ACP and HTTP boundaries; no thought text is saved.
import { mkdtemp, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createApi } from '../src/api/server.js';
import { AcpClient } from '../src/kiro/acp-client.js';
import { modelCatalog } from '../src/kiro/models.js';
if (process.env.KB_LIVE !== '1') throw new Error('Set KB_LIVE=1 for one real Kiro inference.');
const dir = await mkdtemp(resolve('work/accept/thinking-acp-'));
const key = randomUUID(), counts = { prompts: 0, thoughtEvents: 0, thoughtChars: 0, textChars: 0, credits: 0 };
const catalog = modelCatalog({ models: [{ model_id: 'claude-sonnet-5.5', model_name: 'Sonnet 5.5' }] });
const api = createApi({ catalog, config: { dataDir: dir, apiKey: key, maxProcesses: 1, promptTimeout: 60000 },
  clientFactory: options => {
    const client = new AcpClient(options), original = client.call.bind(client);
    client.call = (method, ...args) => { if (method === 'session/prompt') counts.prompts++; return original(method, ...args); };
    client.on('notification', event => {
      const u = event.params?.update;
      if (u?.sessionUpdate === 'agent_thought_chunk') { counts.thoughtEvents++; counts.thoughtChars += u.content?.text?.length ?? 0; }
      if (u?.sessionUpdate === 'agent_message_chunk') counts.textChars += u.content?.text?.length ?? 0;
      const usage = event.params?.meteringUsage;
      if (Array.isArray(usage)) for (const item of usage) if (item.unit === 'credit') counts.credits += Number(item.value) || 0;
    });
    return client;
  } });
await new Promise(r => api.server.listen(0, '127.0.0.1', r));
let result;
try {
  const high = process.env.KB_THINKING_PROBE_HIGH === '1';
  const body = { model: 'claude-sonnet-5-5', stream: true, max_tokens: 1024, thinking: { type: 'adaptive', display: 'updates' }, output_config: { effort: high ? 'high' : 'medium' },
    messages: [{ role: 'user', content: high ? 'Do not use tools. How many integers from 1 to 10000 inclusive are divisible by exactly one of 3, 5 and 7? Check the inclusion-exclusion carefully. Reply with the answer and at most one short explanatory sentence.' : 'Do not use tools. Calculate 17*23 + 19*29. Reply with only the answer.' }] };
  const response = await fetch(`http://127.0.0.1:${api.server.address().port}/claude-desktop/v1/messages`, {
    method: 'POST', headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(75000) });
  const raw = await response.text();
  const events = response.ok ? raw.trim().split('\n\n').flatMap(block => block.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)))) : [];
  result = { status: response.status, effort: body.output_config.effort, ...counts,
    httpThinkingChars: events.reduce((n, e) => n + (e.delta?.thinking?.length ?? 0), 0),
    httpTextChars: events.reduce((n, e) => n + (e.delta?.text?.length ?? 0), 0),
    complete: events.some(e => e.type === 'message_stop'), errorTypes: events.filter(e => e.type === 'error').map(e => e.error?.type) };
} catch (e) { result = { ...counts, error: e.name }; }
finally { await api.close(); }
await writeFile(join(dir, 'result.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify({ dir, result }));
