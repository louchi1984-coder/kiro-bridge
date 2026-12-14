import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { recordStartupFailure } from '../src/windows/startup-error.js';

const secret = 'injected-startup-token-do-not-log-7193';
async function failedWorker(t, stage, loader = true, stopOnReady = false) {
  const root = await mkdtemp(join(tmpdir(), 'kb-windows-startup-')), data = join(root, 'data');
  await mkdir(data, { mode: 0o700 });
  const child = fork(resolve('src/windows/worker.mjs'), [root], {
    env: { ...process.env, PATH: root, Path: root, LOCALAPPDATA: root, ProgramFiles: root, KB_KIRO_COMMAND: '', KB_BUNDLED_KIRO: '', KB_DATA_DIR: data, KB_STARTUP_TEST_STAGE: stage, KB_STARTUP_TEST_SECRET: secret },
    execArgv: loader ? ['--no-warnings', '--experimental-loader', pathToFileURL(resolve('test/fixtures/windows-startup-loader.mjs')).href] : [],
    stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  });
  t.after(async () => { if (child.exitCode === null) child.kill(); await rm(root, { recursive: true, force: true }); });
  const messages = []; let output = '', stderr = '';
  child.on('message', message => { messages.push(message); if (stopOnReady && message.state === 'ready') child.send({ action: 'stop' }, () => {}); });
  child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
  const code = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { child.kill(); reject(new Error('isolated startup worker did not exit')); }, 5000);
    child.once('error', error => { clearTimeout(timeout); reject(error); });
    child.once('close', code => { clearTimeout(timeout); resolve(code); });
  });
  return { code, messages, output, stderr, data };
}

test('real worker startup reports its failed phase and retains a bounded redacted private diagnostic', async t => {
  const h = await failedWorker(t, 'models');
  assert.equal(h.code, 1);
  const failed = h.messages.find(message => message.state === 'failed');
  assert.equal(failed?.startupError.stage, 'models');
  const event = h.output.trim().split('\n').map(line => JSON.parse(line)).find(event => event.event === 'startup_failed');
  assert.equal(event.stage, 'models'); assert.ok(event.startupMs >= 0); assert.ok(event.stageMs >= 0);
  assert.match(event.diagnostic, /^startup-[a-f0-9-]+\.json$/);
  const diagnostic = await readFile(join(h.data, 'diagnostics', event.diagnostic), 'utf8');
  assert.ok(diagnostic.length <= 12000); assert.match(diagnostic, /dispatch failure/);
  for (const text of [JSON.stringify(h.messages), h.output, h.stderr, diagnostic]) assert.ok(!text.includes(secret));
  assert.ok(!diagnostic.includes('fake-cli --api-key'), 'exec command text is never retained');
});

test('real worker reports every startup phase and a missing real runtime without exposing its error payload', async t => {
  for (const stage of ['environment', 'config', 'transport', 'listen']) await t.test(stage, async t => {
    const h = await failedWorker(t, stage), failed = h.messages.find(message => message.state === 'failed');
    assert.equal(h.code, 1); assert.equal(failed?.startupError.stage, stage);
    assert.ok(!JSON.stringify(h.messages).includes(secret)); assert.ok(!h.output.includes(secret));
  });
  const real = await failedWorker(t, 'environment', false);
  assert.equal(real.code, 1); assert.equal(real.messages.find(message => message.state === 'failed')?.startupError.stage, 'environment');
  assert.match(real.output, /ENOENT/); assert.ok(!real.output.includes(secret));
});

test('a successful isolated worker reports stage timings and still stops normally', async t => {
  const h = await failedWorker(t, 'none', true, true); assert.equal(h.code, 0);
  const events = h.output.trim().split('\n').map(line => JSON.parse(line));
  assert.ok(events.some(event => event.event === 'startup_begin'));
  const ready = events.find(event => event.event === 'listening'); assert.ok(ready.startupMs >= 0);
  assert.deepEqual(Object.keys(ready.stagesMs), ['environment', 'config', 'models', 'transport', 'listen']);
  assert.ok(Object.values(ready.stagesMs).every(value => value >= 0));
  assert.equal(h.messages.some(message => message.state === 'failed'), false);
  assert.deepEqual(events.filter(event => event.event === 'fixture_transport_started').map(event => event.service).sort(), ['management', 'runtime']);
  assert.deepEqual(events.filter(event => event.event === 'fixture_transport_closed').map(event => event.service).sort(), ['management', 'runtime']);
});

test('a failed management transport closes the already started runtime transport', async t => {
  const h = await failedWorker(t, 'management-transport');
  assert.equal(h.code, 1);
  assert.equal(h.messages.find(message => message.state === 'failed')?.startupError.stage, 'transport');
  const events = h.output.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(events.filter(event => event.event === 'fixture_transport_closed').map(event => event.service), ['runtime']);
});

test('private startup diagnostics redact plain token fields, AWS session tokens and complete cookie headers', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'kb-startup-redaction-')); t.after(() => rm(dataDir, { recursive: true, force: true }));
  const values = ['PLAIN-TOKEN-FIXTURE', 'AWS-SESSION-FIXTURE', 'COOKIE-ONE-FIXTURE', 'COOKIE-TWO-FIXTURE', 'AWS-SIGNATURE-FIXTURE'];
  const error = Object.assign(new Error('fixture model-list error'), {
    stderr: `dispatch failure\ntoken=${values[0]}\nX-Amz-Security-Token: ${values[1]}\nCookie: session=${values[2]}; csrf=${values[3]}\nAuthorization: AWS4-HMAC-SHA256 Credential=fixture, Signature=${values[4]}`
  });
  const result = await recordStartupFailure({ stage: 'models', error, dataDir, startupMs: 10, stageMs: 5 });
  const diagnostic = await readFile(join(dataDir, 'diagnostics', result.diagnostic), 'utf8');
  assert.match(diagnostic, /dispatch failure/);
  for (const value of values) assert.ok(!diagnostic.includes(value), value);
});

test('diagnostic failure preserves safe status, and diagnostic fields remain bounded', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kb-startup-diagnostic-')); t.after(() => rm(root, { recursive: true, force: true }));
  const blocked = join(root, 'not-a-directory'); await writeFile(blocked, 'fixture');
  const error = Object.assign(new Error('x'.repeat(20000)), { stderr: 'dispatch failure\n' + 'x'.repeat(20000) });
  const failed = await recordStartupFailure({ stage: 'models', error, dataDir: blocked, startupMs: 10, stageMs: 5 });
  assert.equal(failed.startupError.stage, 'models'); assert.equal(Object.hasOwn(failed, 'diagnostic'), false);
  const saved = await recordStartupFailure({ stage: 'models', error, dataDir: root, startupMs: 10, stageMs: 5 });
  const detail = JSON.parse(await readFile(join(root, 'diagnostics', saved.diagnostic), 'utf8'));
  assert.equal(detail.error.length, 1024); assert.equal(detail.stderr.length, 8192);
});
