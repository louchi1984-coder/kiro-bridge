import { randomUUID } from 'node:crypto';
import { CcResponse } from './response.js';
import { estimateTokens, errorBody } from '../api/anthropic.js';

// HTTP/ACP glue around CC Switch. Block ordering and stop mapping are owned by
// the upstream converter; both JSON replies and saved history collect its events.
export class MessageWriter {
  constructor(res, body, pingMs = 10000) {
    this.res = res; this.streaming = body.stream === true; this.lastWrite = Date.now();
    this.text = ''; this.reasoning = ''; this.toolBlock = undefined; this.terminal = []; this.args = new Map();
    this.serverBlocks = new Map(); this.serverIndices = new Set(); this.nextToolIndex = 0;
    this.thinkingEnabled = ['enabled', 'adaptive'].includes(body.thinking?.type) && body.thinking?.display !== 'omitted';
    this.stops = (Array.isArray(body.stop_sequences) ? body.stop_sequences : []).filter(s => typeof s === 'string' && s);
    this.tailKeep = this.stops.length ? Math.max(...this.stops.map(s => s.length)) - 1 : 0;
    this.hold = ''; this.stopped = false; this.outputStarted = false;
    this.message = { id: `msg_kb_${randomUUID().replaceAll('-', '')}`, type: 'message', role: 'assistant', model: body.model ?? 'claude-kiro-auto', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: estimateTokens({ system: body.system, messages: body.messages }), output_tokens: 0 } };
    if (this.streaming) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' }); res.flushHeaders();
      this.timer = setInterval(() => { if (Date.now() - this.lastWrite >= pingMs) this.event('ping', {}); }, pingMs); this.timer.unref();
    }
    this.converter = new CcResponse({ id: this.message.id, model: this.message.model, inputTokens: this.message.usage.input_tokens,
      onEvent: event => this.collect(event), onFailure: error => this.onFailure?.(error) });
    res.once('close', () => { clearInterval(this.timer); if (!res.writableEnded) this.converter.cancel(); });
  }
  ready() { return this.converter.ready; }
  event(type, data) { this.lastWrite = Date.now(); if (!this.res.destroyed) this.res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`); }
  collect(event) {
    // Carry native server blocks through the existing converter's ordered tool
    // channel, then restore their Anthropic shape before anything reaches CC.
    if (event.type === 'content_block_start' && this.serverBlocks.has(event.content_block.id)) {
      const block = this.serverBlocks.get(event.content_block.id);
      this.serverBlocks.delete(event.content_block.id); this.serverIndices.add(event.index);
      this.message.content[event.index] = structuredClone(block);
      if (this.streaming) {
        this.event('content_block_start', { index: event.index, content_block: block });
        this.event('content_block_stop', { index: event.index });
      }
      return;
    }
    if (this.serverIndices.has(event.index) && ['content_block_delta', 'content_block_stop'].includes(event.type)) return;
    if (event.type === 'message_start') {
      // Upstream omits these optional-in-practice fields; use the full Messages shape.
      Object.assign(event.message, { content: [], stop_reason: null, stop_sequence: null });
    } else if (event.type === 'content_block_start') {
      if (event.content_block.type === 'tool_use') event.content_block.input ??= {};
      this.message.content[event.index] = structuredClone(event.content_block);
    } else if (event.type === 'content_block_delta') {
      const block = this.message.content[event.index], delta = event.delta;
      if (delta.type === 'text_delta') block.text += delta.text;
      else if (delta.type === 'thinking_delta') block.thinking += delta.thinking;
      else if (delta.type === 'input_json_delta') this.args.set(event.index, (this.args.get(event.index) ?? '') + delta.partial_json);
    } else if (event.type === 'content_block_stop' && this.args.has(event.index)) {
      this.message.content[event.index].input = JSON.parse(this.args.get(event.index)); this.args.delete(event.index);
    } else if (event.type === 'message_delta') {
      if (this.searchCount !== undefined) event.usage = { ...event.usage, server_tool_use: { web_search_requests: this.searchCount } };
      if (this.stopped) Object.assign(event.delta, { stop_reason: 'stop_sequence', stop_sequence: this.message.stop_sequence });
      Object.assign(this.message, event.delta); Object.assign(this.message.usage, event.usage);
    }
    if (['message_delta', 'message_stop'].includes(event.type)) this.terminal.push(event);
    else if (this.streaming) this.event(event.type, event);
  }
  chunk(text) {
    if (!text || this.stopped || this.completion) return;
    if (!this.stops.length) { this.emitText(text); return; }
    this.hold += text;
    let cut = -1, hit;
    for (const s of this.stops) { const i = this.hold.indexOf(s); if (i !== -1 && (cut === -1 || i < cut)) { cut = i; hit = s; } }
    if (cut !== -1) { const out = this.hold.slice(0, cut); this.hold = ''; this.stopped = true; this.message.stop_sequence = hit; this.emitText(out); this.onStop?.(); return; }
    const emit = this.hold.length > this.tailKeep ? this.hold.slice(0, this.hold.length - this.tailKeep) : '';
    this.hold = this.hold.slice(emit.length); this.emitText(emit);
  }
  flushHold() { const text = this.hold; this.hold = ''; this.emitText(text); }
  emitText(text) { if (text) { this.text += text; this.outputStarted = true; this.converter.send({ content: text }); } }
  thinking(text) {
    if (!text || !this.thinkingEnabled || this.stopped || this.toolBlock || this.completion) return;
    this.reasoning += text; this.outputStarted = true; this.converter.send({ reasoning_content: text });
  }
  hasOutput() { return this.outputStarted; }
  tool(call) {
    this.flushHold(); this.outputStarted = true;
    this.toolBlock = { type: 'tool_use', id: call.id, name: call.name, input: call.input };
    this.converter.send({ tool_calls: [{ index: this.nextToolIndex++, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.input) } }] });
  }
  serverBlock(block) {
    if (this.stopped || this.completion) return;
    this.flushHold(); this.outputStarted = true;
    const id = `server_${randomUUID()}`;
    this.serverBlocks.set(id, block);
    this.converter.send({ tool_calls: [{ index: this.nextToolIndex++, id, type: 'function', function: { name: block.type, arguments: '{}' } }] });
  }
  async finish(reason = 'end_turn') {
    if (!this.completion) {
      this.flushHold();
      const finish = reason === 'tool_use' ? 'tool_calls' : reason === 'max_tokens' ? 'length' : 'stop';
      const usage = { prompt_tokens: this.message.usage.input_tokens, completion_tokens: Math.ceil((this.text.length + this.reasoning.length + (this.toolBlock ? JSON.stringify(this.toolBlock.input).length : 0)) / 4) };
      this.completion = this.converter.finish(finish, usage);
    }
    await this.completion;
    if (this.deferFinish || this.res.writableEnded || this.res.destroyed) return;
    clearInterval(this.timer);
    if (this.streaming) { for (const event of this.terminal) this.event(event.type, event); this.res.end(); }
    else { this.res.writeHead(200, { 'content-type': 'application/json' }); this.res.end(JSON.stringify(this.message)); }
  }
  fail(error) {
    clearInterval(this.timer); this.converter.cancel();
    if (this.streaming && !this.res.destroyed && !this.res.writableEnded) { this.event('error', errorBody(error)); this.res.end(); }
  }
}
