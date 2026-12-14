import { randomBytes, randomUUID } from 'node:crypto';
import { Conversation } from './conversation.js';
import { log } from '../log.js';
import { conversationKey, toolsForMcp, hash } from './replay.js';
import { SessionStore } from './session-store.js';
import { accountEnvironment } from '../kiro/auth-home.js';
export class ConversationManager {
  constructor({ config, catalog, mcpUrl, clientFactory, onMetadata }) {
    this.config = config; this.catalog = catalog; this.mcpUrl = mcpUrl; this.clientFactory = clientFactory; this.onMetadata = onMetadata;
    this.entries = new Map(); this.byId = new Map(); this.token = randomBytes(32).toString('hex'); this.closed = false;
    this.store = new SessionStore(config.dataDir, config.accountId); this.acquiring = new Set();
  }
  async remove(key, conversation) {
    await conversation.close(); if (this.entries.get(key) === conversation) this.entries.delete(key); this.byId.delete(conversation.id);
  }
  async acquire(body, headers, signal) {
    if (this.closed) throw Object.assign(new Error('Bridge is shutting down'), { status: 529, type: 'overloaded_error' });
    signal?.throwIfAborted();
    const oneShot = !toolsForMcp(body.tools).length;
    const key = oneShot ? randomUUID() : conversationKey(body, headers);
    if (this.acquiring.has(key)) throw Object.assign(new Error('A request is already active for this session'), { status: 409 });
    this.acquiring.add(key);
    try {
      const result = await this.acquireKey(body, key, oneShot);
      if (signal?.aborted) { await this.remove(key, result.conversation); signal.throwIfAborted(); }
      return result;
    } finally { this.acquiring.delete(key); }
  }
  async acquireKey(body, key, oneShot) {
    let conversation = this.entries.get(key), replayFrom;
    if (conversation?.busy) throw Object.assign(new Error('A request is already active for this session'), { status: 409 });
    const account = await this.config.accountDirectory?.resolve();
    const accountChanged = conversation && account && conversation.config.accountId !== account.id;
    if (accountChanged) { await this.remove(key, conversation); conversation = undefined; }
    const model = conversation && conversation.requestModel === body.model ? conversation.model : [...this.catalog.data, ...(this.catalog.desktopData ?? [])].find(item => item.id === body.model)?.kiroId ?? this.config.defaultModel ?? this.catalog.defaultModel;
    if (conversation) {
      const results = body.messages.slice(conversation.history.length).filter(message => message.role === 'user').flatMap(message => Array.isArray(message.content) ? message.content : []);
      const imageDuringTool = conversation.state === 'awaiting_tool_result' && results.some(block => block.type === 'image');
      if (imageDuringTool && conversation.matches(body, model)) replayFrom = conversation.history.length;
      if (imageDuringTool || conversation.crashed || !conversation.matches(body, model) || (conversation.state === 'awaiting_tool_result' && !results.some(block => block.type === 'tool_result' && block.tool_use_id === conversation.pending?.id))) { log('conversation_rebuilt', { conversation: conversation.id, session: hash(key).slice(0, 8), processFailed: conversation.crashed === true, prefixOrConfigurationChanged: !conversation.matches(body, model), ...conversation.mismatchReasons(body, model), imageDuringTool, abandonedTool: conversation.state === 'awaiting_tool_result' && !results.some(block => block.type === 'tool_result' && block.tool_use_id === conversation.pending?.id) }); conversation.busy = true; await this.remove(key, conversation); conversation = undefined; }
    }
    if (!conversation) {
      let config = this.config, store = this.store, checkpoint;
      if (config.accountDirectory) {
        const saved = !oneShot && !accountChanged && replayFrom === undefined ? await SessionStore.find(config.dataDir, key, body, await config.accountDirectory.list()) : undefined;
        store = new SessionStore(config.dataDir, account.id);
        if (saved?.accountId === account.id) checkpoint = saved.record;
        config = { ...config, accountId: account.id, kiroEnv: accountEnvironment(account.home, config.kiroEnv) };
      } else checkpoint = oneShot || replayFrom !== undefined ? undefined : await store.read(key, body);
      if (!oneShot) await store.invalidate(key);
      const start = async saved => {
        conversation = new Conversation({ body, model: saved?.model ?? model, config, mcpUrl: this.mcpUrl, token: this.token, clientFactory: this.clientFactory, onMetadata: this.onMetadata, oneShot, checkpoint: saved, replayFrom });
        conversation.store = store;
        conversation.busy = true; this.entries.set(key, conversation); this.byId.set(conversation.id, conversation);
        try { await conversation.start(); } catch (error) { await this.remove(key, conversation); throw error; }
      };
      try { await start(checkpoint); }
      catch (error) { if (!checkpoint) throw error; log('session_restore_failed'); await start(); }
    } else conversation.busy = true;
    const previousEffort = conversation.model === model ? conversation.effort : undefined;
    try { await conversation.configureModel(model, body.max_tokens); if (conversation.model === model) conversation.requestModel = body.model; await conversation.configureEffort(body, previousEffort); if (!oneShot) await conversation.store.invalidate(key); }
    catch (error) { conversation.busy = false; if (oneShot) await this.remove(key, conversation); throw error; }
    if (this.closed) { await this.remove(key, conversation); throw Object.assign(new Error('Bridge is shutting down'), { status: 529 }); }
    return { key, conversation };
  }
  async release(key, conversation) {
    if (!conversation.oneShot && !conversation.closed && !conversation.crashed && conversation.state === 'idle' && conversation.history.length) {
      try { if (!this.config.accountDirectory || (await this.config.accountDirectory.resolve(conversation.config.accountId)).id === conversation.config.accountId) await conversation.store.save(key, conversation); }
      catch { log('session_checkpoint_save_failed', { conversation: conversation.id }); }
    }
    conversation.busy = false; if (conversation.oneShot || conversation.closed || conversation.crashed) await this.remove(key, conversation);
  }
  async close() { this.closed = true; await Promise.all([...this.entries].map(([key, item]) => this.remove(key, item))); }
}
