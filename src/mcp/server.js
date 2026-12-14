import { authenticated } from '../api/anthropic.js';
export async function handleMcp(req, res, conversation, token) {
  if (!authenticated(req.headers, token)) { res.writeHead(401).end(); return; }
  if (!conversation || conversation.closed) { res.writeHead(404).end(); return; }
  if (req.method !== 'POST') { res.writeHead(405).end(); return; }
  let msg;
  const reply = (result, error) => { if (!res.destroyed && !res.writableEnded) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...(error ? { error } : { result }) })); } };
  try {
    req.setEncoding('utf8');
    let body = ''; for await (const chunk of req) { body += chunk; if (Buffer.byteLength(body) > 16 * 1024 * 1024) throw new Error('Request too large'); }
    msg = JSON.parse(body);
    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') throw new Error('Invalid JSON-RPC request');
    if (msg.id === undefined) { res.writeHead(202).end(); return; }
    if (msg.method === 'initialize') reply({ protocolVersion: msg.params?.protocolVersion ?? '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'kiro-bridge', version: '0.1.0' } });
    else if (msg.method === 'tools/list') reply({ tools: conversation.tools });
    else if (msg.method === 'ping') reply({});
    else if (msg.method === 'tools/call') {
      const call = conversation.holdTool(msg.params, result => reply(result));
      res.once('close', () => { if (!res.writableEnded) conversation.toolDisconnected(call); });
    } else reply(null, { code: -32601, message: 'Method not found' });
  } catch (error) {
    if (msg?.id !== undefined) reply(null, { code: -32602, message: error.message });
    else { res.writeHead(400).end(); }
  }
}
