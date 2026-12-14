import { mkdir, readFile, writeFile, rename, unlink, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { hash, messageHash, systemIdentity, toolConfiguration } from './replay.js';
import { log } from '../log.js';

// Only completed turns are checkpoints. Delete before advancing the Kiro session.
export class SessionStore {
  constructor(dataDir, accountId) { this.accountId = accountId; this.dir = accountId ? join(dataDir, 'sessions', 'accounts', hash(accountId)) : join(dataDir, 'sessions'); }
  static async find(dataDir, key, body, accountIds) {
    let newest;
    for (const accountId of accountIds) {
      const store = new SessionStore(dataDir, accountId), record = await store.read(key);
      if (!record) continue;
      let modified; try { modified = (await stat(store.path(key))).mtimeMs; } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
      if (!newest || modified > newest.modified) newest = { store, record: await store.read(key, body), accountId, modified };
    }
    return newest;
  }
  path(key) { return join(this.dir, `${hash(key)}.json`); }
  async read(key, body) {
    let record;
    try { record = JSON.parse(await readFile(this.path(key), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return; if (error instanceof SyntaxError) { log('session_checkpoint_invalid'); return; } throw error; }
    if (record?.version !== 1 || record.accountId !== undefined && record.accountId !== this.accountId || !/^[0-9a-f-]{36}$/.test(record.id) || typeof record.sessionId !== 'string' || !record.sessionId || typeof record.model !== 'string' || !record.model) return;
    if (!body) return record;
    if (record.systemHash !== hash(systemIdentity(body.system)) || record.toolsHash !== hash(toolConfiguration(body.tools)) || !Array.isArray(record.historyHashes) || !record.historyHashes.length || record.historyHashes.length >= body.messages.length) return;
    if (!record.historyHashes.every((value, index) => value === messageHash(body.messages[index]))) return;
    return record;
  }
  async invalidate(key) { await unlink(this.path(key)).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  async save(key, conversation) {
    const record = { version: 1, accountId: this.accountId, id: conversation.id, sessionId: conversation.sessionId, model: conversation.model, maxTokens: conversation.maxTokens, effort: conversation.effort, systemHash: conversation.systemHash, toolsHash: conversation.toolsHash, historyHashes: conversation.history.map(messageHash) };
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const path = this.path(key), temp = `${path}.${randomUUID()}.tmp`;
    try { await writeFile(temp, JSON.stringify(record), { mode: 0o600, flag: 'wx' }); await rename(temp, path); }
    finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  }
}
