import { mkdir, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
export async function createAgent(dataDir, id, mcp, { restore = false, webSearch = false } = {}) {
  const cwd = join(dataDir, 'workspace');
  const dir = join(cwd, '.kiro', 'agents'); await mkdir(dir, { recursive: true, mode: 0o700 });
  const name = `kb-${id}`; const path = join(dir, `${name}.json`);
  const config = { name, prompt: 'Follow the user-provided system instructions. Act only through the supplied @cc tools. Never use other tools.', tools: mcp ? ['@cc'] : [], allowedTools: mcp ? ['@cc'] : [], mcpServers: mcp ? { cc: { url: mcp, headers: { Authorization: 'Bearer ${KB_MCP_TOKEN}' }, timeout: 3600000 } } : {} };
  config.resources = [];
  config.includeMcpJson = false;
  if (webSearch) {
    config.tools.push('web_search');
    config.prompt = 'Follow the user-provided system instructions. Use web_search for web searches and supplied @cc tools for client operations. Cite real source URLs in your answer. Do not use other tools.';
  }
  await writeFile(path, JSON.stringify(config, null, 2), { mode: 0o600, flag: restore ? 'w' : 'wx' });
  return { name, cwd, path, remove: () => unlink(path) };
}
