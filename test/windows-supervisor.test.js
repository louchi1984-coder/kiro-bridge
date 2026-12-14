import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startWindowsService, windowsServicePipe } from '../src/windows/service.mjs';
import { serviceCommand } from '../src/windows/service-client.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(read, check) {
  for (let n = 0; n < 200; n++) { const value = await read(); if (check(value)) return value; await delay(10); }
  throw new Error('fixture did not reach the expected state');
}

async function fixture(t, worker = "process.send({state:'ready'}); process.on('message', m => { if (m.action === 'stop') process.exit(0); });") {
  const root = await mkdtemp(join(tmpdir(), 'kb-win-supervisor-')), record = join(root, 'service.json'), entry = join(root, 'worker.mjs');
  await writeFile(entry, worker);
  const pipe = process.platform === 'win32' ? windowsServicePipe(root) : join(root, 'control.sock');
  let launches = 0;
  const service = await startWindowsService({ root, paths: { data: root, service: record }, pipe, retryDelay: 80,
    launch: () => { launches++; return fork(entry, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }); }
  });
  t.after(async () => { await service.stop(); await rm(root, { recursive: true, force: true }); });
  return { root, record, service, launches: () => launches, state: () => serviceCommand(record, 'status') };
}

test('an unexpectedly exited Windows worker is restarted while its private controller stays available', async t => {
  const h = await fixture(t), first = await until(h.state, state => state?.state === 'ready');
  assert.notEqual(first.pid, process.pid);
  assert.equal(first.supervisorPid, process.pid);
  assert.equal(JSON.parse(await readFile(h.record)).pid, first.pid);
  process.kill(first.pid, 'SIGTERM');
  const pending = await until(h.state, state => state?.state === 'starting' && state.pid === null);
  assert.equal(pending.supervisorPid, process.pid);
  assert.equal(pending.startupError.stage, 'worker');
  const next = await until(h.state, state => state?.state === 'ready' && state.pid !== first.pid);
  assert.notEqual(next.pid, first.pid); assert.equal(h.launches(), 2);
  await h.service.stop();
  await assert.rejects(readFile(h.record), { code: 'ENOENT' });
  await delay(150); assert.equal(h.launches(), 2, 'explicit stop must not restart the worker');
});

test('stopping during the restart delay cancels the pending launch', async t => {
  const h = await fixture(t), first = await until(h.state, state => state?.state === 'ready');
  process.kill(first.pid, 'SIGTERM');
  await until(h.state, state => state?.state === 'starting' && state.pid === null);
  const reply = await serviceCommand(h.record, 'stop'); assert.equal(reply.state, 'starting');
  await h.service.stop(); await delay(150);
  assert.equal(h.launches(), 1); await assert.rejects(readFile(h.record), { code: 'ENOENT' });
});

test('stop keeps the owned record until its worker has exited normally', async t => {
  const h = await fixture(t, "process.send({state:'ready'}); process.on('message', m => { if (m.action === 'stop') setTimeout(() => process.exit(0), 120); });");
  const ready = await until(h.state, state => state?.state === 'ready');
  await serviceCommand(h.record, 'stop'); await delay(25);
  assert.equal((await h.state()).state, 'stopping');
  assert.equal(JSON.parse(await readFile(h.record)).pid, ready.pid);
  await h.service.stop();
  assert.throws(() => process.kill(ready.pid, 0), { code: 'ESRCH' });
  await assert.rejects(readFile(h.record), { code: 'ENOENT' });
});

test('startup can be queried and stopped before the worker reports ready', async t => {
  const h = await fixture(t, "process.on('message', m => { if (m.action === 'stop') process.exit(0); });");
  const starting = await h.state(); assert.equal(starting.state, 'starting'); assert.ok(starting.pid > 0);
  await serviceCommand(h.record, 'stop'); await h.service.stop(); await delay(150);
  assert.equal(h.launches(), 1); await assert.rejects(readFile(h.record), { code: 'ENOENT' });
});

test('a safe startup failure remains visible across retry and clears only when the next worker is ready', async t => {
  const h = await fixture(t, `import { existsSync, writeFileSync } from 'node:fs'; import { join } from 'node:path';
    const marker = join(import.meta.dirname, 'attempted');
    if (!existsSync(marker)) {
      writeFileSync(marker, '1');
      process.send({ state: 'failed', startupError: { stage: 'models', message: '获取 Kiro 模型列表失败。稍后自动重试。' } }, () => process.exit(1));
    } else {
      setTimeout(() => process.send({ state: 'ready' }), 150);
      process.on('message', m => { if (m.action === 'stop') process.exit(0); });
    }`);
  const failed = await until(h.state, state => state?.startupError?.stage === 'models');
  assert.equal(failed.state, 'starting');
  const retry = await until(h.state, state => state?.pid && state.pid !== failed.pid && h.launches() === 2);
  assert.deepEqual(retry.startupError, failed.startupError);
  const ready = await until(h.state, state => state?.state === 'ready');
  assert.equal(Object.hasOwn(ready, 'startupError'), false);
  await until(async () => JSON.parse(await readFile(h.record)), record => !Object.hasOwn(record, 'startupError'));
});

test('worker failure IPC cannot publish arbitrary message text or extra credential fields', async t => {
  const secret = 'SHOULD-NOT-BE-IN-SUPERVISOR-STATE';
  const h = await fixture(t, `process.send({state:'failed',startupError:{stage:'models',message:'${secret}',token:'${secret}'},env:'${secret}'});
    process.on('message', m => { if (m.action === 'stop') process.exit(0); });`);
  const state = await until(h.state, state => !!state?.startupError);
  assert.equal(state.startupError.stage, 'worker'); assert.deepEqual(Object.keys(state.startupError).sort(), ['message', 'stage']);
  assert.ok(!JSON.stringify(state).includes(secret));
  await until(async () => await readFile(h.record, 'utf8'), record => record.includes('startupError'));
  assert.ok(!(await readFile(h.record, 'utf8')).includes(secret));
});

test('the shared data directory identifies the pipe and a second owner cannot overwrite its capability', async t => {
  assert.equal(windowsServicePipe(join(tmpdir(), 'shared-data')), windowsServicePipe(join(tmpdir(), 'SHARED-DATA')));
  assert.notEqual(windowsServicePipe(join(tmpdir(), 'shared-data')), windowsServicePipe(join(tmpdir(), 'other-data')));
  const h = await fixture(t); await until(h.state, state => state?.state === 'ready');
  const record = JSON.parse(await readFile(h.record)); let launched = false;
  await assert.rejects(startWindowsService({ root: h.root, paths: { data: h.root, service: h.record }, pipe: record.pipe,
    launch: () => { launched = true; throw new Error('must not launch'); }
  }), { code: 'EADDRINUSE' });
  assert.equal(launched, false);
  assert.equal(JSON.parse(await readFile(h.record)).token, record.token);
  assert.equal((await h.state()).state, 'ready');
});
