import { compatJson } from '../cc-switch/native.js';
import { createHash } from 'node:crypto';
import { promptBlocks } from '../api/anthropic.js';
import { expandToolReferences } from './cc-tools.js';
import { toolsForMcp } from './cc-tools.js';
import { hostedSearch } from '../kiro/web-search.js';
import { attachImageCompanions, isImageCompanion } from './image-companions.js';
export { toolsForMcp } from './cc-tools.js';
export const toolConfiguration = tools => { const search = hostedSearch({ tools }); return search ? { tools: toolsForMcp(tools), search } : toolsForMcp(tools); };
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
export const hash = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
export const systemText = system => system ? compatJson('system', system) : '';
// Desktop appends token-budget telemetry as inline system messages on every response.
export const systemIdentity = system => systemText(system).replace(/<system-reminder>\n<total_tokens>\d+ tokens left<\/total_tokens>\n<\/system-reminder>\n?/g, '').split('\n').filter(line => !/^<total_tokens>\d+ tokens left<\/total_tokens>$/.test(line)).join('\n').trimEnd();
// Content-free description of how a system prompt changed (line counts, first differing line, append-only) for rebuild logs.
export function systemMismatch(before, after) {
  const a = before.split('\n'), b = after.split('\n');
  let first = 0; while (first < a.length && first < b.length && a[first] === b[first]) first++;
  const sa = new Set(a), sb = new Set(b);
  return { lines: [a.length, b.length], firstDiffLine: first, appendOnly: first === a.length && b.length > a.length, removed: a.filter(x => !sb.has(x)).length, added: b.filter(x => !sa.has(x)).length, reordered: first < Math.min(a.length, b.length) && a.length === b.length && !a.some(x => !sb.has(x)) };
}
export function normalizeMessage(message) {
  const content = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content;
  // Thinking blocks are display-only (the bridge stores none, and clients may or may not echo them), so they never take part in history matching.
  return { role: message.role, content: content.filter(block => block.type !== 'thinking' && block.type !== 'redacted_thinking').map(({ cache_control, ...block }) => block) };
}
// Clients fill schema defaults (e.g. replace_all:false) into echoed tool_use input; for ids the bridge issued, the executed call is identified by id and name.
const matchKey = message => ({ role: message.role, content: message.content.map(block => block.type === 'tool_use' && String(block.id).startsWith('toolu_kb_') ? { type: block.type, id: block.id, name: block.name } : block) });
export const messageHash = message => hash(matchKey(normalizeMessage(message)));
export function prefixMatches(history, messages) {
  return messages.length >= history.length && history.every((message, i) => hash(matchKey(message)) === hash(matchKey(normalizeMessage(messages[i]))));
}
// Content-free description of the first history mismatch (indexes, block types, differing field names, text lengths) for rebuild logs.
export function historyMismatch(history, messages) {
  if (messages.length < history.length) return { stored: history.length, sent: messages.length };
  const same = (p, q) => JSON.stringify(canonical(p)) === JSON.stringify(canonical(q));
  for (let i = 0; i < history.length; i++) {
    const a = matchKey(history[i]), b = matchKey(normalizeMessage(messages[i]));
    if (same(a, b)) continue;
    const detail = [];
    for (let j = 0; j < Math.max(a.content.length, b.content.length) && detail.length < 4; j++) {
      const x = a.content[j], y = b.content[j];
      if (!x || !y) { detail.push({ block: j, missing: x ? 'sent' : 'stored' }); continue; }
      if (same(x, y)) continue;
      const lengths = typeof x.text === 'string' && typeof y.text === 'string' ? [x.text.length, y.text.length] : undefined;
      detail.push({ block: j, type: x.type === y.type ? x.type : `${x.type}/${y.type}`, keys: [...new Set([...Object.keys(x), ...Object.keys(y)])].filter(k => !same(x[k], y[k])), lengths });
    }
    return { index: i, of: history.length, roleSame: a.role === b.role, stored: a.content.length, sent: b.content.length, detail };
  }
}
export function conversationKey(body, headers) {
  const session = headers['x-claude-code-session-id'] || hash([systemIdentity(body.system), normalizeMessage(body.messages.find(message => message.role === 'user') ?? body.messages[0])]);
  // Claude subagents share their parent's session ID but have independent histories and tool calls.
  return headers['x-claude-code-agent-id'] ? `${session}:agent:${hash(headers['x-claude-code-agent-id'])}` : session;
}
export function replayPrompt(body, limit = 12000, replayFrom) {
  const messages = attachImageCompanions(body.messages);
  // Removing a final companion must not promote a historical image result into the latest prompt.
  const historyLength = attachImageCompanions(body.messages.slice(0, replayFrom ?? body.messages.length - 1)).length;
  const history = messages.slice(0, historyLength).map(normalizeMessage).map(message => {
    const blocks = message.content.map(block => {
      if (block.type === 'text') return block.text;
      if (block.type === 'tool_use') return `Tool call ${block.id}: ${block.name} ${JSON.stringify(block.input)}`;
      if (['server_tool_use', 'web_search_tool_result'].includes(block.type)) return JSON.stringify(block);
      if (block.type === 'tool_result') {
        const text = typeof block.content === 'string' ? block.content : JSON.stringify(expandToolReferences(block.content ?? [], body.tools));
        const visible = text.length > limit ? text.slice(0, limit) + '\n[tool result truncated]' : text;
        const notes = Array.isArray(block.content) && block.content.some(item => item.type === 'image')
          ? block.content.filter(item => isImageCompanion(item) && !visible.includes(item.text)).map(item => `\nTool result ${block.tool_use_id} image metadata: ${item.text}`).join('') : '';
        return `Tool result ${block.tool_use_id}${block.is_error ? ' (error)' : ''}: ${visible}${notes}`;
      }
      return `[${block.type} omitted from historical replay]`;
    }).join('\n');
    return `<${message.role}>\n${blocks}\n</${message.role}>`;
  }).join('\n');
  const blocks = promptBlocks({ ...body, messages: messages.slice(historyLength) }, { replayToolImages: replayFrom !== undefined });
  if (history) blocks.splice(1, 0, { type: 'text', text: `<conversation_history>\nHistorical tool calls and results are completed records; do not execute them again.\n${history}\n</conversation_history>` });
  return blocks;
}
export function toolResult(block, tools) {
  const source = typeof block.content === 'string' ? [{ type: 'text', text: block.content }] : block.content ?? [];
  const content = expandToolReferences(source, tools).map(item => item.type === 'image' && item.source?.type === 'base64' ? { type: 'image', data: item.source.data, mimeType: item.source.media_type } : item.type === 'text' ? { type: 'text', text: item.text } : { type: 'text', text: JSON.stringify(item) });
  return { content, isError: block.is_error === true };
}
