import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
export class AcpClient extends EventEmitter {
  constructor({ command = 'kiro-cli-chat', args = [], cwd, env = process.env, timeout = 120000, authorizePermission } = {}) {
    super(); this.pending = new Map(); this.nextId = 1; this.timeout = timeout; this.buffer = ''; this.closed = false; this.stderrTail = '';
    this.process = spawn(command, args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.process.stdout.setEncoding('utf8');
    this.process.stdout.on('data', chunk => {
      this.buffer += chunk;
      let i;
      while ((i = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, i); this.buffer = this.buffer.slice(i + 1);
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        if (msg.method) {
          if (msg.id !== undefined) {
            if (msg.method === 'session/request_permission') {
              const allowed = authorizePermission?.(msg.params) === true;
              const option = msg.params.options?.find(o => o.kind === (allowed ? 'allow_once' : 'reject_once'));
              this.send({ id: msg.id, result: { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } } });
              if (!allowed) this.emit('permission', msg.params);
            } else this.send({ id: msg.id, error: { code: -32601, message: 'Unsupported client method' } });
          } else this.emit('notification', msg);
        } else {
          const p = this.pending.get(msg.id);
          if (p) { clearTimeout(p.timer); this.pending.delete(msg.id); msg.error ? p.reject(Object.assign(new Error(msg.error.message), msg.error, { kiroStderr: this.stderrTail })) : p.resolve(msg.result); }
        }
      }
    });
    this.process.stderr.setEncoding('utf8');
    this.process.stderr.on('data', chunk => { this.stderrTail = (this.stderrTail + chunk).slice(-16384); });
    this.process.stdin.on('error', error => this.fail(error));
    this.process.on('error', error => { this.closed = true; this.fail(error); });
    this.process.on('exit', (code, signal) => { this.closed = true; this.fail(Object.assign(new Error(`Kiro process exited (${code ?? signal})`), { crashed: true })); this.emit('exit', code); });
  }
  send(msg) { if (!this.closed) this.process.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n'); }
  call(method, params, timeout = this.timeout) {
    if (this.closed) return Promise.reject(Object.assign(new Error('Kiro process is unavailable'), { crashed: true }));
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = timeout === null ? undefined : setTimeout(() => { this.pending.delete(id); reject(new Error(`ACP timeout: ${method}`)); }, timeout);
      this.pending.set(id, { resolve, reject, timer }); this.send({ id, method, params });
    });
  }
  notify(method, params) { this.send({ method, params }); }
  fail(error) { for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(error); } this.pending.clear(); }
  async close() {
    if (this.closed) return;
    const exited = new Promise(resolve => this.process.once('close', resolve));
    this.process.kill(); const timer = setTimeout(() => this.process.kill('SIGKILL'), 2000);
    await exited; clearTimeout(timer);
  }
  async initialize() { return this.call('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }); }
}
