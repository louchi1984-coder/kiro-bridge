import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { windowsRelease, prepareWindowsKiro, verifyWindowsKiro } from '../src/windows/runtime.js';

const archive = 'official Windows MSI fixture';
const sha256 = createHash('sha256').update(archive).digest('hex');
const manifest = { version: '2.34.2', packages: [{ os: 'windows', fileType: 'msi', architecture: 'x86_64', channel: 'stable', download: '2.34.2/kiro-cli-x86_64-pc-windows-msvc.msi', sha256 }] };
const publisher = { status: 'Valid', subject: 'CN="Amazon Web Services, Inc.", OU=AWS Kiro', issuer: 'CN=Fixture CA', thumbprint: 'FIXTURE' };

test('Windows stable manifest resolves only a versioned relative MSI on the official host', () => {
  const officialSha = '34a015ce55cd187844a9ba55fdd017e073df851fc0edc390b6c31bd4b12812e8';
  assert.deepEqual(windowsRelease({ ...manifest, packages: [{ ...manifest.packages[0], sha256: officialSha }] }), {
    version: '2.34.2', sha256: officialSha, url: 'https://prod.download.cli.kiro.dev/stable/2.34.2/kiro-cli-x86_64-pc-windows-msvc.msi'
  });
  for (const changes of [
    { download: 'https://elsewhere.test/engine.msi' }, { download: '//elsewhere.test/engine.msi' },
    { download: '2.34.2/../engine.msi' }, { download: '2.34.2/%2e%2e/engine.msi' },
    { download: '2.34.2\\engine.msi' }, { download: '2.34.2/engine.msi?override=1' },
    { download: '2.34.1/engine.msi' }, { sha256: '' }, { os: 'macos' },
    { fileType: 'exe' }, { architecture: 'aarch64' }, { channel: 'nightly' }
  ]) assert.throws(() => windowsRelease({ ...manifest, packages: [{ ...manifest.packages[0], ...changes }] }), /官方更新信息无效/);
  assert.throws(() => windowsRelease({ ...manifest, version: '../2.34.2' }), /官方更新信息无效/);
});

async function fixture(t, overrides = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'kb-windows-runtime-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const root = join(dataDir, 'kiro-cli'); await mkdir(join(root, 'install-old'), { recursive: true });
  const original = JSON.stringify({ version: '2.34.0', directory: 'install-old', executable: 'kiro-cli-chat.exe' });
  await writeFile(join(root, 'current.json'), original); await writeFile(join(root, 'install-old/kiro-cli-chat.exe'), 'old engine');
  const env = { HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: 'localhost,127.0.0.1', HOME: 'private-account-home' }, calls = [];
  let verified = false;
  const run = async (command, args, options) => {
    calls.push({ command, args, options });
    if (command === 'curl.exe') {
      const file = args[args.indexOf('--output') + 1];
      await writeFile(file, args.at(-1).endsWith('/manifest.json') ? JSON.stringify(manifest) : overrides.corrupt ? 'corrupt' : archive);
      return { stdout: '' };
    }
    if (command === 'powershell.exe') return { stdout: JSON.stringify(overrides.badSignature ? { ...publisher, status: 'NotSigned' } : publisher) };
    assert.equal(command, 'msiexec.exe');
    assert.equal(args[0], '/a'); assert.equal(args[2], '/qn'); assert.ok(!args.includes('/i'));
    const destination = args.find(a => a.startsWith('TARGETDIR=')).slice('TARGETDIR='.length);
    assert.equal(destination, resolve(destination));
    if (overrides.extractFailure) throw new Error('extract failed');
    const bin = join(destination, 'ProgramFiles64/Kiro CLI/bin'); await mkdir(bin, { recursive: true });
    await writeFile(join(bin, overrides.launcherOnly ? 'kiro-cli.exe' : 'kiro-cli-chat.exe'), 'new engine');
    await writeFile(join(bin, 'required-runtime.dll'), 'runtime dependency');
    return { stdout: '' };
  };
  const verify = async (command, version, receivedEnv, receivedRun) => {
    assert.equal(await readFile(command, 'utf8'), 'new engine');
    assert.equal(await readFile(join(command, '../required-runtime.dll'), 'utf8'), 'runtime dependency');
    assert.equal(version, '2.34.2'); assert.notEqual(receivedEnv.HOME, env.HOME); assert.ok(receivedEnv.HOME.startsWith(join(root, 'download-'))); assert.equal(receivedEnv.USERPROFILE, receivedEnv.HOME);
    assert.equal(receivedEnv.HTTPS_PROXY, env.HTTPS_PROXY); assert.equal(receivedEnv.KIRO_NO_AUTO_UPDATE, '1'); assert.equal(receivedRun, run);
    if (overrides.incompatible) throw new Error('v2 unsupported');
    verified = true; return { publisher };
  };
  return { dataDir, root, env, calls, run, verify, original, verified: () => verified };
}

test('manual Windows extraction preserves the runtime tree and returns an unselected candidate', async t => {
  const h = await fixture(t), result = await prepareWindowsKiro({ ...h, currentVersion: '2.34.0' });
  assert.equal(result.version, '2.34.2'); assert.match(result.directory, /^install-[a-zA-Z0-9]+$/);
  assert.equal(result.executable, 'ProgramFiles64/Kiro CLI/bin/kiro-cli-chat.exe');
  assert.equal(result.archiveSha256, sha256); assert.deepEqual(result.publisher, publisher); assert.equal(h.verified(), true);
  assert.equal(await readFile(join(h.root, 'current.json'), 'utf8'), h.original);
  assert.equal(await readFile(join(h.root, 'install-old/kiro-cli-chat.exe'), 'utf8'), 'old engine');
  assert.ok(!(await readdir(h.root)).some(name => name.startsWith('download-')));
  assert.ok(h.calls.every(call => call.options.env.HTTPS_PROXY === h.env.HTTPS_PROXY && call.options.env.KIRO_NO_AUTO_UPDATE === '1' && call.options.windowsHide));
  const signature = h.calls.findIndex(c => c.command === 'powershell.exe'), extraction = h.calls.findIndex(c => c.command === 'msiexec.exe');
  assert.ok(signature > 0 && signature < extraction, 'the signed MSI must be checked before extraction');
});

test('first Windows installation can use the official kiro-cli.exe launcher when no chat binary exists', async t => {
  const h = await fixture(t, { launcherOnly: true }), result = await prepareWindowsKiro(h);
  assert.equal(result.executable, 'ProgramFiles64/Kiro CLI/bin/kiro-cli.exe');
  assert.equal(await readFile(join(h.root, 'current.json'), 'utf8'), h.original);
});

test('equal or newer Windows runtime does not download the MSI or request extraction', async t => {
  for (const currentVersion of ['2.34.2', '2.35.0']) {
    const h = await fixture(t);
    assert.equal(await prepareWindowsKiro({ ...h, currentVersion }), null);
    assert.equal(h.calls.length, 1); assert.equal(h.calls[0].command, 'curl.exe'); assert.equal(h.verified(), false);
    assert.deepEqual((await readdir(h.root)).sort(), ['current.json', 'install-old']);
  }
});

test('invalid MSI integrity, signature, extraction or v2 engine leaves the old selection intact', async t => {
  for (const overrides of [{ corrupt: true }, { badSignature: true }, { extractFailure: true }, { incompatible: true }]) {
    const h = await fixture(t, overrides);
    await assert.rejects(prepareWindowsKiro({ ...h, currentVersion: '2.34.0' }));
    assert.equal(await readFile(join(h.root, 'current.json'), 'utf8'), h.original);
    assert.deepEqual((await readdir(h.root)).sort(), ['current.json', 'install-old']);
    if (overrides.corrupt || overrides.badSignature) assert.ok(!h.calls.some(c => c.command === 'msiexec.exe'));
  }
});

test('Windows verifier records signer metadata and actually initializes with the production v2 flags', async () => {
  const env = { HOME: 'private-home', KIRO_NO_AUTO_UPDATE: '1' };
  for (const versionText of ['kiro-cli-chat 2.34.2\n', 'kiro-cli 2.34.2\n']) {
    const calls = []; let closed = false;
    const run = async (command, args) => { calls.push({ command, args }); return { stdout: command === 'powershell.exe' ? JSON.stringify(publisher) : versionText }; };
    const createClient = options => {
      assert.deepEqual(options.args, ['acp', '--agent-engine', 'v2']); assert.equal(options.env, env);
      return { initialize: async () => ({ protocolVersion: 1, agentInfo: { version: '2.34.2' } }), close: async () => { closed = true; } };
    };
    assert.deepEqual(await verifyWindowsKiro("C:\\私人 目录\\Kiro's CLI.exe", '2.34.2', env, run, createClient), { publisher, version: '2.34.2' });
    assert.ok(closed); assert.deepEqual(calls[1].args, ['--version']);
    const script = Buffer.from(calls[0].args.at(-1), 'base64').toString('utf16le');
    assert.ok(script.includes("-LiteralPath 'C:\\私人 目录\\Kiro''s CLI.exe'"));
    assert.ok(!calls.some(c => c.args.includes('login')));
  }
});

test('Windows verifier rejects an unsupported v2 flag even if another engine speaks ACP protocol one', async () => {
  const run = async command => ({ stdout: command === 'powershell.exe' ? JSON.stringify(publisher) : 'kiro-cli 2.34.2' });
  let closed = false;
  await assert.rejects(verifyWindowsKiro('engine.exe', '2.34.2', {}, run, () => ({ initialize: async () => { throw new Error('unexpected --agent-engine v2'); }, close: async () => { closed = true; } })), /agent-engine/);
  assert.ok(closed);
  await assert.rejects(verifyWindowsKiro('engine.exe', '2.34.2', {}, run, () => ({ initialize: async () => ({ protocolVersion: 1, agentInfo: { version: '2.33.0' } }), close: async () => {} })), /ACP v2/);
});

test('Windows verifier rejects unsigned executables and mismatched versions before starting ACP', async () => {
  for (const badSignature of [true, false]) {
    const run = async command => ({ stdout: command === 'powershell.exe' ? JSON.stringify(badSignature ? { ...publisher, status: 'NotSigned' } : publisher) : 'kiro-cli 2.33.0' });
    await assert.rejects(verifyWindowsKiro('engine.exe', '2.34.2', {}, run, () => { throw new Error('ACP must not start'); }), badSignature ? /签名无效/ : /版本校验失败/);
  }
});
