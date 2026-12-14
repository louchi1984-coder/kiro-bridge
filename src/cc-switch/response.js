import { spawn } from 'node:child_process';
import { compatBinary } from './native.js';

// The child runs CC Switch's unchanged OpenAI-chunk → Anthropic-event converter.
// OpenAI chunks here are a local transport format; no OpenAI service is contacted.
export class CcResponse {
  constructor({ id, model, inputTokens, onEvent, onFailure }) {
    this.id = id; this.model = model; this.onEvent = onEvent; this.onFailure = onFailure;
    this.buffer = ''; this.sawStop = false; this.ending = false; this.cancelled = false;
    this.child = spawn(compatBinary, ['stream'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    this.done = new Promise((resolve, reject) => { this.resolve = resolve; this.reject = reject; });
    this.done.catch(() => {});
    this.ready = new Promise((resolve, reject) => { this.readyResolve = resolve; this.readyReject = reject; });
    this.ready.catch(() => {});
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', text => {
      if (this.cancelled || this.error) return;
      try {
        this.buffer += text;
        let end;
        while ((end = this.buffer.indexOf('\n\n')) !== -1) {
          const block = this.buffer.slice(0, end); this.buffer = this.buffer.slice(end + 2);
          const line = block.split('\n').find(line => line.startsWith('data: '));
          if (!line) continue;
          const event = JSON.parse(line.slice(6));
          if (event.type === 'error') throw new Error('CC conversion failed');
          if (event.type === 'message_stop') this.sawStop = true;
          onEvent(event);
          if (event.type === 'message_start') this.readyResolve();
        }
      } catch { this.fail(); }
    });
    this.child.on('error', () => this.fail());
    this.child.stdin.on('error', () => { if (!this.cancelled) this.fail(); });
    this.child.on('close', code => {
      clearTimeout(this.timer); clearTimeout(this.initTimer);
      if (this.cancelled) return;
      if (code !== 0 || !this.ending || !this.sawStop || this.buffer.trim()) this.fail();
      else this.resolve();
    });
    this.initTimer = setTimeout(() => this.fail(), 5000); this.initTimer.unref();
    this.ready.then(() => clearTimeout(this.initTimer), () => {});
    this.send({}, null, { prompt_tokens: inputTokens, completion_tokens: 0 });
  }
  send(delta, finish = null, usage) {
    if (this.error || this.cancelled) return;
    this.child.stdin.write(`data: ${JSON.stringify({ id: this.id, model: this.model, choices: [{ delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`);
  }
  finish(reason, usage) {
    if (!this.ending && !this.cancelled && !this.error) {
      this.ending = true;
      this.send({}, reason, usage); this.child.stdin.end('data: [DONE]\n\n');
      this.timer = setTimeout(() => this.fail(), 5000); this.timer.unref();
    }
    return this.done;
  }
  fail() {
    if (this.error || this.cancelled) return;
    this.error = new Error('CC Switch response converter unavailable or failed');
    clearTimeout(this.timer); clearTimeout(this.initTimer); this.child.kill(); this.readyReject(this.error); this.reject(this.error); this.onFailure?.(this.error);
  }
  cancel() {
    if (this.cancelled) return;
    this.cancelled = true; clearTimeout(this.timer); clearTimeout(this.initTimer); this.child.kill();
    const error = new Error('CC response cancelled'); this.readyReject(error); this.reject(error);
  }
}
