import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { access, open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { atomicWrite, readObject, desktopStatus, configureDesktop, configureDesktopProxy } from '../desktop/profiles.js';
import { createAccounts, accountIdentity } from '../desktop/accounts.js';
import { createCredentials } from '../desktop/credentials.js';
import { createAccountHomes } from '../kiro/account-home.js';
import { checkKiroRuntime, readRuntimeSelection, selectKiroRuntime } from '../kiro/runtime.js';
import { readAccountJsonInput, readAccountJsonText, importAccountJson, refreshImportedAccount } from '../desktop/import-account.js';
import { postOidcToken, postSocialToken } from '../desktop/oidc.js';
import { getUsageLimits } from '../desktop/usage-limits.js';
import { createPrivateFiles } from './private-files.js';
import { initializeWindowsData, windowsEnvironment, windowsPaths, windowsRuntime } from './environment.js';
import { serviceCommand } from './service-client.js';
import { prepareWindowsKiro } from './runtime.js';

const exec = promisify(execFile), delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const psQuote = text => "'" + String(text).replaceAll("'", "''") + "'";

export function createWindowsController({ root, home = homedir(), run = exec, request = fetch, env = process.env, spawnProcess = spawn, accountStore, privateFiles = createPrivateFiles(), environment, service = serviceCommand, prepareUpdate = prepareWindowsKiro } = {}) {
  const paths = windowsPaths(root, home, env), baseUrl = 'http://127.0.0.1:47810';
  const call = (command, args, options = {}) => run(command, args, { windowsHide: true, timeout: 20000, maxBuffer: 1024 * 1024, ...options });
  const ps = script => call('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(`$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new(); ${script}`, 'utf16le').toString('base64')]);
  const getEnvironment = environment ?? (() => windowsEnvironment(root, { home, env, run: call }));
  const baseEnvironment = environment ?? (() => windowsEnvironment(root, { home, env, run: call, requireCli: false }));
  const localRuntime = () => windowsRuntime(root, paths.data, env);
  const settings = () => readObject(join(paths.data, 'config.json'));
  async function processRunning(name) {
    const { stdout } = await ps(`if (Get-Process -Name ${psQuote(name)} -ErrorAction SilentlyContinue) { [Console]::Out.Write('running') }`);
    return stdout.trim() === 'running';
  }
  async function bridgeState() {
    const config = await settings();
    try {
      const response = await request(`${baseUrl}/bridge/status`, { headers: { authorization: `Bearer ${config.apiKey}` }, signal: AbortSignal.timeout(1500) });
      if (!response.ok) return null;
      return await response.json();
    } catch { return null; }
  }
  function serviceStatus(bridge, own, desktop, runtime) {
    return { bridge: bridge ? 'ready' : own ? 'starting' : 'stopped', desktop, serviceLoaded: !!own, pid: own?.pid ?? null,
      kiroVersion: runtime.version ?? bridge?.kiroVersion, kiroManaged: runtime.managed, kiroMissing: !!runtime.missing, accountStorage: 'file', maxProcesses: bridge?.maxProcesses ?? null,
      sessions: bridge?.sessions ?? null, active: bridge?.active ?? null, effortControl: bridge?.effortControl === true, baseUrl,
      ...(!bridge && own?.startupError ? { startupError: own.startupError } : {}) };
  }
  async function status() {
    const [bridge, own, desktop, claudeRunning, runtime] = await Promise.all([
      bridgeState(), service(paths.service, 'status'), desktopStatus(home, baseUrl), processRunning('Claude'), localRuntime()
    ]);
    return { ...serviceStatus(bridge, own, desktop, runtime), claudeRunning };
  }
  async function runtimeStatus() {
    const [bridge, own, desktop, runtime] = await Promise.all([bridgeState(), service(paths.service, 'status'), desktopStatus(home, baseUrl), localRuntime()]);
    return serviceStatus(bridge, own, desktop, runtime);
  }
  async function identity() {
    const environment = await getEnvironment();
    try {
      const { stdout } = await call(environment.KB_KIRO_COMMAND, ['whoami', '--format', 'json'], { env: environment });
      const value = JSON.parse(stdout); if (value.account === null) return null;
      const account = accountIdentity(value); if (!account) throw new Error(); return account;
    } catch (error) {
      let loggedOut; try { loggedOut = JSON.parse(error.stdout).account === null; } catch {}
      if (loggedOut) return null;
      throw new Error('无法确认 Kiro 登录，请检查代理或重新登录。');
    }
  }
  async function waitForService(waitReady) {
    for (let n = 0; n < 80; n++) {
      await delay(250); const own = await service(paths.service, 'status');
      if (own && (!waitReady || own.state === 'ready')) return { message: own.state === 'ready' ? '桥接已启动。' : '桥接正在启动。' };
    }
    throw new Error('桥接尚未就绪，请查看日志确认账号、代理及 Kiro 运行时。');
  }
  async function start(waitReady = false) {
    const own = await service(paths.service, 'status');
    if (own) return waitReady && own.state !== 'ready' ? waitForService(true) : { message: own.state === 'ready' ? '桥接已在运行。' : '桥接正在启动。' };
    if (await bridgeState()) throw new Error('47810 已有其他服务，未启动或终止它。');
    if ((await readObject(join(paths.data, 'accounts.json'))).pending) throw new Error('请先完成或恢复账号操作。');
    const runtime = await localRuntime();
    if (runtime.missing) throw new Error('请先安装 Kiro CLI。');
    const config = await settings();
    if (config.perAccountAuth && !config.activeAccount) throw new Error('请先添加或导入 Kiro 账号，并选择使用它。');
    if (runtime.external) await checkKiroRuntime(runtime, env, 'win32', call);
    const output = await open(paths.log, 'a');
    try {
      const child = spawnProcess(process.execPath, [join(root, 'src/windows/service.mjs'), root], { cwd: root, env: { ...env, KB_DATA_DIR: paths.data }, detached: true, windowsHide: true, stdio: ['ignore', output.fd, output.fd] });
      await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); }); child.unref();
    } finally { await output.close(); }
    return waitForService(waitReady);
  }
  async function stop() {
    const own = await service(paths.service, 'status');
    if (!own) {
      if (await bridgeState()) throw new Error('47810 不是由此应用启动，未终止其他进程。');
      return { message: '桥接已停止。' };
    }
    const ownedRecord = await readObject(paths.service);
    await service(paths.service, 'stop');
    // The acknowledged service can close its pipe before another status reply.
    for (let n = 0; n < 80; n++) {
      const record = await readObject(paths.service);
      if (record.token !== ownedRecord.token || (record.supervisorPid ?? record.pid) !== (own.supervisorPid ?? own.pid)) return { message: '桥接已停止。' };
      await delay(250);
    }
    throw new Error('服务正在关闭，请稍后刷新。');
  }
  async function suspend() {
    const bridge = await bridgeState(), own = await service(paths.service, 'status');
    if (bridge && !own) throw new Error('47810 由其他进程运行，未修改账号。');
    if (bridge?.active) throw new Error('请在当前任务完成后执行登录或退出账号。');
    if (own) await stop(); return !!own;
  }
  const credentials = createCredentials({ root, dataDir: paths.data, home, storage: async () => 'file', dbPath: async () => join((await getEnvironment()).KIRO_DATA_DIR, 'data.sqlite3') });
  const accounts = accountStore ?? createAccounts({ dataDir: paths.data, credentials,
    accountHomes: createAccountHomes({ root, dataDir: paths.data, environment: getEnvironment, run: call }), identity, suspend, resume: start,
    accountInUse: async id => { const state = await bridgeState(); return (state?.accountActivity?.[id] ?? state?.active ?? 0) > 0; },
    refreshImport: imported => refreshImportedAccount(imported, async (region, body, method) => {
      const options = { env: await baseEnvironment() }; return method === 'social' ? postSocialToken(body, options) : postOidcToken(region, body, options);
    }),
    queryUsage: async snapshot => getUsageLimits(snapshot, { env: await baseEnvironment() }),
    logout: async () => { const e = await getEnvironment(); await call(e.KB_KIRO_COMMAND, ['logout'], { env: e, timeout: 60000 }); },
    login: async () => {
      const e = await getEnvironment();
      await new Promise((resolve, reject) => {
        const child = spawnProcess(e.KB_KIRO_COMMAND, ['login', '--use-device-flow'], { env: e, stdio: 'inherit' });
        child.once('error', () => reject(new Error('无法启动 Kiro 官方登录。')));
        child.once('exit', code => code === 0 ? resolve() : reject(new Error('登录已取消或失败。')));
      });
    },
    launchLogin: async () => {
      const command = `& ${psQuote(process.execPath)} ${psQuote(join(root, 'src/windows/control.mjs'))} accountLogin ${psQuote(root)}`;
      const child = spawnProcess('powershell.exe', ['-NoLogo', '-NoProfile', '-NoExit', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], { detached: true, windowsHide: false, stdio: 'ignore' });
      await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); }); child.unref();
    }
  });
  const actions = {
    status, runtime: runtimeStatus,
    async accounts() { return { ...await accounts.status(), usageByAccount: await readObject(join(paths.data, 'usage-cache.json')) }; },
    async accountUsage(id) {
      const result = await accounts.usage(id), file = join(paths.data, 'usage-cache.json');
      await atomicWrite(file, JSON.stringify({ ...await readObject(file), [id]: result.usage })); return result;
    },
    importAccountText: text => importAccountJson(text, accounts),
    importAccount: async file => importAccountJson(await readAccountJsonText(file), accounts),
    switchAccount: id => accounts.switch(id), removeAccount: id => accounts.remove(id),
    addAccount: async () => { await getEnvironment(); return accounts.add(); }, accountLogin: () => accounts.completeLogin(), recoverAccount: () => accounts.recover(), logoutAccount: () => accounts.logout(),
    start, stop,
    async restart() { await stop(); return start(); },
    async stopAndQuit() { await stop(); return { quit: true, message: '桥接已停止。' }; },
    async connect(argument) {
      if (argument === 'close-apps') await ps(`
$names=@('Claude','cc-switch')
foreach ($item in @(Get-Process -Name $names -ErrorAction SilentlyContinue)) {
  try { if ($item.MainWindowHandle -ne [IntPtr]::Zero) { [void]$item.CloseMainWindow() } } catch { }
}
$deadline=[DateTime]::UtcNow.AddSeconds(10)
while (@(Get-Process -Name $names -ErrorAction SilentlyContinue).Count -gt 0 -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 250 }
`);
      if (await processRunning('cc-switch')) throw new Error('请先退出 CC Switch，再保存接入配置。');
      if (await processRunning('Claude')) throw new Error('请先完全退出 Claude，再点击接入。聊天记录会保留。');
      const config = await settings();
      const response = await request(`${baseUrl}/claude-desktop/v1/models`, { headers: { authorization: `Bearer ${config.apiKey}` }, signal: AbortSignal.timeout(2500) });
      if (!response.ok) throw new Error('请先启动桥接。');
      const catalog = (await response.json()).data;
      if (!Array.isArray(catalog) || !catalog.length || catalog.some(m => !m.inferenceModel)) throw new Error('Desktop 模型列表无效，未修改配置。');
      await configureDesktop({ home, backupRoot: paths.backups, mode: 'bridge', baseUrl: `${baseUrl}/claude-desktop`, apiKey: config.apiKey,
        models: catalog.map(m => m.inferenceModel), proxy: await baseEnvironment() });
      await actions.openClaude(); return { message: '已备份并保存 Claude 接入配置，已请求打开 Claude。' };
    },
    async openClaude() {
      if (!await processRunning('Claude') && await desktopStatus(home, baseUrl) === 'bridge') await configureDesktopProxy({ home, backupRoot: paths.backups, proxy: await baseEnvironment() });
      await ps("Start-Process 'claude://'"); return { message: '已请求打开 Claude Desktop。' };
    },
    async official() {
      if (await processRunning('Claude') || await processRunning('cc-switch')) throw new Error('请先退出 Claude 和 CC Switch。');
      await configureDesktop({ home, backupRoot: paths.backups, mode: 'official' }); return { message: '已恢复 Claude 官方入口。' };
    },
    async updateKiro() {
      if ((await readObject(join(paths.data, 'accounts.json'))).pending) throw new Error('请先完成或恢复账号操作。');
      const current = await localRuntime(), before = await bridgeState();
      if (before?.active) throw new Error('请等当前任务完成后更新 Kiro。');
      const e = await baseEnvironment();
      const currentVersion = current.external ? await checkKiroRuntime(current, e, 'win32', call).then(r => r.version, () => undefined) : current.version;
      const candidate = await prepareUpdate({ dataDir: paths.data, env: e, currentVersion, run: call });
      if (!candidate) return { message: `Kiro CLI ${currentVersion} 已是最新版本。` };
      const own = await service(paths.service, 'status'), state = await bridgeState();
      if (state?.active) throw new Error('新版已准备，请等当前任务完成后再更新。');
      if (state && !own) throw new Error('47810 由外部进程运行，尚未切换 CLI。');
      if ((await readObject(join(paths.data, 'accounts.json'))).pending) throw new Error('账号操作进行中，未替换 Kiro CLI。');
      const previous = await readRuntimeSelection(paths.data);
      if (own) await stop();
      await selectKiroRuntime(paths.data, candidate);
      try { if (own) await start(true); }
      catch { if (own) await stop(); await selectKiroRuntime(paths.data, previous); if (own) await start(true); throw new Error('新版未能启动，已恢复原 Kiro 版本。'); }
      if (!currentVersion) return { message: `Kiro CLI ${candidate.version} 已安装。` };
      return { message: `Kiro CLI 已更新为 ${candidate.version}，自动更新保持关闭。` };
    },
    async openLogs() { await call('explorer.exe', [`/select,${paths.log}`]); return { message: '已定位日志文件。' }; }
  };
  return async (action, argument) => {
    if (!Object.hasOwn(actions, action)) throw new Error('不支持的操作。');
    if (['accounts', 'runtime', 'status'].includes(action)) {
      try { await access(join(paths.data, 'config.json')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; await initializeWindowsData(root, { home, env, privateFiles }); }
    } else await initializeWindowsData(root, { home, env, privateFiles });
    return actions[action](argument);
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.platform !== 'win32') throw new Error('此入口仅用于 Windows；macOS 请使用现有 App。');
    const action = process.argv[2] ?? 'status', root = resolve(process.argv[3] ?? '.');
    const argument = action === 'importAccountText' ? await readAccountJsonInput(process.stdin) : process.argv[4];
    const data = await createWindowsController({ root })(action, argument);
    console.log(JSON.stringify({ ok: true, data }));
  } catch (error) {
    console.log(JSON.stringify({ ok: false, error: error.cmd ? '操作未完成，请检查 Windows 本地日志。' : error.message })); process.exitCode = 1;
  }
}
