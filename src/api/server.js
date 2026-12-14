import http from 'node:http';
import { writeFile, rename, readFile, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ConversationManager } from '../conv/manager.js';
import { handleMcp } from '../mcp/server.js';
import { authenticated, parseRequest, MessageWriter, errorInfo, errorBody, errorLogFields, estimateTokens } from './anthropic.js';
import { log } from '../log.js';
export function createApi({ config, catalog, reloadCatalog, clientFactory, pingMs = 10000 }) {
  let credits = 0; let save = Promise.resolve();
  let catalogRefresh;
  const desktopRoute = model => catalog.desktopData.some(item => item.id === model || item.kiroId === model && catalog.data.some(alias => alias.id === model));
  const refreshCatalog = () => catalogRefresh ??= Promise.resolve().then(reloadCatalog).then(fresh => {
    Object.assign(catalog, fresh);
    log('model_catalog_refreshed', { models: catalog.desktopData.length });
  }).finally(() => { catalogRefresh = undefined; });
  const loaded = readFile(join(config.dataDir, 'usage.json'), 'utf8').then(raw => { credits = JSON.parse(raw).credits ?? 0; }).catch(error => { if (error.code !== 'ENOENT') log('usage_load_failed'); });
  const json = (res, status, value, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(value)); };
  const manager = new ConversationManager({ config, catalog, clientFactory, mcpUrl: () => `http://127.0.0.1:${server.address().port}`, onMetadata: metadata => {
    log('kiro_metadata', { metadata });
    const usage = metadata?.meteringUsage;
    const credit = Array.isArray(usage) ? usage.filter(item => item.unit === 'credit').reduce((sum, item) => sum + (Number(item.value) || 0), 0) : typeof usage === 'number' ? usage : usage?.credit ?? usage?.credits ?? 0;
    if (Number.isFinite(credit)) credits += credit;
    save = save.then(async () => { const path = join(config.dataDir, 'usage.json'); await writeFile(`${path}.tmp`, JSON.stringify({ credits }), { mode: 0o600 }); await rename(`${path}.tmp`, path); }).catch(() => log('usage_save_failed'));
  } });
  const server = http.createServer(async (req, res) => {
    let acquired, writer, disconnected = false;
    try {
      const requestedPath = new URL(req.url, 'http://127.0.0.1').pathname;
      const desktop = requestedPath.startsWith('/claude-desktop/');
      const path = desktop ? requestedPath.slice('/claude-desktop'.length) : requestedPath;
      if (path.startsWith('/mcp/')) { await handleMcp(req, res, manager.byId.get(path.slice(5)), manager.token); return; }
      if (!authenticated(req.headers, config.apiKey)) throw Object.assign(new Error('Invalid API key'), { status: 401, type: 'authentication_error' });
      if (req.method === 'HEAD' && path === '/api/hello') { res.writeHead(200).end(); return; }
      if (req.method === 'GET' && path === '/bridge/status') {
        const active = [...manager.entries.values()].filter(item => item.busy || item.state !== 'idle');
        const accountActivity = {};
        for (const item of active) if (item.config.accountId) accountActivity[item.config.accountId] = (accountActivity[item.config.accountId] ?? 0) + 1;
        json(res, 200, { effortControl: true, ...(config.kiroRuntime?.version ? { kiroVersion: config.kiroRuntime.version } : {}), ...(config.accountDirectory ? { accountActivity } : {}), maxProcesses: null, sessions: manager.entries.size, active: active.length }); return;
      }
      if (req.method === 'GET' && path === '/v1/models') {
        const models = desktop ? [...catalog.desktopData].sort((a, b) => Number(b.kiroId === (config.defaultModel ?? catalog.defaultModel)) - Number(a.kiroId === (config.defaultModel ?? catalog.defaultModel))) : catalog.data;
        json(res, 200, { data: models.map(({ kiroId, ...m }) => m), has_more: false, first_id: models[0]?.id ?? null, last_id: models.at(-1)?.id ?? null }); return;
      }
      if (req.method !== 'POST' || !['/v1/messages', '/v1/messages/count_tokens'].includes(path)) throw Object.assign(new Error('Not found'), { status: 404, type: 'not_found_error' });
      req.setEncoding('utf8');
      let raw = ''; for await (const chunk of req) { raw += chunk; if (Buffer.byteLength(raw) > 16 * 1024 * 1024) throw Object.assign(new Error('Request too large'), { status: 413 }); }
      let body; try { body = parseRequest(JSON.parse(raw)); } catch (error) { if (!error.status) error.status = 400; throw error; }
      // Existing Desktop sessions can still send the original dotted Kiro ID.
      if (desktop && !desktopRoute(body.model)) {
        if (reloadCatalog) await refreshCatalog();
        if (res.destroyed) return;
        if (!desktopRoute(body.model)) throw Object.assign(new Error('Unknown Claude Desktop model route'), { status: 400 });
      }
      if (path.endsWith('/count_tokens')) { json(res, 200, { input_tokens: estimateTokens({ system: body.system, messages: body.messages, tools: body.tools }) }); return; }
      const cancelled = new AbortController();
      res.once('close', () => { if (!res.writableEnded) { disconnected = true; cancelled.abort(); if (acquired) void acquired.conversation.close(); } });
      await loaded;
      acquired = await manager.acquire(body, req.headers, cancelled.signal);
      if (disconnected) { await acquired.conversation.close(); return; }
      writer = new MessageWriter(res, body, pingMs); writer.deferFinish = true;
      writer.onFailure = () => { if (acquired) void acquired.conversation.close(); };
      await writer.ready();
      if (disconnected) { await acquired.conversation.close(); return; }
      await acquired.conversation.run(body, writer);
      await manager.release(acquired.key, acquired.conversation); acquired = undefined; writer.deferFinish = false; await writer.finish(writer.message.stop_reason);
    } catch (error) {
      // Keep upstream details private; never send stderr or error data to Claude or the shared log.
      if (error.code === -32603) {
        try {
          const dir = join(config.dataDir, 'diagnostics'); await mkdir(dir, { recursive: true, mode: 0o700 });
          const file = join(dir, `${randomUUID()}.json`);
          await writeFile(file, JSON.stringify({ time: new Date().toISOString(), code: error.code, data: JSON.stringify(error.data ?? null).slice(0, 32768), stderr: error.kiroStderr ?? '' }), { mode: 0o600, flag: 'wx' });
          log('kiro_error_diagnostic', { file });
        } catch { log('kiro_error_diagnostic_failed'); }
      }
      if (res.destroyed) return;
      const fields = errorLogFields(error);
      // Identify rejected callers without logging the key itself.
      if (fields.source === 'client_key') Object.assign(fields, { method: req.method, path: String(req.url).split('?')[0].slice(0, 80), ua: String(req.headers['user-agent'] ?? '').slice(0, 80), keyHeader: req.headers.authorization ? 'bearer' : req.headers['x-api-key'] ? 'x-api-key' : 'none' });
      log('request_error', fields);
      writer?.fail(error);
      if (!writer?.streaming) { const info = errorInfo(error); json(res, info.status, errorBody(error), info.retry === false ? { 'x-should-retry': 'false' } : info.status === 529 ? { 'x-should-retry': 'true' } : {}); }
    } finally { if (acquired) await manager.release(acquired.key, acquired.conversation); }
  });
  return { server, manager, async close() { const closed = new Promise(resolve => server.close(resolve)); await manager.close(); server.closeAllConnections(); await closed; await catalogRefresh?.catch(() => {}); await save; } };
}
