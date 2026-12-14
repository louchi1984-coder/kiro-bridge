import { compatJson } from '../cc-switch/native.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startKiroTransport } from './https-transport.js';
import { accountEnvironment } from './auth-home.js';
export function modelCatalog(raw) {
  const models = raw.models ?? [];
  const data = models.map(m => ({ id: `claude-kiro-${m.model_id.replace(/^claude-/, '')}`, display_name: m.model_name, description: `${m.context_window_tokens} context tokens; ${m.rate_multiplier} credits multiplier`, kiroId: m.model_id }));
  // Desktop profiles require Claude role IDs; keep the existing CLI aliases.
  for (const model of [...data]) {
    if (/^claude-(opus|sonnet|haiku)-/.test(model.kiroId)) data.push({ ...model, id: model.kiroId });
  }
  const desktopModels = [...models].sort((a, b) => a.model_id.localeCompare(b.model_id));
  // Reserve Claude's canonical IDs before CC Switch assigns other model routes.
  const desktopData = compatJson('catalog', desktopModels.map(model => ({ ...model,
    model_id: model.model_id.replace(/^(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)$/, '$1-$2'),
    model_name: typeof model.model_name === 'string' ? model.model_name : model.model_id
  })));
  // The compatibility catalog preserves input order; Kiro still needs its raw IDs.
  for (const [index, model] of desktopData.entries()) model.kiroId = desktopModels[index].model_id;
  return { data, desktopData, defaultModel: raw.default_model ?? 'auto' };
}
export async function loadModels(command = 'kiro-cli-chat', env = process.env, { dataDir = env.KB_DATA_DIR ?? tmpdir(), resolveProxy, accountDirectory, startTransport = startKiroTransport, run = promisify(execFile) } = {}) {
  let home, transport;
  try {
    if (accountDirectory) env = accountEnvironment((await accountDirectory.resolve()).home, env);
    const runtime = join(dataDir, 'runtime');
    await mkdir(runtime, { recursive: true, mode: 0o700 });
    home = await mkdtemp(join(runtime, 'model-list-'));
    await mkdir(join(home, 'settings'), { mode: 0o700 });
    transport = await startTransport({ service: 'management', env, resolveProxy });
    await writeFile(join(home, 'settings/cli.json'), JSON.stringify({ 'api.cps.service': transport.endpoint }), { mode: 0o600 });
    const { stdout } = await run(command, ['chat', '--list-models', '--format', 'json'], { timeout: 30000, env: { ...env, KIRO_HOME: home } });
    return modelCatalog(JSON.parse(stdout));
  } finally {
    try { await transport?.close(); }
    finally { if (home) await rm(home, { recursive: true, force: true }); }
  }
}
