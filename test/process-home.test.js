import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, realpath, stat, rm, readdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createProcessHome } from '../src/kiro/process-home.js';
import { createAgent } from '../src/kiro/agent-files.js';
import { kiroAuthEnvironment } from '../src/kiro/auth-home.js';

test('authentication HOME migration preserves the native history path across process restarts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kb-auth-history-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = join(root, 'original/.kiro/sessions');
  await mkdir(join(original, 'cli'), { recursive: true });
  await writeFile(join(original, 'cli/saved.json'), '{"history":"preserved"}');
  const env = kiroAuthEnvironment(root, { isolatedKiroAuth: true }, { HOME: join(root, 'original') });
  await mkdir(env.KIRO_HOME, { recursive: true });
  await symlink(original, join(env.KIRO_HOME, 'sessions'));
  for (let i = 0; i < 2; i++) {
    const processHome = await createProcessHome(root, env);
    assert.equal(await realpath(join(processHome.path, 'sessions')), await realpath(original));
    assert.equal(await readFile(join(processHome.path, 'sessions/cli/saved.json'), 'utf8'), '{"history":"preserved"}');
    await processHome.remove();
  }
});

test('per-process home excludes user instructions and settings but preserves native sessions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kb-home-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'original');
  for (const name of ['settings', 'skills', 'agents', 'steering', 'hooks', 'prompts']) await mkdir(join(source, name), { recursive: true });
  const settings = JSON.stringify({ 'chat.modelDefaults': { test: { temperature: 0.5 } }, other: true });
  await writeFile(join(source, 'settings/cli.json'), settings);
  await writeFile(join(source, 'settings/mcp.json'), '{"mcpServers":{"unexpected":{}}}');
  const a = await createProcessHome(root, { KIRO_HOME: source });
  const b = await createProcessHome(root, { KIRO_HOME: source });
  assert.notEqual(a.path, b.path);
  assert.equal((await stat(a.path)).mode & 0o777, 0o700);
  assert.equal((await stat(join(a.path, 'settings/cli.json'))).mode & 0o777, 0o600);
  await writeFile(join(a.path, 'settings/cli.json'), '{}');
  assert.deepEqual(JSON.parse(await readFile(join(b.path, 'settings/cli.json'), 'utf8')), { 'chat.disableInheritingDefaultResources': true });
  assert.equal(await readFile(join(source, 'settings/cli.json'), 'utf8'), settings);
  assert.deepEqual((await readdir(a.path)).sort(), ['sessions', 'settings']);
  assert.deepEqual(await readdir(join(a.path, 'settings')), ['cli.json']);
  assert.equal(await realpath(join(a.path, 'sessions')), await realpath(join(source, 'sessions')));
  await writeFile(join(a.path, 'sessions/saved.json'), '{"history":true}');
  await a.remove(); await b.remove();
  assert.equal(await readFile(join(source, 'sessions/saved.json'), 'utf8'), '{"history":true}');
});
test('isolated agent retains only supplied tools and optional native web search', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kb-agent-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const webSearch of [false, true]) {
    const agent = await createAgent(root, String(webSearch), 'http://127.0.0.1:1234/mcp', { webSearch });
    const config = JSON.parse(await readFile(agent.path, 'utf8'));
    assert.deepEqual(config.resources, []); assert.equal(config.includeMcpJson, false);
    assert.deepEqual(config.tools, webSearch ? ['@cc', 'web_search'] : ['@cc']);
    assert.deepEqual(config.allowedTools, ['@cc']);
    assert.deepEqual(Object.keys(config.mcpServers), ['cc']);
  }
});

test('KRS and CPS transports are scoped to the process home without changing saved settings or authentication', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kb-transport-home-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'original'); await mkdir(join(source, 'settings'), { recursive: true });
  await writeFile(join(source, 'settings/cli.json'), '{"unchanged":true}');
  const endpoint = { endpoint: 'http://127.0.0.1:1234/kiro-private', region: 'us-east-1' };
  const cpsEndpoint = { endpoint: 'http://127.0.0.1:1235/kiro-management-private', region: 'us-east-1' };
  const env = { KIRO_HOME: source, HOME: join(root, 'auth-home'), USERPROFILE: join(root, 'auth-profile'), KIRO_DATA_DIR: join(root, 'auth-data') };
  const before = { ...env };
  const home = await createProcessHome(root, env, { krsEndpoint: endpoint, cpsEndpoint });
  assert.notEqual(home.path, source);
  assert.deepEqual(JSON.parse(await readFile(join(home.path, 'settings/cli.json'), 'utf8')), { 'chat.disableInheritingDefaultResources': true, 'api.krs.service': endpoint, 'api.cps.service': cpsEndpoint });
  assert.deepEqual(env, before);
  assert.equal(await readFile(join(source, 'settings/cli.json'), 'utf8'), '{"unchanged":true}');
  assert.equal(await realpath(join(home.path, 'sessions')), await realpath(join(source, 'sessions')));
  await home.remove();
});
