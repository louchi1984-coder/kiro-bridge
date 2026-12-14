// Local-only MCP fixture for the official Claude CLI acceptance test.
import readline from 'node:readline';
for await (const line of readline.createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  if (msg.id === undefined) continue;
  const result = msg.method === 'initialize'
    ? { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'kb-probe', version: '1' } }
    : msg.method === 'tools/list'
      ? { tools: [{ name: 'echo', description: 'Return the offline acceptance marker.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }] }
      : msg.method === 'tools/call'
        ? { content: [{ type: 'text', text: 'CC_TOOL_SEARCH_OK' }] }
        : {};
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
}
