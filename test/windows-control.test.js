import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute } from 'node:path';
import { createServer } from 'node:net';
import { EventEmitter } from 'node:events';
import { createWindowsController } from '../src/windows/control.mjs';
import { serviceCommand } from '../src/windows/service-client.js';
import { atomicWrite, readObject, profilePaths } from '../src/desktop/profiles.js';
import { kiroRuntime, readRuntimeSelection } from '../src/kiro/runtime.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'kb-win-control-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home'), data = join(root, 'work/data'); await mkdir(data, { recursive: true });
  const env = { KB_DATA_DIR: data, APPDATA: join(home, 'AppData/Roaming'), LOCALAPPDATA: join(home, 'AppData/Local') };
  if (process.platform === 'win32') {
    const previous = { APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA };
    for (const key of Object.keys(previous)) process.env[key] = env[key];
    t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  }
  for (const path of profilePaths(home)) {
    const inside = relative(home, path);
    assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside), 'Desktop fixtures must stay inside their temporary home');
  }
  await atomicWrite(join(data, 'config.json'), JSON.stringify({ apiKey: 'test-local-only', accountStorage: 'file', perAccountAuth: true }));
  return { root, data, home, env };
}

test('Windows local accounts display does not load a CLI, network or credential payload', async t => {
  const h = await fixture(t), accounts = Array.from({ length: 50 }, (_, i) => ({ id: String(i).padStart(24, '0'), email: `saved-${i}@example.test` }));
  await atomicWrite(join(h.data, 'usage-cache.json'), JSON.stringify({ [accounts[0].id]: { summary: 'cached', checkedAt: '2026-10-27' } }));
  let queried = 0;
  const controller = createWindowsController({ ...h, privateFiles: { directory: async () => { throw new Error('display must not rewrite DACL'); }, check: async () => { throw new Error('display must not reinitialize data'); } },
    run: async () => { throw new Error('must not invoke subprocess'); }, environment: async () => { throw new Error('must not load CLI'); }, request: async () => { throw new Error('must not query network'); },
    accountStore: { status: async () => ({ accounts, currentAccount: accounts[0], perAccountAuth: true }), usage: async () => { queried++; } } });
  const result = await controller('accounts');
  assert.equal(result.accounts.length, 50); assert.equal(result.usageByAccount[accounts[0].id].summary, 'cached'); assert.equal(queried, 0);
});

test('Windows runtime and status reuse existing local data without repeating DACL initialization', async t => {
  const h = await fixture(t);
  const controller = createWindowsController({ ...h,
    privateFiles: { directory: async () => { throw new Error('display must not rewrite DACL'); }, check: async () => { throw new Error('display must not reinitialize data'); } },
    environment: async () => ({ KB_KIRO_COMMAND: 'unused-test-cli' }), service: async () => null,
    run: async command => { assert.equal(command, 'powershell.exe'); return { stdout: '' }; },
    request: async () => ({ ok: true, json: async () => ({ sessions: 0, active: 0 }) })
  });
  for (const action of ['runtime', 'status']) assert.equal((await controller(action)).bridge, 'ready');
});

test('runtime polling reads local versions and startup errors without processes, proxy inspection or credentials', async t => {
  const h = await fixture(t), bundle = join(h.root, 'runtime/kiro'); await mkdir(bundle, { recursive: true });
  await atomicWrite(join(bundle, 'version.json'), JSON.stringify({ version: '2.34.2' }));
  await writeFile(join(bundle, 'kiro-cli-chat.exe'), 'fixture');
  const failure = { stage: 'models', message: '获取 Kiro 模型列表失败。稍后自动重试。' }; let ready = false;
  const controller = createWindowsController({ ...h,
    privateFiles: { directory: async () => { throw new Error('must not rewrite DACL'); }, check: async () => { throw new Error('must not initialize'); } },
    run: async () => { throw new Error('runtime must not run PowerShell or reg'); },
    environment: async () => { throw new Error('runtime must not inspect proxy or prepare a profile'); },
    service: async () => ({ state: 'starting', pid: 123, supervisorPid: 456, startupError: failure }),
    request: async url => { assert.equal(url, 'http://127.0.0.1:47810/bridge/status'); return { ok: ready, json: async () => ({ active: 0 }) }; }
  });
  const starting = await controller('runtime');
  assert.equal(starting.bridge, 'starting'); assert.equal(starting.kiroVersion, '2.34.2'); assert.deepEqual(starting.startupError, failure);
  await atomicWrite(join(h.data, 'kiro-cli/install-new/kiro-cli.exe'), 'fixture');
  await atomicWrite(join(h.data, 'kiro-cli/current.json'), JSON.stringify({ version: '2.35.0', directory: 'install-new', executable: 'kiro-cli.exe' }));
  ready = true; const running = await controller('runtime');
  assert.equal(running.bridge, 'ready'); assert.equal(running.kiroVersion, '2.35.0');
  assert.equal(Object.hasOwn(running, 'startupError'), false, 'real ready state must hide any stale supervisor error');
});

test('first display still protects newly-created data and write actions retain protection', async t => {
  const h = await fixture(t); await unlink(join(h.data, 'config.json'));
  const protection = [];
  const controller = createWindowsController({ ...h,
    privateFiles: { directory: async path => { protection.push(['directory', path]); await mkdir(path, { recursive: true }); }, check: async path => { protection.push(['check', path]); } },
    accountStore: { status: async () => ({ accounts: [] }), remove: async () => ({ message: 'fixture write' }) }
  });
  await controller('accounts');
  assert.equal((await readObject(join(h.data, 'config.json'))).accountStorage, 'file');
  assert.equal(protection.length, 2);
  await controller('accounts'); assert.equal(protection.length, 2);
  await controller('removeAccount', 'fixture'); assert.equal(protection.length, 4);
});

async function connectFixture(t, stayOpen = false) {
  const h = await fixture(t), scripts = [], running = new Set(['Claude', 'cc-switch']); let reopened = false;
  const controller = createWindowsController({ ...h, privateFiles: { directory: async () => {}, check: async () => {} },
    environment: async () => ({ HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: 'localhost,127.0.0.1,::1' }),
    run: async (command, args) => {
      assert.equal(command, 'powershell.exe'); const script = Buffer.from(args.at(-1), 'base64').toString('utf16le'); scripts.push(script);
      if (script.includes('CloseMainWindow')) { if (!stayOpen) running.clear(); return { stdout: '' }; }
      if (script.includes('Start-Process')) { reopened = true; return { stdout: '' }; }
      const name = script.match(/Get-Process -Name '([^']+)'/)?.[1]; return { stdout: running.has(name) ? 'running' : '' };
    },
    request: async url => { assert.ok(url.endsWith('/claude-desktop/v1/models')); return { ok: true, json: async () => ({ data: [{ inferenceModel: { name: 'claude-sonnet-5-5', labelOverride: 'Sonnet 5.5' } }] }) }; }
  });
  return { ...h, controller, scripts, reopened: () => reopened };
}

test('close-apps connection requests graceful exits before saving the Desktop profile and reopening Claude', async t => {
  const h = await connectFixture(t);
  await h.controller('connect', 'close-apps');
  assert.ok(h.scripts[0].includes('CloseMainWindow'));
  assert.ok(!h.scripts.some(script => /Stop-Process|taskkill|\.Kill\(/i.test(script)), 'never force-kill applications');
  assert.equal((await readObject(profilePaths(h.home)[3])).inferenceGatewayBaseUrl, 'http://127.0.0.1:47810/claude-desktop');
  assert.ok(h.reopened());
});

test('manual connect remains compatible, and refused graceful exit never overwrites Desktop configuration', async t => {
  const paths = [], previous = { APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA };
  for (const mode of [undefined, 'close-apps']) await t.test(mode ?? 'manual', async t => {
    const h = await connectFixture(t, true); paths.push(profilePaths(h.home)[3]);
    await assert.rejects(h.controller('connect', mode), /退出/);
    assert.equal(h.scripts.some(script => script.includes('CloseMainWindow')), mode === 'close-apps');
    await assert.rejects(readFile(profilePaths(h.home)[3]), { code: 'ENOENT' }); assert.equal(h.reopened(), false);
  });
  assert.notEqual(paths[0], paths[1]);
  assert.deepEqual({ APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA }, previous);
});

test('Windows explicit quota action persists only the returned usage cache', async t => {
  const h = await fixture(t); let queried = 0;
  const controller = createWindowsController({ ...h, privateFiles: { directory: async () => {}, check: async () => {} },
    accountStore: { usage: async id => { queried++; return { accountId: id, usage: { summary: 'remaining 50', checkedAt: 'today' } }; } } });
  const result = await controller('accountUsage', 'abc');
  assert.equal(queried, 1); assert.deepEqual((await readObject(join(h.data, 'usage-cache.json'))).abc, result.usage);
});

test('acknowledged stop waits for its service record to disappear while the pipe is closing', async t => {
  const h = await fixture(t), record = join(h.data, 'service.json');
  await atomicWrite(record, JSON.stringify({ pid: 123, pipe: 'isolated-test-pipe', token: 'fixture-capability' }));
  let acknowledged = false, removed = false, removal = Promise.resolve();
  const controller = createWindowsController({ ...h, privateFiles: { directory: async () => {}, check: async () => {} },
    run: async () => { throw new Error('stop must not invoke subprocesses'); },
    request: async () => { throw new Error('stop must not query inference'); },
    service: async (path, action) => {
      assert.equal(path, record);
      if (action === 'stop') {
        acknowledged = true;
        removal = new Promise((resolve, reject) => setTimeout(() => unlink(record).then(() => { removed = true; resolve(); }, reject), 50));
        return { state: 'stopping', pid: 123 };
      }
      if (acknowledged) throw new Error('后台控制连接中断。');
      return { state: 'ready', pid: 123 };
    }
  });
  try {
    const result = await controller('stop');
    assert.equal(result.message, '桥接已停止。');
    assert.equal(acknowledged, true); assert.equal(removed, true, 'stop may succeed only after the owned record is removed');
    await assert.rejects(readFile(record), { code: 'ENOENT' });
  } finally { await removal; }
});

test('stop waits for the supervisor record even when its worker PID has already cleared', async t => {
  const h = await fixture(t), record = join(h.data, 'service.json');
  await atomicWrite(record, JSON.stringify({ pid: 123, supervisorPid: 456 }));
  let removed = false, removal = Promise.resolve();
  const controller = createWindowsController({ ...h, privateFiles: { directory: async () => {}, check: async () => {} },
    service: async (path, action) => {
      if (action === 'status') return { state: 'ready', pid: 123, supervisorPid: 456 };
      await atomicWrite(record, JSON.stringify({ pid: null, supervisorPid: 456 }));
      removal = new Promise((resolve, reject) => setTimeout(() => unlink(record).then(() => { removed = true; resolve(); }, reject), 50));
      return { state: 'stopping', pid: null, supervisorPid: 456 };
    }
  });
  try { await controller('stop'); assert.equal(removed, true); }
  finally { await removal; }
});

test('stop recognizes a replacement capability without deleting or waiting on its new owner', async t => {
  const h = await fixture(t), record = join(h.data, 'service.json');
  await atomicWrite(record, JSON.stringify({ pid: 123, supervisorPid: 456, token: 'old-capability' }));
  let reads = 0;
  const controller = createWindowsController({ ...h, privateFiles: { directory: async () => {}, check: async () => {} },
    service: async (path, action) => {
      if (action === 'status') { if (++reads > 1) throw new Error('must not control the replacement'); return { state: 'ready', pid: 123, supervisorPid: 456 }; }
      await atomicWrite(record, JSON.stringify({ pid: 789, supervisorPid: 456, token: 'new-capability' }));
      return { state: 'stopping', pid: 123, supervisorPid: 456 };
    }
  });
  const stopped = controller('stop');
  const result = await Promise.race([stopped, new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('waited on the replacement')), 750); timer.unref(); })]);
  assert.equal(result.message, '桥接已停止。'); assert.equal(JSON.parse(await readFile(record)).token, 'new-capability');
});

test('start returns once its supervisor is reachable while worker startup continues', async t => {
  const h = await fixture(t); await atomicWrite(join(h.data, 'config.json'), JSON.stringify({ apiKey: 'fixture', perAccountAuth: true, activeAccount: 'a'.repeat(24) }));
  h.env.KB_KIRO_COMMAND = 'mock-cli';
  let checks = 0, spawned;
  const controller = createWindowsController({ ...h, privateFiles: { directory: async () => {}, check: async () => {} },
    environment: async () => { throw new Error('start must leave environment preparation to the worker'); }, request: async () => ({ ok: false }),
    service: async () => { checks++; if (checks === 1) return null; if (checks > 2) throw new Error('start must not wait for worker readiness'); return { state: 'starting', pid: 123, supervisorPid: 456 }; },
    spawnProcess: (command, args, options) => { spawned = { args, options }; const child = new EventEmitter(); child.unref = () => {}; queueMicrotask(() => child.emit('spawn')); return child; }
  });
  assert.equal((await controller('start')).message, '桥接正在启动。');
  assert.equal(spawned.options.env.KB_DATA_DIR, h.data);
});

test('internal ready-wait retains update startup verification', async t => {
  const h = await fixture(t); let checks = 0;
  const controller = createWindowsController({ ...h, privateFiles: { directory: async () => {}, check: async () => {} },
    service: async () => ({ state: ++checks < 3 ? 'starting' : 'ready', pid: 123, supervisorPid: 456 }),
    environment: async () => { throw new Error('existing supervisor must not spawn again'); }
  });
  assert.equal((await controller('start', true)).message, '桥接已启动。'); assert.equal(checks, 3);
});

test('failed update stops the still-live candidate supervisor before restoring and launching the old runtime', async t => {
  const h = await fixture(t), bundle = join(h.root, 'runtime/kiro');
  await mkdir(bundle, { recursive: true }); await writeFile(join(bundle, 'kiro-cli-chat.exe'), 'fixture');
  await atomicWrite(join(bundle, 'version.json'), JSON.stringify({ version: '2.34.2' }));
  await atomicWrite(join(h.data, 'config.json'), JSON.stringify({ apiKey: 'fixture', perAccountAuth: true, activeAccount: 'a'.repeat(24) }));
  const candidate = { version: '2.35.0', directory: 'install-ABC', executable: 'kiro-cli-chat.exe' };
  await atomicWrite(join(h.data, 'kiro-cli', candidate.directory, candidate.executable), 'fixture');
  const events = []; let current = '2.34.2', owner = true, failed = false;
  const controller = createWindowsController({ ...h, privateFiles: { directory: async () => {}, check: async () => {} },
    environment: async () => ({ KB_BUNDLED_KIRO: join(bundle, 'kiro-cli-chat.exe') }),
    request: async () => ({ ok: false }), prepareUpdate: async () => candidate,
    service: async (_path, action) => {
      if (action === 'stop') { events.push(`stop ${current}`); owner = false; await unlink(join(h.data, 'service.json')); return { state: 'stopping', pid: 123, supervisorPid: 456 }; }
      if (!owner) return null;
      if (current === candidate.version && !failed) { failed = true; throw new Error('simulated readiness timeout with a surviving supervisor'); }
      return { state: 'ready', pid: 123, supervisorPid: 456 };
    },
    spawnProcess: () => {
      const child = new EventEmitter(); child.unref = () => {};
      queueMicrotask(async () => { current = (await readRuntimeSelection(h.data))?.version ?? '2.34.2'; events.push(`start ${current}`); owner = true;
        await atomicWrite(join(h.data, 'service.json'), JSON.stringify({ pid: 123, supervisorPid: 456 })); child.emit('spawn'); }); return child;
    }
  });
  await atomicWrite(join(h.data, 'service.json'), JSON.stringify({ pid: 123, supervisorPid: 456 }));
  await assert.rejects(controller('updateKiro'), /新版未能启动，已恢复原 Kiro 版本/);
  assert.deepEqual(events, ['stop 2.34.2', 'start 2.35.0', 'stop 2.35.0', 'start 2.34.2']);
  assert.equal(current, '2.34.2'); assert.equal(owner, true);
});

test('service client uses a private capability and never terminates an unrelated PID', async t => {
  const h = await fixture(t), socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\kb-test-${process.pid}-${Date.now()}` : join(h.root, 'service.sock');
  const received = [];
  const server = createServer(socket => { socket.once('data', data => { const body = JSON.parse(data); received.push(body); socket.end(JSON.stringify({ ok: body.token === 'private-capability', data: { state: 'ready', pid: 123 } }) + '\n'); }); });
  await new Promise(resolve => server.listen(socketPath, resolve)); t.after(() => server.close());
  const record = join(h.root, 'service.json'); await atomicWrite(record, JSON.stringify({ pipe: socketPath, token: 'private-capability', pid: 123 }));
  assert.deepEqual(await serviceCommand(record, 'status'), { state: 'ready', pid: 123 });
  assert.deepEqual(received, [{ token: 'private-capability', action: 'status' }]);
  await atomicWrite(record, JSON.stringify({ pipe: socketPath, token: 'wrong', pid: 123 }));
  await assert.rejects(serviceCommand(record, 'stop'), /拒绝/);
});

test('Windows update selection keeps the full runtime tree and rejects traversal', async t => {
  const h = await fixture(t), directory = join(h.data, 'kiro-cli/install-ABC'); await mkdir(join(directory, 'bin'), { recursive: true });
  await writeFile(join(directory, 'bin/kiro-cli-chat.exe'), 'test');
  const selection = join(h.data, 'kiro-cli/current.json');
  await atomicWrite(selection, JSON.stringify({ version: '2.34.2', directory: 'install-ABC', executable: 'bin/kiro-cli-chat.exe' }));
  const result = await kiroRuntime(h.data, { KB_BUNDLED_KIRO: 'unused' });
  assert.equal(result.command, join(directory, 'bin/kiro-cli-chat.exe'));
  await atomicWrite(selection, JSON.stringify({ version: '2.34.2', directory: 'install-ABC', executable: '../../foreign.exe' }));
  await assert.rejects(kiroRuntime(h.data, { KB_BUNDLED_KIRO: 'unused' }), /路径无效/);
});

test('Windows first install works without a bundled CLI or active account and leaves services alone', async t => {
  const h = await fixture(t);
  const controller = createWindowsController({ ...h, privateFiles: { directory: async () => {}, check: async () => {} },
    request: async () => ({ ok: false }), service: async (_file, action) => { assert.equal(action, 'status'); return null; },
    run: async command => { assert.equal(command, 'reg.exe'); return { stdout: '' }; },
    prepareUpdate: async ({ dataDir, currentVersion, env }) => {
      assert.equal(currentVersion, undefined); assert.equal(env.KIRO_NO_AUTO_UPDATE, '1');
      await atomicWrite(join(dataDir, 'kiro-cli/install-new/bin/kiro-cli.exe'), 'fixture');
      return { version: '4.2.0', directory: 'install-new', executable: 'bin/kiro-cli.exe' };
    }
  });
  assert.equal((await controller('runtime')).kiroMissing, true);
  await assert.rejects(controller('start'), /安装 Kiro/);
  assert.match((await controller('updateKiro')).message, /已安装/);
  const status = await controller('runtime');
  assert.equal(status.kiroVersion, '4.2.0'); assert.equal(status.kiroMissing, false);
  assert.equal((await readObject(join(h.data, 'config.json'))).activeAccount, undefined);
});

test('Windows refuses to replace a CLI during login or when an external CLI fails verification at start', async t => {
  const h = await fixture(t);
  await atomicWrite(join(h.data, 'config.json'), JSON.stringify({ apiKey: 'fixture', perAccountAuth: true, activeAccount: 'a'.repeat(24) }));
  h.env.Path = h.root;
  await writeFile(join(h.root, 'kiro-cli.exe'), 'fixture', { mode: 0o700 });
  const controller = createWindowsController({ ...h, privateFiles: { directory: async () => {}, check: async () => {} },
    request: async () => ({ ok: false }), service: async () => null,
    spawnProcess: () => assert.fail('must not start the supervisor'),
    run: async command => { assert.equal(command, 'powershell.exe'); return { stdout: '{"status":"NotSigned"}' }; },
    prepareUpdate: async () => assert.fail('must not download while login is pending')
  });
  assert.equal((await controller('runtime')).kiroMissing, false);
  await assert.rejects(controller('start'), /签名/);
  await atomicWrite(join(h.data, 'accounts.json'), JSON.stringify({ pending: { kind: 'login' } }));
  await assert.rejects(controller('updateKiro'), /账号操作/);
});
