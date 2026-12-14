import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { randomUUID } from 'node:crypto';
import { proxySettings } from './proxy.js';

function upstreamAgent(env, upstreamHost) {
  const agent = new https.Agent({ keepAlive: true });
  const pending = new Set();
  const bypass = String(env.NO_PROXY || env.no_proxy || '').split(',').some(value => {
    const [name, port] = value.trim().toLowerCase().split(':');
    if (port && port !== '443') return false;
    const host = name.replace(/^\*?\./, '');
    return host === '*' || host && (upstreamHost === host || upstreamHost.endsWith(`.${host}`));
  });
  const value = !bypass && (env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy);
  if (value) {
    const proxy = new URL(value);
    if (!['http:', 'https:'].includes(proxy.protocol)) throw new Error('Kiro HTTPS transport requires an HTTP or HTTPS proxy.');
    agent.createConnection = (options, callback) => {
      let called = false;
      const done = (error, socket) => { if (!called) { called = true; callback(error, socket); } };
      const authority = `${options.host}:${options.port ?? 443}`;
      const headers = { host: authority };
      if (proxy.username || proxy.password) headers['proxy-authorization'] = `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`;
      const tunnel = (proxy.protocol === 'https:' ? https : http).request({ protocol: proxy.protocol, hostname: proxy.hostname, port: proxy.port || (proxy.protocol === 'https:' ? 443 : 80), method: 'CONNECT', path: authority, headers, agent: false });
      pending.add(tunnel); tunnel.once('close', () => pending.delete(tunnel));
      tunnel.once('error', done);
      tunnel.once('connect', (response, socket, head) => {
        if (response.statusCode !== 200) { socket.destroy(); done(new Error('Kiro proxy tunnel failed.')); return; }
        if (head.length) socket.unshift(head);
        const secure = tls.connect({ ...options, socket, servername: options.servername || options.host });
        pending.add(secure); secure.once('close', () => pending.delete(secure));
        secure.once('error', done);
        secure.once('secureConnect', () => { pending.delete(secure); done(null, secure); });
      });
      tunnel.end();
    };
  }
  return { agent, close() { for (const item of pending) item.destroy(); agent.destroy(); } };
}

function endToEnd(headers) {
  const copy = { ...headers };
  for (const name of String(headers.connection ?? '').split(',')) delete copy[name.trim().toLowerCase()];
  for (const name of ['host', 'connection', 'proxy-connection', 'keep-alive', 'transfer-encoding', 'te', 'trailer', 'upgrade']) delete copy[name];
  return copy;
}

// Kiro still builds and authenticates every request. Only the service HTTPS hop
// uses Node/OpenSSL; request bodies and AWS event-stream frames pass unchanged.
export async function startKiroTransport({ env = process.env, request = https.request, resolveProxy = () => proxySettings(env), service = 'runtime' } = {}) {
  const hosts = { runtime: 'runtime.us-east-1.kiro.dev', management: 'management.us-east-1.kiro.dev' };
  if (!Object.hasOwn(hosts, service)) throw new Error('Unknown Kiro transport service.');
  const upstream = new URL(`https://${hosts[service]}/`);
  const prefix = `/kiro-${randomUUID()}`;
  const transports = new Set(), active = new Set();
  let current, stopping = false;
  const retire = transport => { if (transport.retired && transport.users === 0) { transport.close(); transports.delete(transport); } };
  const server = http.createServer(async (req, res) => {
    if (!(req.url === prefix || req.url.startsWith(`${prefix}/`)) || !['GET', 'POST'].includes(req.method)) { res.writeHead(404).end(); return; }
    let transport, outgoing;
    req.once('aborted', () => outgoing?.destroy());
    req.once('error', () => outgoing?.destroy());
    res.once('close', () => { if (!res.writableEnded) outgoing?.destroy(); });
    try {
      const settings = await resolveProxy();
      if (stopping || req.aborted || res.destroyed) return;
      const key = JSON.stringify(settings);
      if (!current || current.key !== key) {
        if (current) { current.retired = true; retire(current); }
        current = { ...upstreamAgent(settings, upstream.hostname), key, users: 0 };
        transports.add(current);
      }
      transport = current; transport.users++;
      const path = req.url.slice(prefix.length) || '/';
      outgoing = request(`${upstream.origin}${path}`, { method: req.method, headers: { ...endToEnd(req.headers), host: upstream.host }, agent: transport.agent }, response => {
        res.writeHead(response.statusCode, endToEnd(response.headers));
        response.once('error', () => res.destroy());
        response.pipe(res);
      });
      active.add(outgoing);
      outgoing.once('close', () => { active.delete(outgoing); transport.users--; retire(transport); });
      outgoing.once('error', () => { if (res.headersSent) res.destroy(); else res.writeHead(502).end(); });
      req.pipe(outgoing);
    } catch {
      if (transport && !outgoing) { transport.users--; retire(transport); }
      if (!res.destroyed) { if (res.headersSent) res.destroy(); else res.writeHead(502).end(); }
    }
  });
  server.requestTimeout = 0;
  try { await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); }); }
  catch (error) { for (const transport of transports) transport.close(); throw error; }
  return {
    endpoint: { endpoint: `http://127.0.0.1:${server.address().port}${prefix}`, region: 'us-east-1' },
    async close() {
      stopping = true;
      const closed = new Promise(resolve => server.close(resolve));
      for (const item of active) item.destroy();
      server.closeAllConnections(); for (const transport of transports) transport.close();
      await closed;
    }
  };
}
