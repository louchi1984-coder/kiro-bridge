import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const phases = {
  environment: '准备 Kiro 运行环境失败', config: '读取桥接或账号配置失败',
  models: '获取 Kiro 模型列表失败', transport: '启动本地 Kiro 网络转接失败',
  listen: '监听桥接端口失败', worker: '桥接工作进程意外退出'
};
const codes = new Set(['ENOENT', 'EACCES', 'EPERM', 'EADDRINUSE', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ENETUNREACH', 'EHOSTUNREACH']);
const safeCode = value => codes.has(value) || Number.isSafeInteger(value) ? value : undefined;
const reasons = new Set(['操作超时', '所需文件或程序不存在', '本机访问权限被拒绝', '本地端口被占用', '账号凭据不可用', '网络连接或 TLS 请求失败', '返回内容格式无效']);
const format = (stage, reason) => phases[stage] + (reason ? `（${reason}）` : '') + '。稍后自动重试。';

export function startupError(stage, error = {}) {
  const detail = `${error.stderr ?? ''}\n${error.message ?? ''}`;
  let reason = '';
  if (error.killed || error.code === 'ETIMEDOUT' || error.name === 'TimeoutError') reason = '操作超时';
  else if (error.code === 'ENOENT') reason = '所需文件或程序不存在';
  else if (['EACCES', 'EPERM'].includes(error.code)) reason = '本机访问权限被拒绝';
  else if (error.code === 'EADDRINUSE') reason = '本地端口被占用';
  else if (/not logged in|unauthenticated|unauthorized|invalid.*token|token.*expired|ExpiredToken/i.test(detail)) reason = '账号凭据不可用';
  else if (/dispatch failure|connection (?:refused|reset)|dns error|failed to (?:connect|resolve)|network is unreachable|error sending request|tls|certificate/i.test(detail)) reason = '网络连接或 TLS 请求失败';
  else if (error instanceof SyntaxError) reason = '返回内容格式无效';
  else if (safeCode(error.code) !== undefined) reason = `错误代码 ${error.code}`;
  const known = Object.hasOwn(phases, stage) ? stage : 'worker';
  return { stage: known, message: format(known, reason) };
}

// IPC accepts only text generated from the same safe vocabulary, never arbitrary worker fields.
export function acceptStartupError(value) {
  if (!value || !Object.hasOwn(phases, value.stage) || typeof value.message !== 'string') return startupError('worker');
  const reason = value.message.slice(phases[value.stage].length).match(/^（([^）]+)）/)?.[1] ?? '';
  const code = reason.match(/^错误代码 (.+)$/)?.[1];
  const validCode = codes.has(code) || /^-?\d+$/.test(code ?? '') && Number.isSafeInteger(Number(code));
  if (value.message !== format(value.stage, reason) || reason && !reasons.has(reason) && !validCode) return startupError('worker');
  return { stage: value.stage, message: value.message };
}

function redact(value, secrets, limit) {
  let text = typeof value === 'string' ? value : '';
  for (const secret of secrets) if (typeof secret === 'string' && secret) text = text.split(secret).join('[redacted]');
  return text
    .replace(/\bBearer\s+[^\s"'`,;]+/gi, 'Bearer [redacted]')
    .replace(/((?:Authorization|Cookie|Set-Cookie|X-Amz-Security-Token)\s*:\s*)[^\r\n]*/gi, '$1[redacted]')
    .replace(/((?:access[_-]?token|refresh[_-]?token|token|api[_-]?key|client[_-]?secret|password|authorization|cookie)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s,;}]+)/gi, '$1[redacted]')
    .replace(/\b(?:aoa|aor)[A-Za-z0-9_:+/=-]{8,}|\bsk-ant-[A-Za-z0-9_-]+|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[redacted]@')
    .slice(0, limit);
}

export async function recordStartupFailure({ stage, error, dataDir, startupMs, stageMs, secrets = [] }) {
  const info = { startupError: startupError(stage, error), code: safeCode(error.code), startupMs, stageMs };
  if (!dataDir) return info;
  const diagnostic = `startup-${randomUUID()}.json`;
  let timer;
  try {
    const saved = (async () => {
      const directory = join(dataDir, 'diagnostics');
      await mkdir(directory, { recursive: true, mode: 0o700 });
      // exec error.message includes the command. Keep only its separately captured stderr.
      const detail = { time: new Date().toISOString(), ...info.startupError, code: info.code, startupMs, stageMs,
        error: error.cmd || /^Command failed:/i.test(error.message ?? '') ? undefined : redact(error.message, secrets, 1024),
        stderr: redact(error.stderr, secrets, 8192) };
      await writeFile(join(directory, diagnostic), JSON.stringify(detail), { mode: 0o600, flag: 'wx' });
      return diagnostic;
    })().catch(() => undefined);
    const result = await Promise.race([saved, new Promise(resolve => { timer = setTimeout(resolve, 1500); })]);
    if (result) info.diagnostic = result;
  } catch { /* A diagnostic failure must not replace the original safe startup status. */ }
  finally { clearTimeout(timer); }
  return info;
}
