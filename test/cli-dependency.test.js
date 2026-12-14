import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { kiroRuntime, selectKiroRuntime, checkKiroRuntime } from '../src/kiro/runtime.js';
import { verifyWindowsKiro } from '../src/windows/runtime.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'kb-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

for (const platform of ['darwin', 'win32']) {
  test(platform + ' locates the user CLI, prefers a selected update and recovers after deletion', async t => {
    const root = await fixture(t);
    const env = { HOME: root, LOCALAPPDATA: root, Path: 'relative', KB_BUNDLED_KIRO: join(root, 'stale/kiro-cli') };
    const exe = platform === 'win32' ? 'kiro-cli.exe' : 'kiro-cli';
    const dir = join(root, platform === 'win32' ? 'Kiro-Cli' : '.local/bin');
    await mkdir(dir, { recursive: true }); await writeFile(join(dir, exe), 'fixture', { mode: 0o700 });
    const system = await kiroRuntime(root, env, platform);
    assert.equal(system.command, join(dir, exe)); assert.equal(system.external, true);
    const own = join(root, 'kiro-cli/install-123'); await mkdir(own, { recursive: true });
    await writeFile(join(own, exe), 'managed');
    await selectKiroRuntime(root, { directory: 'install-123', executable: exe, version: '4.3.2' });
    assert.equal((await kiroRuntime(root, env, platform)).command, join(own, exe));
    await rm(join(own, exe));
    assert.equal((await kiroRuntime(root, env, platform)).command, system.command);
  });
}

test('discovery ignores relative entries, checks the chat engine first and never executes unverified candidates', async t => {
  const root = await fixture(t);
  const missing = await kiroRuntime(root, { PATH: '.:bin' }, 'darwin');
  assert.equal(missing.missing, true);
  await assert.rejects(checkKiroRuntime(missing, {}), { code: 'ENOENT' });
  const suffix = process.platform === 'win32' ? '.exe' : '';
  for (const name of ['kiro-cli' + suffix, 'kiro-cli-chat' + suffix]) await writeFile(join(root, name), 'fixture', { mode: 0o700 });
  const external = await kiroRuntime(join(root, 'data'), { PATH: root }, process.platform);
  assert.equal(external.command, join(root, 'kiro-cli-chat' + suffix));
  const commands = [];
  await assert.rejects(checkKiroRuntime(external, {}, 'darwin', async cmd => {
    commands.push(cmd); return { stderr: 'TeamIdentifier=OTHER' };
  }), /签名/);
  assert.deepEqual(commands, ['/usr/bin/codesign', '/usr/bin/codesign']);
});

test('Windows rejects a valid unrelated publisher before execution', async () => {
  const commands = [];
  await assert.rejects(verifyWindowsKiro('cli.exe', undefined, {}, async command => {
    commands.push(command); return { stdout: '{"status":"Valid","subject":"CN=Someone Else"}' };
  }), /签名/);
  assert.deepEqual(commands, ['powershell.exe']);
});

test('signed-out ACP requires confirmed v2 support, with no bypass for unrelated crashes', async () => {
  let help = '--agent-engine <ENGINE> [possible values: v1, v2]', stderrTail = 'Not logged in. Set the KIRO_API_KEY environment variable or run kiro-cli login first.';
  const run = async (command, args) => ({ stdout: command === 'powershell.exe' ? '{"status":"Valid","subject":"CN=\\"Amazon Web Services, Inc.\\", OU=AWS Kiro"}' : args[0] === '--version' ? 'kiro-cli 4.3.2' : help });
  const createClient = () => ({ stderrTail, initialize: async () => { throw Object.assign(new Error('Kiro process exited (1)'), { crashed: true }); }, close: async () => {} });
  const verify = () => verifyWindowsKiro('cli.exe', undefined, {}, run, createClient);
  assert.equal((await verify()).version, '4.3.2');
  help = '--agent-engine <ENGINE> [possible values: v1, v3]';
  await assert.rejects(verify(), /ACP/);
  stderrTail = 'Not logged in. Unexpected crash'; help = '--agent-engine v2';
  await assert.rejects(verify(), /exited/);
});
