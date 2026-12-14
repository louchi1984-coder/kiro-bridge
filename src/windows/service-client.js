import { connect } from 'node:net';
import { readObject } from '../desktop/profiles.js';

// The private record and per-process capability identify this app's own service.
// Never terminate a PID just because it happens to own port 47810.
export async function serviceCommand(recordPath, action) {
  const record = await readObject(recordPath);
  if (!record.pipe || !record.token) return null;
  return new Promise((resolve, reject) => {
    const socket = connect(record.pipe);
    let text = '', done = false;
    const finish = (error, value) => { if (done) return; done = true; socket.destroy(); error ? reject(error) : resolve(value); };
    socket.setTimeout(2500, () => finish(new Error('后台服务没有响应。')));
    socket.on('error', error => ['ENOENT', 'ECONNREFUSED'].includes(error.code) ? finish(null, null) : finish(new Error('无法连接此应用的后台服务。')));
    socket.on('connect', () => socket.write(JSON.stringify({ token: record.token, action }) + '\n'));
    socket.on('data', chunk => {
      text += chunk;
      if (text.length > 65536) return finish(new Error('后台状态响应无效。'));
      if (!text.includes('\n')) return;
      try { const reply = JSON.parse(text.slice(0, text.indexOf('\n'))); reply.ok ? finish(null, reply.data) : finish(new Error('后台服务拒绝了控制请求。')); }
      catch { finish(new Error('后台状态响应无效。')); }
    });
    socket.on('end', () => { if (!done) finish(new Error('后台控制连接中断。')); });
  });
}
