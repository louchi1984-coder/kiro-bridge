import { randomUUID } from 'node:crypto';
import { AcpClient } from '../kiro/acp-client.js';
import { createAgent } from '../kiro/agent-files.js';
import { createProcessHome } from '../kiro/process-home.js';
import { hash, systemIdentity, toolsForMcp, toolConfiguration, normalizeMessage, prefixMatches, historyMismatch, systemMismatch, replayPrompt, toolResult } from './replay.js';
import { promptBlocks } from '../api/anthropic.js';
import { log } from '../log.js';
import { discoveredToolNames, resolveToolCall } from './cc-tools.js';
import { effortCommand, validateEffort } from '../kiro/effort.js';
import { hostedSearch, WebSearch } from '../kiro/web-search.js';
import { SteeringReceipts } from '../kiro/steering-receipts.js';
import { attachImageCompanions } from './image-companions.js';
const interrupted = { content: [{ type: 'text', text: 'Interrupted by user' }], isError: true };
export class Conversation {
  constructor({ body, model, config, mcpUrl, token, clientFactory, onMetadata, oneShot = false, checkpoint, replayFrom }) {
    this.id = checkpoint?.id ?? randomUUID(); this.model = model; this.config = config; this.mcpUrl = mcpUrl; this.token = token;
    this.clientFactory = clientFactory ?? (options => new AcpClient(options)); this.onMetadata = onMetadata;
    this.tools = toolsForMcp(body.tools); this.systemText = systemIdentity(body.system); this.systemHash = hash(this.systemText); this.requestModel = body.model; this.toolsHash = hash(toolConfiguration(body.tools));
    this.searchTool = hostedSearch(body);
    this.clientTools = body.tools; this.discoveredTools = discoveredToolNames(body.messages);
    this.history = []; this.state = 'idle'; this.oneShot = oneShot; this.busy = false; this.closed = false;
    this.checkpoint = checkpoint;
    this.replayFrom = replayFrom;
    this.maxTokens = checkpoint?.maxTokens;
    this.restoreMaxTokens = checkpoint?.maxTokens !== undefined;
    this.effort = checkpoint?.effort;
    if (checkpoint) this.history = body.messages.slice(0, checkpoint.historyHashes.length).map(normalizeMessage);
  }
  matches(body) {
    const system = systemIdentity(body.system);
    return !this.closed && (this.systemText === system || system.startsWith(this.systemText + '\n')) && this.toolsHash === hash(toolConfiguration(body.tools)) && prefixMatches(this.history, body.messages);
  }
  mismatchReasons(body, model) {
    const systemChanged = this.systemHash !== hash(systemIdentity(body.system));
    return { modelChanged: this.model !== model, requestModel: body.model === this.requestModel ? undefined : { from: this.requestModel, to: body.model }, systemChanged, systemMismatch: systemChanged ? systemMismatch(this.systemText, systemIdentity(body.system)) : undefined, toolsChanged: this.toolsHash !== hash(toolConfiguration(body.tools)), historyChanged: !prefixMatches(this.history, body.messages), historyMismatch: prefixMatches(this.history, body.messages) ? undefined : historyMismatch(this.history, body.messages) };
  }
  async start() {
    try {
      this.agent = await createAgent(this.config.dataDir, this.id, this.tools.length ? `${this.mcpUrl()}/mcp/${this.id}` : undefined, { restore: !!this.checkpoint, webSearch: !!this.searchTool });
      if (this.closed) { await this.agent.remove(); this.agent = undefined; return; }
      const env = { ...(this.config.kiroEnv ?? process.env), ...await this.config.resolveProxy?.() };
      this.processHome = await createProcessHome(this.config.dataDir, env, { krsEndpoint: this.config.krsEndpoint, cpsEndpoint: this.config.cpsEndpoint });
      this.client = this.clientFactory({ command: this.config.command, args: ['acp', '--agent', this.agent.name, '--model', this.model, '--agent-engine', 'v2'], cwd: this.agent.cwd, env: { ...env, KIRO_HOME: this.processHome.path, KB_MCP_TOKEN: this.token }, timeout: this.config.promptTimeout, authorizePermission: params => this.search?.authorize(params) ?? false });
      this.client.on('notification', msg => {
        if (msg.method === 'session/update' && msg.params.sessionId === this.sessionId) {
          const update = msg.params.update;
          try { if (this.writer) { if (update.sessionUpdate !== 'agent_message_chunk') this.flushText(); this.search?.update(update, this.writer); } }
          catch (error) { this.rejectResponse?.(error); this.clearResponse(); void this.close(); return; }
          // Reasoning alone does not count as progress; only answers, tool activity and other updates reset the watchdog.
          if (this.watchdog && update.sessionUpdate !== 'agent_thought_chunk') this.armWatchdog();
          if (update.sessionUpdate === 'agent_message_chunk') this.writer?.chunk(this.replyText.push(update.content?.text ?? ''));
          else if (update.sessionUpdate === 'agent_thought_chunk') this.writer?.thinking(update.content?.text ?? '');
        }
        if (msg.method === '_kiro.dev/metadata' && this.sessionId) this.onMetadata?.(msg.params);
      });
      this.client.on('permission', () => log('permission_rejected', { conversation: this.id }));
      this.client.on('exit', () => { if (!this.closed) this.crashed = true; });
      await this.client.initialize();
      const session = await this.client.call(this.checkpoint ? 'session/load' : 'session/new', { cwd: this.agent.cwd, mcpServers: [], ...(this.checkpoint ? { sessionId: this.checkpoint.sessionId } : {}) }); this.sessionId = this.checkpoint?.sessionId ?? session.sessionId;
      if (this.checkpoint) log('conversation_restored', { conversation: this.id, account: this.config.accountId, messages: this.history.length });
      log('conversation_started', { conversation: this.id, account: this.config.accountId, model: session.models?.currentModelId ?? this.model, oneShot: this.oneShot });
    } catch (error) { await this.close(); throw error; }
  }
  async configureModel(model, maxTokens) {
    // A held tool belongs to the existing turn; switch before the next prompt.
    if (this.state !== 'idle' || this.model === model && this.maxTokens === maxTokens && !this.restoreMaxTokens) return;
    try {
      if (maxTokens !== undefined || this.maxTokens !== undefined || this.modelDefaults !== undefined) {
        this.modelDefaults ??= (await this.client.call('_kiro.dev/settings/list', {}))['chat.modelDefaults'] ?? {};
        const defaults = structuredClone(this.modelDefaults);
        if (maxTokens !== undefined) defaults[model] = { ...defaults[model], max_tokens: maxTokens };
        await this.client.call('_kiro.dev/settings/set', { key: 'chat.modelDefaults', value: defaults });
      }
      await this.client.call('session/set_model', { sessionId: this.sessionId, modelId: model });
    }
    catch (error) {
      // With no RPC rejection, a lost acknowledgement leaves model state unknown.
      if (!Number.isInteger(error.code)) { this.crashed = true; await this.close(); }
      throw error;
    }
    this.model = model; this.maxTokens = maxTokens; this.restoreMaxTokens = false; this.effort = undefined; this.reasoning = undefined;
    log('model_configured', { conversation: this.id, model, maxTokens });
  }
  async configureEffort(body, previousEffort) {
    // A tool result resumes the existing prompt; apply changes only at a new turn.
    if (this.state !== 'idle') return;
    const level = validateEffort(body.output_config?.effort ?? previousEffort);
    if (level === undefined || level === this.effort) return;
    if (!this.reasoning) this.reasoning = (await effortCommand(this.client, this.sessionId)).reasoning;
    if (this.reasoning.support === 'unavailable' || !this.reasoning.effortLevels?.includes(level)) {
      throw Object.assign(new Error(`Reasoning effort ${level} is not supported by ${this.model}`), { status: 400 });
    }
    // If acknowledgement is lost, do not assume the previous level is still active.
    this.effort = undefined;
    const confirmed = await effortCommand(this.client, this.sessionId, level);
    this.reasoning = confirmed.reasoning; this.effort = confirmed.reasoning.effort;
    log('effort_applied', { conversation: this.id, effort: this.effort, source: 'client' });
  }
  armWatchdog() {
    clearTimeout(this.watchdog); this.watchdog = undefined;
    if (!this.tools.length && !this.searchTool) return;
    const limit = this.config.noProgressTimeout;
    if (!(limit > 0)) return;
    this.watchdog = setTimeout(() => this.noProgress(limit), limit); this.watchdog.unref();
  }
  disarmWatchdog() { clearTimeout(this.watchdog); this.watchdog = undefined; }
  // Long reasoning with no answer or tool call would otherwise look like a hang until the client gives up and replays.
  noProgress(limit) {
    if (this.closed || this.state !== 'streaming') return;
    log('turn_no_progress', { conversation: this.id, seconds: Math.round(limit / 1000) });
    const error = Object.assign(new Error('Kiro produced no answer or tool call within the progress limit; try again or lower the reasoning effort.'), { status: 504, type: 'api_error', source: 'no_progress', retry: false });
    this.crashed = true; this.rejectResponse?.(error); this.clearResponse(); void this.close();
  }
  async run(body, writer) {
    if (this.closed || this.crashed) throw Object.assign(new Error('Kiro process is unavailable'), { crashed: true });
    this.clientTools = body.tools; this.discoveredTools = discoveredToolNames(body.messages);
    const system = systemIdentity(body.system);
    const systemUpdate = system !== this.systemText && system.startsWith(this.systemText + '\n')
      ? { type: 'text', text: `<claude_code_system_update>\n${system.slice(this.systemText.length).trimStart()}\n</claude_code_system_update>` } : undefined;
    const newUserMessages = attachImageCompanions(body.messages.slice(this.history.length)).filter(message => message.role === 'user');
    const results = newUserMessages.flatMap(message => Array.isArray(message.content) ? message.content.filter(block => block.type === 'tool_result') : []);
    const userUpdates = newUserMessages.map(message => ({ role: 'user', content: typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content.filter(block => block.type === 'text') })).filter(message => message.content.length);
    const steering = [systemUpdate?.text, userUpdates.length ? promptBlocks({ messages: userUpdates }).slice(1).map(block => block.text).join('\n') : undefined].filter(Boolean).join('\n');
    // Deliver queued user/host messages outside the MCP result, before the held tool resumes.
    if (this.state === 'awaiting_tool_result' && steering) {
      try {
        const result = await this.client.call('_session/steer', { sessionId: this.sessionId, message: steering });
        if (result?.queued !== true) throw Object.assign(new Error('Kiro did not queue the pending messages'), { code: -32000 });
      } catch (error) {
        // A lost acknowledgement can mean the update was already queued; do not retry it in this native session.
        if (!Number.isInteger(error.code)) { this.crashed = true; await this.close(); }
        throw error;
      }
      if (this.closed || this.crashed) throw Object.assign(new Error('Conversation interrupted during system update'), { status: 529, type: 'overloaded_error' });
    }
    this.writer = writer; writer.onStop = () => this.stopAtSequence(); this.requestMessages = body.messages.map(normalizeMessage);
    this.replyText = new SteeringReceipts();
    this.systemText = system; this.systemHash = hash(system);
    if (this.state !== 'awaiting_tool_result') this.search = this.searchTool ? new WebSearch({ ...this.searchTool, ...(body.tool_choice?.type === 'none' ? { max_uses: 0 } : {}) }) : undefined;
    const response = new Promise((resolve, reject) => { this.resolveResponse = resolve; this.rejectResponse = reject; });
    if (this.state === 'awaiting_tool_result') {
      const result = results.find(block => block.tool_use_id === this.pending?.id);
      if (!result) throw new Error('Missing pending tool result');
      const pending = this.pending; this.pending = undefined; clearTimeout(pending.timer); this.state = 'streaming'; this.armWatchdog();
      const response = toolResult(result, this.clientTools);
      log('tool_result_received', { conversation: this.id, tool: pending.name, id: pending.id, isError: result.is_error === true }); pending.reply(response);
    } else {
      this.state = 'streaming'; this.armWatchdog();
      const prompt = this.history.length ? promptBlocks({ messages: body.messages.slice(this.history.length), tools: this.clientTools }).slice(1) : replayPrompt(body, 12000, this.replayFrom);
      if (systemUpdate) prompt.unshift(systemUpdate);
      if (this.searchTool && (body.tool_choice?.type === 'any' || body.tool_choice?.type === 'tool' && body.tool_choice.name === this.searchTool.name)) prompt.push({ type: 'text', text: 'This request requires a web search. Use web_search before answering. Return an answer with real source URLs.' });
      log('prompt_started', { conversation: this.id, replay: !this.history.length && body.messages.length > 1, newMessages: this.history.length ? body.messages.length - this.history.length : body.messages.length });
      const round = this.roundId = (this.roundId ?? 0) + 1;
      this.turn = this.client.call('session/prompt', { sessionId: this.sessionId, prompt }, this.tools.length || this.searchTool ? this.config.turnTimeout ?? 7200000 : null);
      this.turn.then(result => { if (round !== this.roundId || this.closed) return; this.state = 'idle'; this.complete(result.stopReason === 'max_tokens' ? 'max_tokens' : 'end_turn'); }, error => { if (round !== this.roundId || this.closed) return; this.crashed = true; this.state = 'idle'; this.pending?.reply({ content: [{ type: 'text', text: 'Kiro turn failed' }], isError: true }); clearTimeout(this.pending?.timer); this.pending = undefined; this.rejectResponse?.(error); this.clearResponse(); void this.close(); });
    }
    return response;
  }
  async complete(reason) {
    const writer = this.writer;
    this.disarmWatchdog();
    if (!writer) return;
    try {
      this.flushText();
      if (reason !== 'tool_use') this.search?.finish(writer);
      await writer.finish(reason);
      if (this.writer !== writer || this.closed) return;
      this.history = [...this.requestMessages, normalizeMessage({ role: 'assistant', content: writer.message.content })];
      const resolve = this.resolveResponse; this.clearResponse(); resolve?.();
    } catch (error) {
      if (this.writer !== writer) return;
      this.rejectResponse?.(error); this.clearResponse(); void this.close();
    }
  }
  // Kiro keeps generating past the stop sequence, so its context no longer matches the client's history; mark for rebuild.
  stopAtSequence() {
    if (!this.writer || this.state !== 'streaming') return;
    this.roundId = (this.roundId ?? 0) + 1; this.state = 'idle'; this.crashed = true;
    if (this.sessionId && this.client && !this.client.closed) this.client.notify('session/cancel', { sessionId: this.sessionId });
    this.complete('stop_sequence');
  }
  flushText() { const text = this.replyText?.flush(); if (text) this.writer?.chunk(text); }
  clearResponse() { this.writer = undefined; this.replyText = undefined; this.resolveResponse = undefined; this.rejectResponse = undefined; }
  holdTool(params, reply) {
    if (this.closed || this.state !== 'streaming' || !this.writer || this.pending) throw new Error('No active response for tool call');
    params = resolveToolCall(params, this.clientTools, this.discoveredTools);
    const pending = { id: `toolu_kb_${randomUUID().replaceAll('-', '')}`, name: params.name, input: params.arguments ?? {}, reply };
    pending.timer = setTimeout(() => { if (this.pending === pending) { pending.reply({ content: [{ type: 'text', text: 'Tool result timed out' }], isError: true }); this.pending = undefined; void this.close(); } }, this.config.toolTimeout ?? 3600000); pending.timer.unref();
    this.pending = pending; this.state = 'awaiting_tool_result';
    log('tool_forwarded', { conversation: this.id, tool: pending.name, id: pending.id });
    this.flushText(); this.writer.tool(pending); this.complete('tool_use');
    return pending;
  }
  toolDisconnected(pending) { if (this.pending === pending) { clearTimeout(pending.timer); this.pending = undefined; this.crashed = true; void this.close(); } }
  async close() {
    if (this.closing) return this.closing;
    this.closed = true; this.state = 'idle'; this.roundId = (this.roundId ?? 0) + 1; this.disarmWatchdog();
    if (this.pending) { clearTimeout(this.pending.timer); this.pending.reply(interrupted); this.pending = undefined; }
    if (this.sessionId && this.client && !this.client.closed) this.client.notify('session/cancel', { sessionId: this.sessionId });
    this.rejectResponse?.(Object.assign(new Error('Conversation interrupted'), { status: 529, type: 'overloaded_error' })); this.clearResponse();
    this.closing = (async () => {
      if (this.turn && this.client && !this.client.closed) {
        let timer;
        await Promise.race([this.turn.catch(() => {}), new Promise(resolve => { timer = setTimeout(resolve, 2000); })]); clearTimeout(timer);
      }
      if (this.client) await this.client.close(); if (this.agent) { await this.agent.remove(); this.agent = undefined; }
      if (this.processHome) { await this.processHome.remove(); this.processHome = undefined; } })();
    return this.closing;
  }
}
