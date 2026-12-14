import { compatJson } from '../cc-switch/native.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import { expandToolReferences } from '../conv/cc-tools.js';
import { validateEffort } from '../kiro/effort.js';
import { hostedSearch } from '../kiro/web-search.js';
import { attachImageCompanions } from '../conv/image-companions.js';
export function authenticated(headers, key) {
  const expected = createHash('sha256').update(key).digest();
  const matches = value => timingSafeEqual(createHash('sha256').update(value ?? '').digest(), expected);
  return matches(headers.authorization?.startsWith('Bearer ') ? headers.authorization.slice(7) : '') || matches(headers['x-api-key']);
}
export const estimateTokens = value => Math.ceil(JSON.stringify(value ?? '').length / 4);
export function errorInfo(error) {
  if (error.status) return { status: error.status, type: error.type ?? 'invalid_request_error', message: error.message, source: error.source ?? (error.status === 401 ? 'client_key' : 'request'), ...(error.retry === false ? { retry: false } : {}) };
  const detail = [error.message, typeof error.data === 'string' ? error.data : error.data?.message].filter(value => typeof value === 'string').join(' ');
  if (/monthly usage limit has been reached/i.test(detail)) return { status: 400, type: 'invalid_request_error', message: 'Kiro monthly usage limit has been reached. Restore available credits or switch to an account with available usage before retrying.', source: 'kiro_quota', retry: false };
  if (error.crashed) return { status: 529, type: 'overloaded_error', message: 'Kiro process exited; retry the request.', source: 'kiro_exit' };
  if (error.code === 'ENOENT') return { status: 401, type: 'authentication_error', message: 'Kiro unavailable or not authenticated; run kiro-cli login.', source: 'kiro_missing' };
  if (/(?:user id|account).*?(?:temporarily.*?suspended|locked.*?security precaution)/i.test(detail)) return { status: 403, type: 'permission_error', message: 'Kiro account is suspended. Contact Kiro support to restore access.', source: 'kiro_suspended', retry: false };
  if (/AccessDeniedException|not authorized to access|access denied/i.test(detail)) return { status: 403, type: 'permission_error', message: 'Kiro denied access to this request. Check account permissions.', source: 'kiro_permission', retry: false };
  if (/not logged|unauthori|authentication|login/i.test(detail)) return { status: 401, type: 'authentication_error', message: 'Kiro authentication failed. Sign in using Kiro Bridge.', source: 'kiro_auth', retry: false };
  if (/the model .{1,160} is not available|INVALID_MODEL_ID|model not found/i.test(detail)) return { status: 400, type: 'invalid_request_error', message: 'The requested Kiro model is unavailable. Select another available model.', source: 'kiro_model', retry: false };
  if (/overloaded|ModelOverloadedError/i.test(detail)) return { status: 529, type: 'overloaded_error', message: 'Kiro model service is busy. Retry in a moment.', source: 'kiro_overload' };
  if (/rate.limit|quota|throttl|too many requests/i.test(detail)) return { status: 429, type: 'rate_limit_error', message: 'Kiro rate or credit limit reached.', source: 'kiro_rate' };
  if (/dispatch failure|tls handshake|SSL connection|ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT/i.test(detail)) return { status: 502, type: 'api_error', message: 'Kiro connection failed. Check network and proxy connectivity, then retry.', source: 'kiro_network' };
  return { status: 500, type: 'api_error', message: 'Kiro bridge request failed.', source: 'internal' };
}
// Log fields for request_error. The upstream message is included only for errors that originate from Kiro or the bridge, never for client-side rejections.
export function errorLogFields(error) {
  const info = errorInfo(error); const upstream = info.source !== 'client_key' && info.source !== 'request';
  return { type: info.type, status: info.status, source: info.source, code: error.code, ...(upstream ? { detail: String(error.message ?? '').replace(/\s+/g, ' ').slice(0, 160) } : {}) };
}
export function errorBody(error) { const info = errorInfo(error); return { type: 'error', error: { type: info.type, message: info.message } }; }
export function parseRequest(body) {
  validateEffort(body?.output_config?.effort);
  if (body) hostedSearch(body);
  if (Array.isArray(body?.messages) && body.messages.some(m => m.role === 'system')) {
    const blocks = value => typeof value === 'string' ? [{ type: 'text', text: value }] : value;
    const messages = body.messages.filter(m => m.role === 'system');
    if (messages.some(m => typeof m.content !== 'string' && !Array.isArray(m.content))) throw Object.assign(new Error('Invalid system message content'), { status: 400 });
    body = { ...body, system: [...(blocks(body.system) ?? []), ...messages.flatMap(m => blocks(m.content))], messages: body.messages.filter(m => m.role !== 'system') };
  }
  if (!body || !Array.isArray(body.messages) || !body.messages.length || !body.messages.every(m => ['user', 'assistant'].includes(m.role) && (typeof m.content === 'string' || Array.isArray(m.content)))) throw Object.assign(new Error('messages must be a nonempty array of user/assistant messages'), { status: 400 });
  return body;
}
export function promptBlocks(body, { replayToolImages = false } = {}) {
  const system = body.system ? compatJson('system', body.system) : '';
  const blocks = [{ type: 'text', text: `<claude_code_system>\n${system}\n</claude_code_system>` }];
  if (body.max_tokens === 1 && !body.stream && !body.tools?.length && !system && body.messages.length === 1 && body.messages[0].role === 'user' && body.messages[0].content === '.') {
    blocks.push({ type: 'text', text: 'This is a connectivity check. Respond with a single period (.) and nothing else.' });
  }
  for (const message of attachImageCompanions(body.messages)) {
    blocks.push({ type: 'text', text: `\n<${message.role}>` });
    for (const block of typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content) {
      if (block.type === 'text') blocks.push({ type: 'text', text: block.text });
      else if (block.type === 'image' && block.source?.type === 'base64') blocks.push({ type: 'image', data: block.source.data, mimeType: block.source.media_type });
      else if (block.type === 'image' && block.source?.type === 'url') blocks.push({ type: 'image', data: '', mimeType: 'image/*', uri: block.source.url });
      else if (['tool_use', 'tool_result'].includes(block.type)) {
        const value = block.type === 'tool_result' ? { ...block, content: expandToolReferences(block.content, body.tools) } : block;
        const images = [];
        if (replayToolImages && block.type === 'tool_result' && Array.isArray(value.content)) value.content = value.content.map(item => {
          if (item.type !== 'image') return item;
          if (item.source?.type === 'base64') images.push({ type: 'image', data: item.source.data, mimeType: item.source.media_type });
          else if (item.source?.type === 'url') images.push({ type: 'image', data: '', mimeType: 'image/*', uri: item.source.url });
          else return item;
          return { type: 'text', text: '[Tool result image follows]' };
        });
        blocks.push({ type: 'text', text: JSON.stringify(value) }, ...images);
      }
      else if (['server_tool_use', 'web_search_tool_result'].includes(block.type)) blocks.push({ type: 'text', text: JSON.stringify(block) });
    }
    blocks.push({ type: 'text', text: `</${message.role}>` });
  }
  return blocks;
}
export { MessageWriter } from '../cc-switch/message-writer.js';
