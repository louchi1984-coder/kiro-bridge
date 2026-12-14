import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { atomicWrite, readObject } from './profiles.js';

export function accountIdentity(value) {
  if (!value || typeof value.email !== 'string' || !value.email.trim() || typeof value.accountType !== 'string') return null;
  const email = value.email.trim(), provider = value.accountType === 'Social' ? value.provider : value.accountType;
  if (typeof provider !== 'string' || !provider.trim()) return null;
  const id = createHash('sha256').update(JSON.stringify([email.toLowerCase(), provider, value.startUrl ?? '', value.region ?? ''])).digest('hex').slice(0, 24);
  return { id, email, provider };
}

// Only identity and recovery metadata live here; credentials use the selected local store.
export function createAccounts({ dataDir, credentials, accountHomes, accountInUse = async () => false, identity, suspend, resume, login, logout, launchLogin, refreshImport = async value => value, queryUsage }) {
  const path = join(dataDir, 'accounts.json'), lock = join(dataDir, 'accounts.lock');
  const read = async () => ({ accounts: [], ...await readObject(path) });
  const write = value => atomicWrite(path, JSON.stringify(value, null, 2));
  const settings = () => readObject(join(dataDir, 'config.json'));
  const isolated = async () => (await settings()).perAccountAuth === true;
  async function exclusive(fn, wait = false) {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    let release;
    for (let attempt = 0; !release; attempt++) {
      try { release = await credentials.acquireLock(lock); }
      catch (error) { if (!wait || attempt >= 40 || !error.message.startsWith('另一个')) throw error; await new Promise(resolve => setTimeout(resolve, 100)); }
    }
    try { return await fn(); } finally { await release(); }
  }
  async function saveCurrent(state) {
    const observed = await identity();
    if (!observed) return { current: null };
    const current = state.accounts.find(item => item.email.toLowerCase() === observed.email.toLowerCase() && item.provider === observed.provider) ?? observed;
    const snapshot = await credentials.capture();
    if ((await identity())?.id !== observed.id) throw new Error('账号刚被其他程序更改，请重试。');
    await credentials.put(current.id, snapshot);
    const entry = { ...state.accounts.find(item => item.id === current.id), ...current, savedAt: new Date().toISOString() };
    state.accounts = [...state.accounts.filter(item => item.id !== current.id), entry];
    await write(state);
    return { current, snapshot };
  }
  async function prepare(kind) {
    const state = await read();
    if (state.pending) throw new Error('上次账号操作未完成，请先恢复之前的登录。');
    const restart = await suspend();
    try {
      let current, snapshot, previousNamespace;
      if (kind === 'switch') {
        previousNamespace = (await readObject(join(dataDir, 'config.json'))).kiroAccountId;
        current = state.accounts.find(item => item.id === previousNamespace);
        snapshot = await credentials.capture();
        if (current) await credentials.put(current.id, snapshot);
      } else ({ current, snapshot } = await saveCurrent(state));
      // Reuse the just-authorized capture instead of reading every protected item again.
      await credentials.put('recovery', snapshot ?? await credentials.capture());
      state.pending = { kind, previous: current?.id ?? null, restart };
      if (kind === 'switch') state.pending.previousNamespace = previousNamespace;
      await write(state);
      return state;
    } catch (error) { if (restart) await resume(); throw error; }
  }
  async function finish(state, current, restart = state.pending.restart) {
    // Changing namespace avoids resuming an ACP session created under another login.
    const configPath = join(dataDir, 'config.json'), config = await readObject(configPath);
    await atomicWrite(configPath, JSON.stringify({ ...config, kiroAccountId: current ? current.id : 'signed-out', ...(config.perAccountAuth ? { activeAccount: current?.id ?? null } : {}) }, null, 2));
    const next = { ...state }; delete next.pending; await write(next); delete state.pending;
    await credentials.remove('recovery').catch(() => {});
    if (restart && current) await resume();
  }
  async function rollback(state) {
    await credentials.restore(await credentials.get('recovery'));
    if (state.pending.kind === 'switch') {
      await finish(state, { id: state.pending.previousNamespace ?? state.pending.previous ?? undefined });
      return;
    }
    const observed = await identity();
    const current = state.accounts.find(item => item.email.toLowerCase() === observed?.email.toLowerCase() && item.provider === observed.provider) ?? observed;
    if ((current?.id ?? null) !== state.pending.previous) throw new Error('恢复后账号身份不匹配。');
    await finish(state, current);
  }
  async function finishLogout(state) {
    // Logout can revoke tokens remotely. Never roll back to a revoked snapshot.
    await logout();
    if (await identity()) throw new Error('Kiro 尚未退出登录，请重试完成账号操作。');
    const id = state.pending.previous;
    if (id) { await credentials.remove(id); state.accounts = state.accounts.filter(item => item.id !== id); }
    if (id && await isolated()) await accountHomes.remove(id);
    await finish(state, null, false);
    return { message: '当前账号已退出并移除保存的登录；桥接已停止。其他已保存账号保留。' };
  }
  async function transaction(kind, fn) {
    const state = await prepare(kind);
    let stage = '执行账号操作';
    try { return await fn(state, value => { stage = value; }); }
    catch (error) {
      // If only service restart failed, credentials have already been committed.
      if (!state.pending) throw new Error('账号已切换，但服务启动失败。请检查代理后点击连接。');
      try { await rollback(state); } catch { throw new Error('账号操作失败，自动恢复未完成。桥接保持停止，请点击“恢复之前登录”。'); }
      throw new Error(`账号操作未完成（${stage}），已恢复之前的登录。`);
    }
  }
  async function cancelIsolatedLogin(state) {
    const { homeId, restart, previous } = state.pending;
    await accountHomes.remove(homeId);
    const config = await settings();
    await atomicWrite(join(dataDir, 'config.json'), JSON.stringify({ ...config, activeAccount: previous ?? null, kiroAccountId: previous ?? 'signed-out' }, null, 2));
    delete state.pending; await write(state);
    if (restart && previous) await resume();
  }
  return {
    async usage(id) {
      const snapshot = await exclusive(async () => {
        const state = await read();
        if (!state.accounts.some(account => account.id === id)) throw new Error('未找到该账号。');
        if (state.pending) throw new Error('账号操作尚未完成，请稍后查询额度。');
        if (await isolated()) {
          const account = state.accounts.find(a => a.id === id);
          if (!await accountHomes.available(account)) throw new Error('该账号需重新登录或导入。');
          let saved = await accountHomes.capture(id);
          const refreshed = await refreshImport({ snapshot: saved });
          if (refreshed?.snapshot && refreshed.snapshot !== saved) {
            await accountHomes.restore(id, refreshed.snapshot);
            await credentials.put(id, refreshed.snapshot);
            saved = refreshed.snapshot;
          }
          return saved;
        }
        const selected = (await readObject(join(dataDir, 'config.json'))).kiroAccountId;
        if (selected === id) return credentials.capture();
        // Saved access tokens expire within about an hour; refresh and keep the rotated tokens so the query (and a later switch) still works.
        let saved = await credentials.get(id);
        const refreshed = await refreshImport({ snapshot: saved });
        if (refreshed?.snapshot && refreshed.snapshot !== saved) { await credentials.put(id, refreshed.snapshot); saved = refreshed.snapshot; }
        return saved;
      });
      return { accountId: id, usage: await queryUsage(snapshot) };
    },
    async status() {
      const state = await read();
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      const selected = (await readObject(join(dataDir, 'config.json'))).kiroAccountId;
      const current = state.pending ? null : state.accounts.find(item => item.id === selected) ?? null;
      return { accounts: state.accounts, currentAccount: state.pending ? null : current, perAccountAuth: await isolated(), accountOperation: state.pending?.kind ?? null, accountBusy: await credentials.isLocked(lock) };
    },
    save: () => exclusive(() => transaction('save', async state => {
      const current = state.accounts.find(item => item.id === state.pending.previous); if (!current) throw new Error('没有可保存的登录。');
      await finish(state, current); return { message: '当前账号已保存。' };
    })),
    import: imported => exclusive(async () => {
      const state = await read();
      if (state.pending) throw new Error('请先完成或恢复账号操作。');
      const perAccount = await isolated();
      const current = perAccount ? null : await identity();
      const same = item => item?.email.toLowerCase() === imported.account.email.toLowerCase() && item.provider === imported.account.provider;
      if (same(current) || state.accounts.some(same)) throw new Error('这个账号已存在，未覆盖当前或已保存的登录。');
      imported = await refreshImport(imported);
      const entry = { ...imported.account, imported: true, warning: imported.warning, expiresAt: imported.expiresAt, savedAt: new Date().toISOString() };
      if (perAccount) Object.assign(entry, await accountHomes.create(entry, imported.snapshot));
      try {
        await credentials.put(entry.id, perAccount ? await accountHomes.capture(entry.id) : imported.snapshot);
        state.accounts.unshift(entry); await write(state);
      } catch (error) { if (perAccount) await accountHomes.remove(entry.id); await credentials.remove(entry.id); throw error; }
      return { accountId: entry.id, message: `已导入 ${entry.email}。${perAccount ? 'CLI 身份已验证。' : ''}当前登录未改变，点击“切换”后使用。` + (imported.warning ? '\n' + imported.warning : '') };
    }),
    switch: id => exclusive(async () => {
      const state = await read();
      if (state.pending) throw new Error('上次账号操作未完成，请先恢复账号操作。');
      const target = state.accounts.find(item => item.id === id);
      if (!target) throw new Error('请选择已保存的账号。');
      const config = await settings();
      if (config.perAccountAuth) {
        if (!await accountHomes.available(target)) throw new Error('该账号需重新登录或导入，尚未切换。');
        await atomicWrite(join(dataDir, 'config.json'), JSON.stringify({ ...config, activeAccount: id, kiroAccountId: id }, null, 2));
        return { message: '已切换账号，接下来使用此账号。', perAccountAuth: true, accounts: state.accounts, currentAccount: target, accountOperation: null, accountBusy: false };
      }
      const selected = (await readObject(join(dataDir, 'config.json'))).kiroAccountId;
      if (selected === id) return { message: '这个账号已经在使用。', accounts: state.accounts, currentAccount: target, accountOperation: null, accountBusy: false };
      const snapshot = await credentials.get(id); // Read target before suspending/altering anything.
      return transaction('switch', async (state, setStage) => {
        setStage('写入目标账号凭据');
        await credentials.restore(snapshot);
        setStage('完成切换'); await finish(state, target);
        return { message: '已切换账号。Claude 的接入地址不变；下一条消息使用这个账号。', accounts: state.accounts, currentAccount: target, accountOperation: null, accountBusy: false };
      });
    }),
    add: () => exclusive(async () => {
      if (await isolated()) {
        const state = await read(); if (state.pending) throw new Error('请先完成账号操作。');
        const restart = await suspend(), homeId = randomBytes(12).toString('hex');
        try {
          await accountHomes.empty(homeId);
          state.pending = { kind: 'login', homeId, previous: (await settings()).activeAccount, restart };
          await write(state); await launchLogin();
        } catch (error) {
          if (state.pending) await cancelIsolatedLogin(state); else if (restart) await resume();
          throw error;
        }
        return { message: '已打开官方登录终端，新登录保存在独立目录。' };
      }
      return transaction('login', async state => {
      await credentials.clear();
      await launchLogin();
      return { message: '已打开官方登录终端。完成授权后账号会自动保存；取消请在终端按 Control-C。' };
      });
    }),
    completeLogin: () => exclusive(async () => {
      const state = await read();
      if (state.pending?.kind !== 'login') throw new Error('没有待完成的登录。');
      if (state.pending.homeId) {
        let adopted;
        try {
          await login();
          const current = await identity(); if (!current) throw new Error('登录后未获得身份。');
          if (state.accounts.some(a => a.email.toLowerCase() === current.email.toLowerCase() && a.provider === current.provider)) throw new Error('这个账号已保存。');
          const snapshot = await accountHomes.capture(state.pending.homeId);
          Object.assign(current, await accountHomes.adopt(state.pending.homeId, current)); adopted = current.id;
          await credentials.put(current.id, snapshot);
          state.accounts.push({ ...current, savedAt: new Date().toISOString() });
          await finish(state, current);
          return { message: '账号已验证并保存到独立目录。' };
        } catch (error) {
          if (!state.pending) throw error;
          if (adopted) { state.accounts = state.accounts.filter(a => a.id !== adopted); await accountHomes.remove(adopted); await credentials.remove(adopted); }
          await cancelIsolatedLogin(state);
          throw new Error('登录未完成，原账号保持不变。');
        }
      }
      try {
        await login();
        const { current } = await saveCurrent(state);
        if (!current) throw new Error('登录后未获得账号身份。');
        await finish(state, current);
        return { message: '账号已保存，可以返回 Kiro Bridge。' };
      } catch {
        if (!state.pending) throw new Error('登录已保存，桥接启动失败。请回到 App 重新连接。');
        await rollback(state);
        return { message: '登录未完成，已恢复之前的账号。' };
      }
    }, true),
    recover: () => exclusive(async () => {
      const state = await read(); if (!state.pending) throw new Error('没有待恢复的账号操作。');
      if (state.pending.homeId) { await cancelIsolatedLogin(state); return { message: '已取消新账号登录，原账号保持不变。' }; }
      if (state.pending.kind === 'logout') { await suspend(); return finishLogout(state); }
      await suspend(); await rollback(state); return { message: '已恢复之前的登录。' };
    }),
    logout: () => exclusive(async () => {
      const state = await prepare('logout');
      try { return await finishLogout(state); }
      catch { throw new Error('登出流程未完成，桥接保持停止。请点击“恢复账号操作”以完成登出，不会恢复可能已失效的登录。'); }
    }),
    remove: id => exclusive(async () => {
      const state = await read();
      if (state.pending) throw new Error('请先完成或恢复账号操作。');
      if (await isolated()) {
        if ((await settings()).activeAccount === id) throw new Error('请先选择其他账号，再移除当前账号。');
        if (await accountInUse(id)) throw new Error('这个账号仍有任务进行中，请完成任务后移除。');
        if (!state.accounts.some(a => a.id === id)) throw new Error('账号不存在。');
        await accountHomes.remove(id); await credentials.remove(id);
        state.accounts = state.accounts.filter(a => a.id !== id); await write(state);
        return { message: '已移除该账号的独立目录，其他账号保留。' };
      }
      if ((await identity())?.id === id) throw new Error('当前账号请使用“退出账号”。');
      if (!state.accounts.some(item => item.id === id)) throw new Error('账号不存在。');
      await credentials.remove(id); state.accounts = state.accounts.filter(item => item.id !== id); await write(state);
      return { message: '已移除这个账号保存的登录。' };
    })
  };
}
