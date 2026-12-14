import { createServer } from 'node:net';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { fork } from 'node:child_process';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { unlink } from 'node:fs/promises';
import { atomicWrite, readObject } from '../desktop/profiles.js';
import { windowsPaths } from './environment.js';
import { log } from '../log.js';
import { acceptStartupError, startupError } from './startup-error.js';

export const windowsServicePipe = data => `\\\\.\\pipe\\kirobridge-${createHash('sha256').update(resolve(data).toLowerCase()).digest('hex').slice(0, 24)}`;

// This process exists only after an explicit start. It never registers auto-start.
export async function startWindowsService({ root, env = process.env, paths = windowsPaths(root, undefined, env), pipe = windowsServicePipe(paths.data), retryDelay = 15000,
  launch = () => fork(join(root, 'src/windows/worker.mjs'), [root], { cwd: root, env: { ...env, KB_DATA_DIR: paths.data }, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
} = {}) {
  const token = randomBytes(32).toString('hex');
  let state = 'starting', worker = null, retry, stopping = false, shutdown, exited = Promise.resolve(), writes = Promise.resolve(), failure;
  const status = () => ({ state, pid: worker?.pid ?? null, supervisorPid: process.pid, ...(failure ? { startupError: failure } : {}) });
  function publish() {
    const record = { ...status(), pipe, token };
    const pending = writes.then(() => atomicWrite(paths.service, JSON.stringify(record)));
    writes = pending.catch(() => { log('service_record_failed', { message: 'Windows 后台状态无法保存。' }); void stop(); });
    return pending;
  }
  function startWorker() {
    if (stopping) return;
    state = 'starting';
    try {
      const child = worker = launch(); let finished = false, reportedFailure = false;
      exited = new Promise(done => {
        const ended = () => {
          if (finished) return; finished = true; worker = null;
          if (!stopping) {
            if (!reportedFailure) failure = startupError('worker');
            state = 'starting'; void publish().catch(() => {});
            log('worker_exited', { message: 'Windows 工作进程已退出，15 秒后重新启动。' });
            retry = setTimeout(startWorker, retryDelay);
          }
          done();
        };
        child.once('exit', ended);
        child.on('error', () => { if (!child.pid) ended(); });
      });
      child.on('message', message => {
        if (stopping || worker !== child) return;
        if (message?.state === 'failed') { failure = acceptStartupError(message.startupError); reportedFailure = true; state = 'starting'; }
        else if (message?.state === 'ready') { state = 'ready'; failure = undefined; }
        else return;
        void publish().catch(() => {});
      });
      void publish().catch(() => {});
    } catch {
      worker = null; failure = startupError('worker'); void publish().catch(() => {});
      retry = setTimeout(startWorker, retryDelay);
    }
  }
  function stop() {
    if (shutdown) return shutdown;
    stopping = true; state = 'stopping'; clearTimeout(retry);
    shutdown = (async () => {
      if (worker?.connected) worker.send({ action: 'stop' }, () => {});
      await exited; await writes;
      await new Promise(resolve => control.close(resolve));
      const record = await readObject(paths.service);
      if (record.supervisorPid === process.pid && record.token === token) await unlink(paths.service).catch(() => {});
    })();
    return shutdown;
  }
  const control = createServer(socket => {
    let input = '', handled = false; socket.setTimeout(3000, () => socket.destroy());
    socket.on('error', () => {});
    socket.on('data', chunk => {
      if (handled) return;
      input += chunk; if (input.length > 2048) return socket.destroy();
      const end = input.indexOf('\n'); if (end < 0) return; handled = true;
      let request; try { request = JSON.parse(input.slice(0, end)); } catch { return socket.destroy(); }
      const key = Buffer.from(String(request.token ?? '')), expected = Buffer.from(token);
      if (key.length !== expected.length || !timingSafeEqual(key, expected) || !['status', 'stop'].includes(request.action)) return socket.end('{"ok":false}\n');
      socket.end(JSON.stringify({ ok: true, data: status() }) + '\n');
      if (request.action === 'stop') void stop();
    });
  });
  await new Promise((resolve, reject) => { control.once('error', reject); control.listen(pipe, resolve); });
  try { await publish(); startWorker(); }
  catch (error) { control.close(); throw error; }
  return { status, stop };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const service = await startWindowsService({ root: resolve(process.argv[2]) });
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { void service.stop(); });
  } catch {
    log('startup_failed', { message: 'Windows 后台控制服务启动失败。' }); process.exitCode = 1;
  }
}
