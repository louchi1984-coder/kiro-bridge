import { resolve } from 'node:path';
import { windowsEnvironment } from './environment.js';
import { loadConfig } from '../config.js';
import { loadModels } from '../kiro/models.js';
import { startKiroTransport } from '../kiro/https-transport.js';
import { createApi } from '../api/server.js';
import { startSessionCleanup } from '../conv/session-cleanup.js';
import { log } from '../log.js';
import { proxySettings } from '../kiro/proxy.js';
import { recordStartupFailure } from './startup-error.js';

const root = resolve(process.argv[2]);
let api, transport, managementTransport, cleanup, shutdown, startup;
const began = performance.now(), stagesMs = {};
let stage = 'environment', stageBegan = began, dataDir = process.env.KB_DATA_DIR;
const secrets = Object.entries(process.env).filter(([name]) => /TOKEN|SECRET|PASSWORD|API_?KEY|AUTHORIZATION|COOKIE/i.test(name)).map(([, value]) => value);
function nextStage(next) { const now = performance.now(); stagesMs[stage] = Math.round(now - stageBegan); stage = next; stageBegan = now; }
function stop(code = 0) {
  if (shutdown) return shutdown;
  shutdown = (async () => {
    await startup.catch(() => {}); cleanup?.stop();
    try { await api?.close(); } finally { await Promise.all([transport?.close(), managementTransport?.close()]); }
    process.exit(code);
  })();
  return shutdown;
}
process.on('message', message => { if (message?.action === 'stop') void stop(); });
process.on('disconnect', () => { void stop(); });
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { void stop(); });

startup = (async () => {
  log('startup_begin', { pid: process.pid });
  const env = await windowsEnvironment(root); dataDir = env.KB_DATA_DIR;
  nextStage('config'); const config = await loadConfig(env); dataDir = config.dataDir; secrets.push(config.apiKey);
  if (env.KB_KIRO_VERSION && !config.kiroRuntime.managed) config.kiroRuntime.version = env.KB_KIRO_VERSION;
  // Derived startup values must not become a permanent explicit proxy override.
  config.resolveProxy = () => proxySettings(process.env);
  const reloadCatalog = () => loadModels(config.command, config.kiroEnv, { dataDir: config.dataDir, resolveProxy: config.resolveProxy, accountDirectory: config.accountDirectory });
  nextStage('models'); const catalog = await reloadCatalog();
  nextStage('transport');
  transport = await startKiroTransport({ env: config.kiroEnv, resolveProxy: config.resolveProxy }); config.krsEndpoint = transport.endpoint;
  managementTransport = await startKiroTransport({ service: 'management', env: config.kiroEnv, resolveProxy: config.resolveProxy }); config.cpsEndpoint = managementTransport.endpoint;
  nextStage('listen');
  api = createApi({ config, catalog, reloadCatalog });
  await new Promise((resolve, reject) => { api.server.once('error', reject); api.server.listen(config.port, '127.0.0.1', resolve); });
  cleanup = startSessionCleanup({ config, manager: api.manager, kiroHome: config.kiroEnv.KIRO_HOME });
  if (process.connected) process.send({ state: 'ready' }, () => {});
  stagesMs[stage] = Math.round(performance.now() - stageBegan);
  log('listening', { address: `http://127.0.0.1:${config.port}`, platform: 'win32', kiroVersion: config.kiroRuntime.version,
    pid: process.pid, startupMs: Math.round(performance.now() - began), stagesMs });
})();
startup.catch(async error => {
  const { startupError, ...details } = await recordStartupFailure({ stage, error, dataDir, secrets,
    startupMs: Math.round(performance.now() - began), stageMs: Math.round(performance.now() - stageBegan) });
  log('startup_failed', { ...startupError, ...details, pid: process.pid });
  if (process.connected) await new Promise(done => process.send({ state: 'failed', startupError }, () => done()));
  void stop(1);
});
