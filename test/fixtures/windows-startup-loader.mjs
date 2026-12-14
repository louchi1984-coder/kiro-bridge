// Substitute only startup dependencies. No CLI, account, network or production data is used.
const failure = `function fail(stage, code = 1) {
  if (process.env.KB_STARTUP_TEST_STAGE !== stage) return;
  const secret = process.env.KB_STARTUP_TEST_SECRET;
  throw Object.assign(new Error('Command failed: fake-cli --api-key=' + secret), {
    cmd: 'fake-cli --api-key=' + secret, code,
    stderr: 'dispatch failure: accessToken=' + secret + '\\nAuthorization: Bearer ' + secret,
    stdout: secret
  });
}`;
const sources = {
  '/src/windows/environment.js': `${failure}
    export async function windowsEnvironment() { fail('environment'); return { ...process.env }; }`,
  '/src/config.js': `${failure}
    export async function loadConfig(env) { fail('config'); return { dataDir: env.KB_DATA_DIR, command: 'fake-cli',
      kiroEnv: {}, apiKey: env.KB_STARTUP_TEST_SECRET, kiroRuntime: { version: 'fixture' } }; }`,
  '/src/kiro/models.js': `${failure}
    export async function loadModels() { fail('models'); return { data: [], desktopData: [] }; }`,
  '/src/kiro/https-transport.js': `${failure}
    export async function startKiroTransport({ service = 'runtime' }) {
      fail('transport'); if (service === 'management') fail('management-transport');
      console.log(JSON.stringify({ event: 'fixture_transport_started', service }));
      return { endpoint: { endpoint: 'http://fixture/' + service, region: 'us-east-1' },
        close: async () => console.log(JSON.stringify({ event: 'fixture_transport_closed', service })) };
    }`,
  '/src/api/server.js': `import { EventEmitter } from 'node:events'; ${failure}
    export function createApi({ config }) {
      if (config.krsEndpoint?.endpoint !== 'http://fixture/runtime' || config.cpsEndpoint?.endpoint !== 'http://fixture/management') throw new Error('Missing native service endpoint');
      const server = new EventEmitter();
      server.listen = (_port, _host, ready) => { fail('listen', 'EADDRINUSE'); ready(); };
      return { server, manager: {}, close: async () => {} }; }`,
  '/src/conv/session-cleanup.js': 'export function startSessionCleanup() { return { stop() {} }; }'
};

export async function load(url, context, next) {
  const key = Object.keys(sources).find(suffix => url.endsWith(suffix));
  return key ? { format: 'module', shortCircuit: true, source: sources[key] } : next(url, context);
}
