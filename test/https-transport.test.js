import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startKiroTransport } from '../src/kiro/https-transport.js';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
async function close(server) { server.closeAllConnections?.(); await new Promise(resolve => server.close(resolve)); }
async function fixture(t, handler, { service, resolveProxy = async () => ({}) } = {}) {
  const upstream = http.createServer(handler); await listen(upstream);
  const calls = [];
  const transport = await startKiroTransport({ service, env: {}, resolveProxy, request: (url, { agent, ...options }, callback) => {
    calls.push({ url, options });
    return http.request(`http://127.0.0.1:${upstream.address().port}${new URL(url).pathname}${new URL(url).search}`, options, callback);
  } });
  t.after(async () => { await transport.close(); await close(upstream); });
  return { transport, calls, url: transport.endpoint.endpoint };
}

test('KRS transport preserves credentials, body and streaming bytes without buffering or retrying', async t => {
  const payload = Buffer.from([0, 255, 8, 13, 10, 17]);
  let received, finished = false;
  const h = await fixture(t, async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    received = { body: Buffer.concat(chunks), auth: req.headers.authorization, ua: req.headers['user-agent'] };
    res.writeHead(200, { 'content-type': 'application/vnd.amazon.eventstream', 'x-upstream': 'preserved' });
    res.write(payload); await pause(80); finished = true; res.end(payload);
  });
  const response = await fetch(h.url + '/operation?x=1', { method: 'POST', headers: { authorization: 'Bearer private-test-token', 'user-agent': 'official-cli-test' }, body: payload });
  const reader = response.body.getReader(), first = await reader.read();
  assert.equal(finished, false); assert.deepEqual(Buffer.from(first.value), payload);
  const remaining = []; for (;;) { const next = await reader.read(); if (next.done) break; remaining.push(Buffer.from(next.value)); }
  assert.deepEqual(Buffer.concat(remaining), payload); assert.deepEqual(received.body, payload);
  assert.equal(received.auth, 'Bearer private-test-token'); assert.equal(received.ua, 'official-cli-test');
  assert.equal(response.headers.get('x-upstream'), 'preserved');
  assert.equal(h.calls.length, 1); assert.equal(h.calls[0].url, 'https://runtime.us-east-1.kiro.dev/operation?x=1');
});

test('management transport forwards the native model-list POST, authorization and exact JSON bytes', async t => {
  const payload = Buffer.from('{"origin":"CLI","profileArn":"arn:fixture","nextToken":"opaque+/="}');
  const result = Buffer.from('{"models":[{"modelId":"claude-opus-5.5"}]}'); let received;
  const h = await fixture(t, async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    received = { method: req.method, path: req.url, headers: req.headers, body: Buffer.concat(chunks) };
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(result);
  }, { service: 'management' });
  const response = await fetch(h.url, { method: 'POST', body: payload, headers: {
    authorization: 'Bearer native-cli-fixture', 'user-agent': 'official-kiro-cli-fixture', 'content-type': 'application/json', 'x-amz-target': 'ListAvailableModels'
  } });
  assert.equal(response.status, 200); assert.deepEqual(Buffer.from(await response.arrayBuffer()), result);
  assert.equal(h.calls.length, 1); assert.equal(h.calls[0].url, 'https://management.us-east-1.kiro.dev/');
  assert.equal(received.method, 'POST'); assert.equal(received.path, '/'); assert.deepEqual(received.body, payload);
  assert.equal(received.headers.host, 'management.us-east-1.kiro.dev');
  assert.equal(received.headers.authorization, 'Bearer native-cli-fixture');
  assert.equal(received.headers['user-agent'], 'official-kiro-cli-fixture'); assert.equal(received.headers['x-amz-target'], 'ListAvailableModels');
});

test('management and runtime keep separate private endpoints and only target their official services', async t => {
  const runtime = await fixture(t, (_req, res) => res.end('runtime'));
  const management = await fixture(t, (_req, res) => res.end('management'), { service: 'management' });
  assert.equal((await fetch(new URL(new URL(runtime.url).pathname, management.url))).status, 404);
  assert.equal((await fetch(new URL(new URL(management.url).pathname, runtime.url))).status, 404);
  assert.equal(runtime.calls.length, 0); assert.equal(management.calls.length, 0);
  assert.equal(await (await fetch(runtime.url)).text(), 'runtime');
  assert.equal(await (await fetch(management.url)).text(), 'management');
  assert.equal(runtime.calls[0].url, 'https://runtime.us-east-1.kiro.dev/');
  assert.equal(management.calls[0].url, 'https://management.us-east-1.kiro.dev/');
  for (const service of ['https://unrelated.example/', 'constructor']) await assert.rejects(startKiroTransport({ service }), /Unknown Kiro transport service/);
});

test('NO_PROXY follows the requested official hostname without bypassing the other service', async t => {
  let bypass = 'management.us-east-1.kiro.dev';
  const resolveProxy = async () => ({ HTTPS_PROXY: 'socks5://127.0.0.1:1', NO_PROXY: bypass });
  const runtime = await fixture(t, (_req, res) => res.end('runtime'), { resolveProxy });
  const management = await fixture(t, (_req, res) => res.end('management'), { service: 'management', resolveProxy });
  // The unsupported proxy scheme must be consulted unless this exact target is bypassed.
  assert.equal((await fetch(management.url)).status, 200); assert.equal((await fetch(runtime.url)).status, 502);
  bypass = 'runtime.us-east-1.kiro.dev';
  assert.equal((await fetch(runtime.url)).status, 200); assert.equal((await fetch(management.url)).status, 502);
  bypass = 'management.us-east-1.kiro.dev:443'; assert.equal((await fetch(management.url)).status, 200);
  bypass = '.kiro.dev';
  assert.equal((await fetch(runtime.url)).status, 200); assert.equal((await fetch(management.url)).status, 200);
});

test('transport forwards upstream status and restricts access to its private endpoint', async t => {
  const h = await fixture(t, (_req, res) => res.writeHead(429, { 'retry-after': '7' }).end('upstream-limit'));
  for (const url of [new URL('/', h.url), h.url + '-wrong']) assert.equal((await fetch(url)).status, 404);
  assert.equal((await fetch(h.url, { method: 'DELETE' })).status, 404); assert.equal(h.calls.length, 0);
  const response = await fetch(h.url, { method: 'POST' });
  assert.equal(response.status, 429); assert.equal(response.headers.get('retry-after'), '7');
  assert.equal(await response.text(), 'upstream-limit'); assert.equal(h.calls.length, 1);
});

test('a broken upstream stream remains a failure, and a caller cancellation closes upstream', async t => {
  let cancelled = false;
  const h = await fixture(t, (req, res) => {
    res.writeHead(200); res.write('partial');
    if (req.url === '/broken') setTimeout(() => res.destroy(), 50);
    else res.once('close', () => { cancelled = true; });
  });
  const broken = await fetch(h.url + '/broken'); await assert.rejects(broken.text());
  const response = await fetch(h.url + '/cancel'); const reader = response.body.getReader(); await reader.read(); await reader.cancel();
  for (let i = 0; i < 50 && !cancelled; i++) await pause(10);
  assert.equal(cancelled, true); assert.equal(h.calls.length, 2);
});

test('transport shutdown closes active streams and a pre-header failure leaks no error details', async t => {
  for (const service of ['runtime', 'management']) {
    const h = await fixture(t, (req, res) => {
      if (req.url === '/fail') { req.socket.destroy(); return; }
      res.writeHead(200); res.write('partial');
    }, { service });
    const failed = await fetch(h.url + '/fail'); assert.equal(failed.status, 502); assert.equal(await failed.text(), '');
    const response = await fetch(h.url); const reader = response.body.getReader(); await reader.read();
    await h.transport.close(); await assert.rejects(reader.read());
  }
});

test('system proxy lookup failure returns an error without bypassing the proxy', async t => {
  let upstreamCalls = 0;
  const transport = await startKiroTransport({ resolveProxy: async () => { throw new Error('private-system-error'); }, request: () => { upstreamCalls++; } });
  t.after(() => transport.close());
  const response = await fetch(transport.endpoint.endpoint);
  assert.equal(response.status, 502); assert.equal(await response.text(), '');
  assert.equal(upstreamCalls, 0);
});

test('HTTP CONNECT uses the configured proxy and still validates TLS certificates', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-transport-tls-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'openssl.cnf'), '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=DNS:localhost\nbasicConstraints=critical,CA:TRUE\n');
  await promisify(execFile)('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '1', '-config', join(dir, 'openssl.cnf')]);
  const cert = await readFile(join(dir, 'cert.pem')), key = await readFile(join(dir, 'key.pem'));
  let finishHeld;
  const origin = https.createServer({ key, cert }, (req, res) => {
    if (req.url === '/held') { res.write('first'); finishHeld = () => res.end('last'); }
    else res.end(req.headers.authorization);
  });
  origin.on('tlsClientError', () => {}); await listen(origin);
  const proxy = http.createServer(), tunnels = [], sockets = new Set();
  proxy.on('connect', (req, client, head) => {
    tunnels.push(req.headers);
    const remote = net.connect(origin.address().port, '127.0.0.1');
    for (const socket of [client, remote]) { sockets.add(socket); socket.on('error', () => {}); socket.once('close', () => sockets.delete(socket)); }
    client.once('close', () => remote.destroy()); remote.once('close', () => client.destroy());
    remote.once('connect', () => { client.write('HTTP/1.1 200 Connection Established\r\n\r\n'); if (head.length) remote.write(head); client.pipe(remote); remote.pipe(client); });
  });
  await listen(proxy);
  const secondProxy = http.createServer(); let secondTunnels = 0;
  secondProxy.on('connect', (...args) => { secondTunnels++; proxy.listeners('connect')[0](...args); });
  await listen(secondProxy);
  const transports = [];
  t.after(async () => { for (const transport of transports) await transport.close(); for (const socket of sockets) socket.destroy(); await close(proxy); await close(secondProxy); await close(origin); });
  for (const service of ['runtime', 'management']) for (const trusted of [true, false]) {
    const transport = await startKiroTransport({ service, env: { HTTPS_PROXY: `http://proxy-user:p%40ss@127.0.0.1:${proxy.address().port}` }, request: (_url, options, callback) => https.request(`https://localhost:${origin.address().port}`, { ...options, servername: 'localhost', ...(trusted ? { ca: cert } : {}) }, callback) });
    transports.push(transport);
    const response = await fetch(transport.endpoint.endpoint, { headers: { authorization: 'Bearer upstream-token' } });
    assert.equal(response.status, trusted ? 200 : 502);
    assert.equal(await response.text(), trusted ? 'Bearer upstream-token' : '');
  }
  assert.equal(tunnels.length, 4);
  for (const headers of tunnels) {
    assert.equal(headers.authorization, undefined);
    assert.equal(headers['proxy-authorization'], `Basic ${Buffer.from('proxy-user:p@ss').toString('base64')}`);
  }
  // A VPN port change must affect the next request, without cutting an old stream.
  let port = proxy.address().port;
  const dynamic = await startKiroTransport({ resolveProxy: async () => ({ HTTPS_PROXY: `http://127.0.0.1:${port}` }), request: (url, options, callback) => https.request(`https://localhost:${origin.address().port}${new URL(url).pathname}`, { ...options, servername: 'localhost', ca: cert }, callback) });
  transports.push(dynamic);
  const held = await fetch(dynamic.endpoint.endpoint + '/held');
  const reader = held.body.getReader(); assert.equal(new TextDecoder().decode((await reader.read()).value), 'first');
  port = secondProxy.address().port;
  const next = await fetch(dynamic.endpoint.endpoint, { headers: { authorization: 'Bearer next-request' } });
  assert.equal(await next.text(), 'Bearer next-request'); assert.equal(secondTunnels, 1);
  finishHeld();
  let rest = ''; for (;;) { const chunk = await reader.read(); if (chunk.done) break; rest += new TextDecoder().decode(chunk.value); }
  assert.equal(rest, 'last');
  assert.equal(tunnels.length, 6);
});
