import { randomUUID } from 'node:crypto';
import { compatJson } from '../cc-switch/native.js';
const invalid = message => Object.assign(new Error(message), { status: 400 });
export function hostedSearch(body) {
  const searches = (body.tools ?? []).filter(tool => /^web_search(?:_|$)/.test(tool.type ?? ''));
  if (!searches.length) return;
  if (searches.length !== 1) throw invalid('Only one hosted web search declaration is supported');
  const tool = searches[0];
  if (!['web_search_20250305', 'web_search_20260209', 'web_search_20260318'].includes(tool.type)) throw invalid('Unsupported web search tool version');
  if (typeof tool.name !== 'string' || !tool.name) throw invalid('Web search requires a tool name');
  if (tool.max_uses !== undefined && (!Number.isInteger(tool.max_uses) || tool.max_uses < 1)) throw invalid('Web search max_uses must be a positive integer');
  // Kiro exposes a query-only search tool. Do not silently widen restricted searches.
  for (const field of ['allowed_domains', 'blocked_domains']) if (tool[field] !== undefined && (!Array.isArray(tool[field]) || tool[field].length)) throw invalid(`Kiro hosted search does not support ${field}`);
  if (tool.user_location != null) throw invalid('Kiro hosted search does not support user_location');
  if (tool.allowed_callers !== undefined && JSON.stringify(tool.allowed_callers) !== '["direct"]') throw invalid('Kiro hosted search supports direct callers only');
  if (tool.response_inclusion !== undefined && tool.response_inclusion !== 'full') throw invalid('Kiro hosted search requires response_inclusion=full');
  return tool;
}
export class WebSearch {
  constructor(tool) { this.tool = tool; this.calls = new Map(); this.count = 0; }
  authorize(params) {
    const call = this.calls.get(params.toolCall?.toolCallId);
    if (!call || call.done || !call.query) return false;
    if (call.allowed) return true;
    if (this.count >= (this.tool.max_uses ?? Infinity)) { call.error = 'max_uses_exceeded'; return false; }
    call.allowed = true; this.count++; return true;
  }
  finish(writer) {
    for (const [toolCallId, call] of this.calls) if (!call.done) this.update({ toolCallId, status: 'failed' }, writer);
  }
  update(update, writer) {
    if (update.sessionUpdate === 'tool_call' && update._meta?.kiro?.toolName === 'web_search') {
      if (this.calls.has(update.toolCallId)) return;
      const query = update.rawInput?.query;
      const call = { id: `srvtoolu_${randomUUID().replaceAll('-', '')}`, query: typeof query === 'string' ? query : '' };
      this.calls.set(update.toolCallId, call);
      writer.serverBlock({ type: 'server_tool_use', id: call.id, name: this.tool.name, input: { query: call.query } });
    }
    const call = this.calls.get(update.toolCallId);
    if (!call || call.done || !['completed', 'failed'].includes(update.status)) return;
    call.done = true;
    const output = update.rawOutput?.items?.find(item => item.Json && Array.isArray(item.Json.results))?.Json;
    const error = call.error ?? (!call.allowed || update.status === 'failed' || !output || output.error ? 'unavailable' : undefined);
    const sources = (output?.results ?? []).filter(item => typeof item.url === 'string' && /^https?:\/\//.test(item.url)).map(item => ({ url: item.url, title: item.title }));
    const content = error ? { type: 'web_search_tool_result_error', error_code: error } : compatJson('search-results', { action: { sources } });
    writer.serverBlock({ type: 'web_search_tool_result', tool_use_id: call.id, content });
    writer.searchCount = this.count;
  }
}
