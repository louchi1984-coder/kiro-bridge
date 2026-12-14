import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { kiroRuntime, macRelease, prepareKiroUpdate, readRuntimeSelection, selectKiroRuntime, verifyKiroEngine } from '../src/kiro/runtime.js';
import { loadConfig } from '../src/config.js';

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'kb-runtime-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const bundled = join(dataDir, 'app/kiro-cli-chat'); await mkdir(join(dataDir, 'app'));
  await writeFile(bundled, 'bundled');
  await writeFile(join(dataDir, 'app/version.json'), JSON.stringify({ version: '2.28.0' }));
  return { dataDir, bundled, env: { KB_BUNDLED_KIRO: bundled, KB_DATA_DIR: dataDir, PATH: '/nonexistent', HTTPS_PROXY: 'http://127.0.0.1:7892' } };
}
const archive = 'official archive fixture';
const sha256 = createHash('sha256').update(archive).digest('hex');
const manifest = { version: '2.32.0', packages: [{ os: 'macos', fileType: 'dmg', architecture: 'universal', channel: 'stable', download: '2.32.0/Kiro CLI.dmg', sha256 }] };
const zipManifest = { version: '3.5.0', packages: [{ os: 'macos', fileType: 'zip', architecture: 'universal', channel: 'stable', download: '3.5.0/kirocli-universal-darwin.zip', sha256 }] };

test('enabled authentication isolation redirects HOME as well as Kiro directories', async t => {
  const h = await fixture(t);
  const env = { ...h.env, HOME: '/external/home', KIRO_HOME: '/external/kiro', KIRO_DATA_DIR: '/external/data' };
  assert.equal((await loadConfig(env)).kiroEnv.HOME, env.HOME, 'do not migrate existing installations implicitly');
  const path = join(h.dataDir, 'config.json');
  const saved = JSON.parse(await readFile(path, 'utf8'));
  await writeFile(path, JSON.stringify({ ...saved, isolatedKiroAuth: true }));
  const config = await loadConfig(env), home = join(h.dataDir, 'kiro-auth-home');
  assert.equal(config.kiroEnv.HOME, home);
  assert.equal(config.kiroEnv.KIRO_HOME, join(home, '.kiro'));
  assert.equal(config.kiroEnv.KIRO_DATA_DIR, join(home, 'Library/Application Support/kiro-cli'));
  assert.equal(config.kiroEnv.HTTPS_PROXY, env.HTTPS_PROXY);
  assert.equal(env.HOME, '/external/home');
});

test('startup selects bundled or explicitly updated CLI without PATH or network discovery', async t => {
  const h = await fixture(t);
  assert.deepEqual(await kiroRuntime(h.dataDir, { KB_KIRO_COMMAND: '/custom/cli' }), { command: '/custom/cli', managed: false });
  const original = await kiroRuntime(h.dataDir, h.env);
  assert.equal(original.command, h.bundled); assert.equal(original.version, '2.28.0');
  const config = await loadConfig(h.env);
  assert.equal(config.command, h.bundled); assert.equal(config.kiroEnv.KIRO_NO_AUTO_UPDATE, '1');
  await mkdir(join(h.dataDir, 'kiro-cli/install-test'), { recursive: true });
  await writeFile(join(h.dataDir, 'kiro-cli/install-test/kiro-cli-chat'), 'updated');
  await selectKiroRuntime(h.dataDir, { version: '2.32.0', directory: 'install-test' });
  assert.equal((await loadConfig(h.env)).command, join(h.dataDir, 'kiro-cli/install-test/kiro-cli-chat'));
  await selectKiroRuntime(h.dataDir, null);
  assert.equal((await kiroRuntime(h.dataDir, h.env)).command, h.bundled);
});
test('release manifest rejects unexpected download targets and missing integrity', () => {
  assert.equal(macRelease(manifest).version, '2.32.0');
  for (const changes of [{ download: 'https://elsewhere.invalid/Kiro CLI.dmg' }, { sha256: '' }, { channel: 'nightly' }]) {
    assert.throws(() => macRelease({ ...manifest, packages: [{ ...manifest.packages[0], ...changes }] }));
  }
});
test('current official macOS ZIP is recognized without accepting alternate download paths', () => {
  const result = macRelease(zipManifest);
  assert.equal(result.version, '3.5.0'); assert.equal(result.format, 'zip');
  assert.equal(result.url, 'https://desktop-release.q.us-east-1.amazonaws.com/3.5.0/kirocli-universal-darwin.zip');
  for (const changes of [{ download: '3.5.0/../other.zip' }, { download: 'https://elsewhere.invalid/kirocli.zip' }, { sha256: '' }, { architecture: 'x86_64' }]) {
    assert.throws(() => macRelease({ ...zipManifest, packages: [{ ...zipManifest.packages[0], ...changes }] }));
  }
});
async function downloadFixture(t, overrides = {}) {
  const h = await fixture(t), calls = []; let verified = false;
  const selectedManifest = overrides.manifest ?? manifest;
  const run = async (command, args, options) => {
    calls.push({ command, args, env: options.env });
    if (args.at(-1).endsWith('/manifest.json')) return { stdout: JSON.stringify(selectedManifest) };
    if (command.endsWith('/curl')) { await writeFile(args[args.indexOf('--output') + 1], overrides.corrupt ? 'corrupt' : archive); return { stdout: '' }; }
    if (command.endsWith('/unzip') && args[0] === '-Z1') return { stdout: overrides.archiveContents ?? 'kirocli/\nkirocli/bin/\nkirocli/bin/kiro-cli\n' };
    if (command.endsWith('/unzip') && args[0] === '-j') { await writeFile(join(args.at(-1), 'kiro-cli'), 'downloaded'); return { stdout: '' }; }
    if (args[0] === 'attach') {
      const mount = args[args.indexOf('-mountpoint') + 1];
      const path = join(mount, 'Kiro CLI.app/Contents/MacOS'); await mkdir(path, { recursive: true });
      await writeFile(join(path, 'kiro-cli-chat'), 'downloaded');
    }
    return { stdout: '' };
  };
  const verify = async (binary, version, env) => {
    assert.equal(await readFile(binary, 'utf8'), 'downloaded');
    assert.ok(env.HOME.startsWith(join(h.dataDir, 'kiro-cli/download-'))); assert.equal(env.KIRO_API_KEY, undefined);
    assert.equal(version, selectedManifest.version); assert.equal(env.KIRO_NO_AUTO_UPDATE, '1');
    if (overrides.incompatible) throw new Error('incompatible ACP');
    verified = true;
  };
  return { ...h, calls, verify, run, verified: () => verified };
}
test('ZIP update extracts exactly one official executable before selection', async t => {
  const h = await downloadFixture(t, { manifest: zipManifest });
  const candidate = await prepareKiroUpdate({ ...h, currentVersion: '2.34.0' });
  assert.equal(candidate.version, '3.5.0'); assert.equal(candidate.executable, 'kiro-cli');
  assert.equal(h.verified(), true); assert.equal(await readRuntimeSelection(h.dataDir), null);
  await selectKiroRuntime(h.dataDir, candidate);
  assert.equal((await kiroRuntime(h.dataDir, h.env)).command, join(h.dataDir, 'kiro-cli', candidate.directory, 'kiro-cli'));
});
test('ZIP updates reject missing, duplicate and corrupt executables without selection', async t => {
  for (const overrides of [{ archiveContents: 'elsewhere/kiro-cli\n' }, { archiveContents: 'kirocli/bin/kiro-cli\nkirocli/bin/kiro-cli\n' }, { corrupt: true }]) {
    const h = await downloadFixture(t, { ...overrides, manifest: zipManifest });
    await assert.rejects(prepareKiroUpdate({ ...h, currentVersion: '2.34.0' }));
    assert.equal(await readRuntimeSelection(h.dataDir), null);
    assert.equal(h.verified(), false);
  }
});
test('manual update verifies before selection and retains the bundled copy', async t => {
  const h = await downloadFixture(t);
  const candidate = await prepareKiroUpdate({ ...h, currentVersion: '2.28.0' });
  assert.equal(candidate.version, '2.32.0'); assert.equal(h.verified(), true);
  assert.equal(await readRuntimeSelection(h.dataDir), null);
  assert.equal((await kiroRuntime(h.dataDir, h.env)).command, h.bundled);
  assert.ok(h.calls.every(call => call.env.HTTPS_PROXY === h.env.HTTPS_PROXY));
  assert.equal(h.calls.filter(call => call.args[0] === 'detach').length, 1);
  await selectKiroRuntime(h.dataDir, candidate);
  assert.equal((await kiroRuntime(h.dataDir, h.env)).version, '2.32.0');
  assert.equal(await readFile(h.bundled, 'utf8'), 'bundled');
});
test('failed downloads and incompatible engines never replace the selected CLI', async t => {
  for (const overrides of [{ corrupt: true }, { incompatible: true }]) {
    const h = await downloadFixture(t, overrides);
    await assert.rejects(prepareKiroUpdate({ ...h, currentVersion: '2.28.0' }));
    assert.equal(await readRuntimeSelection(h.dataDir), null);
    assert.equal((await kiroRuntime(h.dataDir, h.env)).version, '2.28.0');
    assert.deepEqual(await readdir(join(h.dataDir, 'kiro-cli')), []);
  }
});
test('manual check does not download or downgrade an equal/newer local version', async t => {
  for (const currentVersion of ['2.32.0', '2.33.0']) {
    const h = await downloadFixture(t);
    assert.equal(await prepareKiroUpdate({ ...h, currentVersion }), null);
    assert.equal(h.calls.length, 1); assert.equal(h.verified(), false);
  }
});

test('engine verification accepts both official version names and rejects a different release', async t => {
  const h = await fixture(t), binary = join(h.dataDir, 'engine');
  await writeFile(binary, `#!${process.execPath}\nimport readline from 'node:readline';\nfor await (const line of readline.createInterface({ input: process.stdin })) { const msg = JSON.parse(line); console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })); }\n`);
  await chmod(binary, 0o755);
  for (const stdout of ['kiro-cli-chat 2.34.0\n', 'kiro-cli 2.34.0\n', 'kiro-cli 2.33.0\n', 'unexpected 2.34.0\n']) {
    const run = async (command, args) => args[0] === '--version' ? { stdout } : { stderr: 'TeamIdentifier=94KV3E626L' };
    if (stdout.startsWith('kiro-cli') && stdout.includes('2.34.0')) await verifyKiroEngine(binary, '2.34.0', process.env, run);
    else await assert.rejects(verifyKiroEngine(binary, '2.34.0', process.env, run), /版本校验失败/);
  }
});

test('first macOS download verifies the ZIP and can be selected without a bundle', async t => {
  const h = await downloadFixture(t, { manifest: zipManifest });
  const candidate = await prepareKiroUpdate(h);
  assert.ok(h.verified());
  await selectKiroRuntime(h.dataDir, candidate);
  const runtime = await kiroRuntime(h.dataDir, { PATH: '' });
  assert.equal(runtime.version, '3.5.0'); assert.equal(runtime.managed, true);
});
