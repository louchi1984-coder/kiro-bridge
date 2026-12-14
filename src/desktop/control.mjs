import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { access, readFile, writeFile, mkdir, chmod } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { configureDesktop, configureDesktopProxy, desktopStatus, readObject } from './profiles.js';
import { createCredentials } from './credentials.js';
import { createAccounts, accountIdentity } from './accounts.js';
import { readAccountJsonText, importAccountJson, readAccountJsonInput, refreshImportedAccount } from './import-account.js';
import { postOidcToken, postSocialToken } from './oidc.js';
import { getUsageLimits } from './usage-limits.js';
import { checkKiroRuntime, kiroRuntime, prepareKiroUpdate, readRuntimeSelection, selectKiroRuntime } from '../kiro/runtime.js';
import { kiroAuthEnvironment } from '../kiro/auth-home.js';
import { createAccountHomes } from '../kiro/account-home.js';
import { proxySettings } from '../kiro/proxy.js';

const exec = promisify(execFile);
const label = 'com.kirobridge';
// The macOS launcher can read a separate Keychain login. Account operations must
// use the chat engine, whose SQLite credentials are captured/restored by Bridge.
const authCommand = 'kiro-cli-chat';
export function createController({ root, home = homedir(), run = exec, request = fetch, uid = process.getuid(), accountStore, prepareUpdate = prepareKiroUpdate }) {
  const data = join(root, 'work/data'), backupRoot = join(root, 'work/desktop-config-backups');
  const plist = join(home, 'Library/LaunchAgents', `${label}.plist`), target = `gui/${uid}/${label}`;
  const baseUrl = 'http://127.0.0.1:47810';
  const call = (command, args, options = {}) => run(command, args, { timeout: 15000, maxBuffer: 1024 * 1024, ...options });
  async function authEnvironment(env) {
    const config = await readObject(join(data, 'config.json'));
    const pending = config.perAccountAuth ? (await readObject(join(data, 'accounts.json'))).pending?.homeId : undefined;
    return kiroAuthEnvironment(data, config, env, pending);
  }
  async function baseEnvironment(allowUnconfigured = false) {
    let settings;
    try { settings = JSON.parse((await call('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist])).stdout) ?? {}; }
    catch {
      const absent = allowUnconfigured && await access(plist).then(() => false, error => error.code === 'ENOENT');
      if (!absent) throw new Error('未找到可用的 Kiro Bridge launchd 配置。请先配置后台服务。');
      // A fresh user can install the dependency before setting up launchd.
      settings = null;
    }
    if (settings !== null && (settings.Label !== label || resolve(settings.WorkingDirectory ?? '/') !== resolve(root) || Number(settings.EnvironmentVariables?.KB_PORT) !== 47810 || resolve(settings.EnvironmentVariables?.KB_DATA_DIR ?? '/') !== data)) throw new Error('后台服务与此项目不匹配，未执行操作。');
    const base = { ...process.env, ...settings?.EnvironmentVariables, HOME: home, KB_DATA_DIR: data };
    return { ...base, ...await proxySettings(base, { run: call }), KIRO_NO_AUTO_UPDATE: '1' };
  }
  async function environment() {
    const env = await baseEnvironment();
    const runtime = await checkKiroRuntime(await kiroRuntime(data, env), env, 'darwin', call);
    return authEnvironment({ ...env, KB_KIRO_COMMAND: runtime.command });
  }
  async function running(app) {
    try { await call('/usr/bin/pgrep', ['-x', app]); return true; }
    catch (error) { if (error.code === 1) return false; throw new Error(`无法检查 ${app} 状态`); }
  }
  async function loginStatus(env) {
    try {
      const { stdout } = await call(env.KB_KIRO_COMMAND ?? authCommand, ['whoami'], { env });
      if (/^\s*Logged in\b/i.test(stdout)) return 'logged_in';
      if (/Not logged in/i.test(stdout)) return 'logged_out';
      return 'unknown';
    } catch (error) { return error.code === 'ENOENT' ? 'missing' : 'unknown'; }
  }
  async function bridgeState() {
    const config = await readObject(join(data, 'config.json'));
    if (!config.apiKey) return { healthy: false };
    try {
      const response = await request(`${baseUrl}/v1/models`, { headers: { authorization: `Bearer ${config.apiKey}` }, signal: AbortSignal.timeout(2500) });
      if (!response.ok || !Array.isArray((await response.json()).data)) return { healthy: false };
      let runtime = {};
      try {
        const status = await request(`${baseUrl}/bridge/status`, { headers: { authorization: `Bearer ${config.apiKey}` }, signal: AbortSignal.timeout(1500) });
        if (status.ok) { const body = await status.json(); runtime = { kiroVersion: body.kiroVersion, maxProcesses: body.maxProcesses, sessions: body.sessions, active: body.active, accountActivity: body.accountActivity, effortControl: body.effortControl === true }; }
      } catch {}
      return { healthy: true, ...runtime };
    } catch { return { healthy: false }; }
  }
  async function status(checkLogin = true, allowUnconfigured = false) {
    const env = await baseEnvironment(allowUnconfigured);
    let runtime = await kiroRuntime(data, env);
    if (checkLogin) runtime = await checkKiroRuntime(runtime, env, 'darwin', call);
    const login = checkLogin ? loginStatus(await authEnvironment({ ...env, KB_KIRO_COMMAND: runtime.command })) : undefined;
    const [account, bridge, desktop, claudeRunning] = await Promise.all([login, bridgeState(), desktopStatus(home, baseUrl), running('Claude')]);
    let serviceLoaded = false, pid = null;
    try { const { stdout } = await call('/bin/launchctl', ['print', target]); serviceLoaded = true; pid = Number(stdout.match(/\bpid = (\d+)/)?.[1]) || null; } catch {}
    return { account, kiroVersion: runtime.version ?? bridge.kiroVersion, kiroManaged: runtime.managed, kiroMissing: !!runtime.missing, accountStorage: (await readObject(join(data, 'config.json'))).accountStorage ?? 'keychain', bridge: bridge.healthy ? 'ready' : serviceLoaded ? 'starting' : 'stopped', serviceLoaded, pid, desktop, claudeRunning, baseUrl, effortControl: bridge.effortControl === true, maxProcesses: bridge.maxProcesses ?? null, sessions: bridge.sessions ?? null, active: bridge.active ?? null };
  }
  async function identity() {
    let stdout;
    try { const env = await environment(); ({ stdout } = await call(env.KB_KIRO_COMMAND ?? authCommand, ['whoami', '--format', 'json'], { env })); }
    catch (error) { if (/not logged in/i.test((error.stdout ?? '') + (error.stderr ?? ''))) return null; throw new Error('无法确认 Kiro 账号身份，未修改登录。'); }
    if (/not logged in/i.test(stdout)) return null;
    try { const value = JSON.parse(stdout); const result = accountIdentity(value); if (!result) throw new Error(); return result; }
    catch { if (await loginStatus(await environment()) === 'logged_out') return null; throw new Error('Kiro 未返回可识别的账号身份，未修改登录。'); }
  }
  async function suspendForAccount() {
    const state = await status(false);
    if (state.serviceLoaded && (state.bridge !== 'ready' || state.active !== 0)) throw new Error('桥接仍在处理任务或启动中。请先结束任务，再切换账号。');
    if (!state.serviceLoaded && state.bridge === 'ready') throw new Error('47810 由外部进程占用，请先停止该进程。');
    if (state.serviceLoaded) {
      await call('/bin/launchctl', ['bootout', target]);
      for (let n = 0; n < 40; n++) {
        let alive = false;
        if (state.pid) { try { process.kill(state.pid, 0); alive = true; } catch (error) { if (error.code !== 'ESRCH') throw error; } }
        if (!alive && !(await bridgeState()).healthy) break;
        if (n === 39) throw new Error('桥接尚未停止，未修改账号。');
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    }
    // An external CLI cannot touch Bridge's private authentication database.
    if ((await readObject(join(data, 'config.json'))).isolatedKiroAuth === true) return state.serviceLoaded;
    // Legacy installations still share user-wide credentials.
    try { await call('/usr/bin/pgrep', ['-x', 'kiro-cli|kiro-cli-chat']); }
    catch (error) { if (error.code === 1) return state.serviceLoaded; throw error; }
    throw new Error('请先退出其他 Kiro CLI 进程，再切号。桥接已停止，登录未修改。');
  }
  const accounts = accountStore ?? createAccounts({
    accountHomes: createAccountHomes({ root, dataDir: data, environment, run: call }),
    accountInUse: async id => { const state = await bridgeState(); return state.healthy && (state.accountActivity ? state.accountActivity[id] ?? 0 : state.active ?? 1) > 0; },
    queryUsage: async snapshot => getUsageLimits(snapshot, { env: await baseEnvironment() }),
    dataDir: data, credentials: createCredentials({ root, home,
      authHome: async () => (await authEnvironment({ HOME: home })).HOME,
      storage: async () => (await readObject(join(data, 'config.json'))).accountStorage ?? 'keychain' }), identity,
    refreshImport: imported => refreshImportedAccount(imported, async (region, body, method) => {
      const options = { env: await baseEnvironment() };
      return method === 'social' ? postSocialToken(body, options) : postOidcToken(region, body, options);
    }),
    suspend: suspendForAccount,
    resume: async () => { await call('/bin/launchctl', ['bootstrap', `gui/${uid}`, plist]); },
    logout: async () => { const env = await environment(); await call(env.KB_KIRO_COMMAND ?? authCommand, ['logout'], { env, timeout: 60000 }); },
    login: async () => {
      const env = await environment();
      await new Promise((resolve, reject) => {
        const child = spawn(env.KB_KIRO_COMMAND ?? authCommand, ['login', '--use-device-flow'], { env, stdio: 'inherit' });
        const cancel = () => child.kill('SIGINT');
        for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, cancel);
        const timer = setTimeout(cancel, 10 * 60 * 1000);
        child.once('error', reject);
        child.once('close', code => {
          clearTimeout(timer); for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.off(signal, cancel);
          code === 0 ? resolve() : reject(new Error('登录已取消或失败。'));
        });
      });
    },
    launchLogin: async () => {
      const dir = join(root, 'work/desktop-login'); await mkdir(dir, { recursive: true, mode: 0o700 });
      const quote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
      const file = join(dir, '添加 Kiro 账号.command');
      const env = await environment();
      const managed = env.KB_BUNDLED_KIRO ? `export KB_BUNDLED_KIRO=${quote(env.KB_BUNDLED_KIRO)}\nexport KIRO_NO_AUTO_UPDATE=1\n` : '';
      await writeFile(file, `#!/bin/zsh\n${managed}${quote(process.execPath)} ${quote(join(root, 'src/desktop/control.mjs'))} accountLogin ${quote(root)}\n`, { mode: 0o700 });
      await chmod(file, 0o700); await call('/usr/bin/open', ['-a', 'Terminal', file]);
    }
  });
  async function requireConfig() {
    const path = join(data, 'config.json'), config = await readObject(path);
    if (!config.apiKey) throw new Error('找不到 Bridge 本地密钥，请先完成桥接配置。');
  }
  const actions = {
    status: () => status(false, true),
    runtime: () => status(false, true),
    accounts: () => accounts.status(),
    accountUsage: id => accounts.usage(id),
    saveAccount: () => accounts.save(),
    switchAccount: id => accounts.switch(id),
    addAccount: async () => { await environment(); return accounts.add(); },
    importAccount: async path => importAccountJson(await readAccountJsonText(path), accounts),
    importAccountText: text => importAccountJson(text, accounts),
    accountLogin: () => accounts.completeLogin(),
    recoverAccount: () => accounts.recover(),
    logoutAccount: () => accounts.logout(),
    removeAccount: id => accounts.remove(id),
    async updateKiro() {
      const base = await baseEnvironment(true), runtime = await kiroRuntime(data, base);
      const env = await authEnvironment(base);
      if ((await readObject(join(data, 'accounts.json'))).pending) throw new Error('请先完成或恢复账号操作。');
      const before = await status(false, true);
      if (before.serviceLoaded) await baseEnvironment();
      if (before.serviceLoaded && (before.bridge !== 'ready' || before.active !== 0)) throw new Error('请在当前任务完成后更新 Kiro CLI，避免中断任务。');
      const currentVersion = runtime.external ? await checkKiroRuntime(runtime, env, 'darwin', call).then(r => r.version, () => undefined) : runtime.version;
      const candidate = await prepareUpdate({ dataDir: data, env, currentVersion, run: call });
      if (!candidate) return { message: `Kiro CLI ${currentVersion} 已是最新版本。` };
      const state = await status(false, true);
      if (state.serviceLoaded) await baseEnvironment();
      if ((await readObject(join(data, 'accounts.json'))).pending) throw new Error('账号操作进行中，未替换 Kiro CLI。请完成后再更新。');
      if (state.serviceLoaded && (state.bridge !== 'ready' || state.active !== 0)) throw new Error('新版已下载；当前任务完成后再点击更新，避免中断任务。');
      if (!state.serviceLoaded && state.bridge === 'ready') throw new Error('47810 由外部进程运行，尚未切换 CLI。');
      const previous = await readRuntimeSelection(data);
      await selectKiroRuntime(data, candidate);
      if (state.serviceLoaded) {
        try {
          await call('/bin/launchctl', ['kickstart', '-k', target]);
          let healthy = false;
          for (let n = 0; n < 60; n++) {
            await new Promise(resolve => setTimeout(resolve, 500));
            const bridge = await bridgeState();
            if (bridge.healthy && bridge.kiroVersion === candidate.version) { healthy = true; break; }
          }
          if (!healthy) throw new Error('新版桥接未能启动。');
        } catch {
          await selectKiroRuntime(data, previous);
          try { await call('/bin/launchctl', ['kickstart', '-k', target]); }
          catch { throw new Error('更新失败，已恢复旧版 CLI；请点击启动桥接。'); }
          throw new Error('更新失败，已恢复旧版 CLI 并重新启动桥接。');
        }
      }
      if (!currentVersion) return { message: `Kiro CLI ${candidate.version} 已安装。` };
      return { message: `Kiro CLI 已更新为 ${candidate.version}。自动更新保持关闭。` };
    },
    async stopAndQuit() {
      if ((await readObject(join(data, 'accounts.json'))).pending) throw new Error('请先完成登录或恢复账号操作，再停止服务并退出。');
      const state = await status(false);
      if (state.serviceLoaded) await call('/bin/launchctl', ['bootout', target]);
      else if (state.bridge === 'ready') throw new Error('47810 不是由助手管理的服务，请先停止外部进程。');
      return { message: '桥接已停止。', quit: true };
    },
    async start() {
      if ((await readObject(join(data, 'accounts.json'))).pending) throw new Error('账号操作未完成，请先完成登录或恢复之前登录。');
      const state = await status();
      if (state.account !== 'logged_in') throw new Error('请先完成 Kiro 登录并刷新状态。');
      if (state.serviceLoaded) {
        if (state.bridge === 'ready') return { message: '桥接已在运行。' };
        throw new Error('服务已加载，请刷新查看状态，或使用“重启”。');
      }
      if (state.bridge === 'ready') throw new Error('47810 已有其他桥接进程，请先处理端口占用。');
      await requireConfig(); await call('/bin/launchctl', ['bootstrap', `gui/${uid}`, plist]);
      return { message: '已提交启动；正在等待 Kiro 和代理就绪，请刷新查看状态。' };
    },
    async stop() {
      await baseEnvironment();
      await call('/bin/launchctl', ['bootout', target]);
      return { message: '后台服务已停止，不会自动拉起。再次点击启动即可恢复。' };
    },
    async restart() {
      if ((await readObject(join(data, 'accounts.json'))).pending) throw new Error('账号操作未完成，请先完成登录或恢复之前登录。');
      const env = await environment();
      if (await loginStatus(env) !== 'logged_in') throw new Error('无法确认 Kiro 已登录，未重启。');
      await call('/bin/launchctl', ['print', target]);
      await requireConfig(); await call('/bin/launchctl', ['kickstart', '-k', target]);
      return { message: '已提交重启，请刷新确认连接。' };
    },
    async connect(argument) {
      if (argument === 'close-apps') {
        for (const [processName, appName] of [['Claude', 'Claude'], ['cc-switch', 'CC Switch']]) {
          if (await running(processName)) await call('/usr/bin/osascript', ['-e', `tell application "${appName}" to quit`]);
        }
        for (let n = 0; n < 40; n++) {
          if (!(await running('Claude')) && !(await running('cc-switch'))) break;
          await new Promise(resolve => setTimeout(resolve, 250));
        }
      }
      if (await running('Claude') || await running('cc-switch')) throw new Error('请先完全退出 Claude Desktop 和 CC Switch，再连接。聊天记录会保留。');
      if (!(await bridgeState()).healthy) throw new Error('47810 尚未就绪，请先启动桥接。');
      const config = await readObject(join(data, 'config.json'));
      const desktopUrl = `${baseUrl}/claude-desktop`;
      const response = await request(`${desktopUrl}/v1/models`, { headers: { authorization: `Bearer ${config.apiKey}` }, signal: AbortSignal.timeout(2500) });
      if (!response.ok) throw new Error('Desktop 兼容接口尚未就绪，请重启新版桥接后再连接。');
      const catalog = (await response.json()).data;
      if (!Array.isArray(catalog) || !catalog.length || catalog.some(model => !model.inferenceModel)) throw new Error('Desktop 模型列表无效，未修改配置。');
      await configureDesktop({ home, backupRoot, mode: 'bridge', baseUrl: desktopUrl, apiKey: config.apiKey, models: catalog.map(model => model.inferenceModel), proxy: await baseEnvironment() });
      if (argument === 'close-apps') await call('/usr/bin/open', ['-a', 'Claude']);
      return { message: '接入配置已保存。打开 Claude Desktop 后生效；原配置已备份。' };
    },
    async official() {
      if (await running('Claude') || await running('cc-switch')) throw new Error('请先完全退出 Claude Desktop 和 CC Switch，再切回官方入口。');
      await configureDesktop({ home, backupRoot, mode: 'official' });
      return { message: '已设为 Claude 官方入口。重新打开 Claude Desktop 后生效；桥接仍可单独停止。' };
    },
    async login() {
      const env = await environment();
      if (await loginStatus(env) === 'logged_in') throw new Error('当前账号已登录，无需重新登录。');
      const dir = join(root, 'work/desktop-login'); await mkdir(dir, { recursive: true, mode: 0o700 });
      const file = join(dir, 'Kiro 登录.command');
      const quote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
      const names = ['HOME', 'PATH', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'KIRO_NO_AUTO_UPDATE'];
      const lines = names.filter(name => env[name]).map(name => `export ${name}=${quote(env[name])}`);
      await writeFile(file, '#!/bin/zsh\n' + lines.join('\n') + `\n${env.KB_KIRO_COMMAND === authCommand ? authCommand : quote(env.KB_KIRO_COMMAND)} login\n`, { mode: 0o700 }); await chmod(file, 0o700);
      await call('/usr/bin/open', ['-a', 'Terminal', file]);
      return { message: '已打开官方 CLI 登录窗口。完成浏览器授权后，回到这里刷新状态。' };
    },
    async openClaude() {
      if (!(await running('Claude')) && await desktopStatus(home, baseUrl) === 'bridge') await configureDesktopProxy({ home, backupRoot, proxy: await baseEnvironment() });
      await call('/usr/bin/open', ['-a', 'Claude']); return { message: '已请求打开 Claude Desktop。' };
    },
    async openLogs() { await call('/usr/bin/open', ['-R', join(home, 'Library/Logs/kirobridge.log')]); return { message: '已定位桥接日志文件。' }; }
  };
  return async (action, argument) => { if (!Object.hasOwn(actions, action)) throw new Error('不支持的操作'); return actions[action](argument); };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const controller = createController({ root: resolve(process.argv[3] ?? '.') });
    const action = process.argv[2] ?? 'status';
    const argument = action === 'importAccountText' ? await readAccountJsonInput(process.stdin) : process.argv[4];
    console.log(JSON.stringify({ ok: true, data: await controller(action, argument) }));
  } catch (error) {
    // execFile errors can contain CLI output or credentials; never pass them to the UI.
    console.log(JSON.stringify({ ok: false, error: error.cmd ? '操作未完成，请检查后台服务和本地日志。' : error.message }));
    process.exitCode = 1;
  }
}
