import { spawn } from 'node:child_process';
import { normalizeUsage } from '../kiro-account-manager/usage.js';

// Show service fields separately: bonus/trial/overage are not interchangeable
// with the plan allowance. Missing fields are unknown, never zero.
export function usageSummary(body) {
  if (!Array.isArray(body?.usageBreakdownList) || !body.usageBreakdownList.length) throw new Error('GetUsageLimits 未返回额度明细。');
  body = normalizeUsage(body);
  const lines = [];
  const number = (item, name) => {
    const value = item?.[`${name}WithPrecision`] ?? item?.[name];
    return typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString('zh-CN', { maximumFractionDigits: 2 }) : '未知';
  };
  if (typeof body.subscriptionInfo?.subscriptionTitle === 'string') lines.push(body.subscriptionInfo.subscriptionTitle);
  for (const item of body.usageBreakdownList) {
    lines.push(`${item.resourceType === 'CREDIT' ? '积分' : item.displayName ?? item.resourceType ?? '用量'}：已用 ${number(item, 'currentUsage')} · 套餐额度 ${number(item, 'usageLimit')}`);
    if (item.freeTrialInfo) lines.push(`试用：已用 ${number(item.freeTrialInfo, 'currentUsage')} / ${number(item.freeTrialInfo, 'usageLimit')}（${item.freeTrialInfo.freeTrialStatus ?? '状态未知'}）`);
    for (const bonus of item.bonuses ?? []) lines.push(`赠送：已用 ${number(bonus, 'currentUsage')} / ${number(bonus, 'usageLimit')}（${bonus.status ?? '状态未知'}）`);
    if (item.currentOveragesWithPrecision != null || item.currentOverages != null) lines.push(`超额用量：${number(item, 'currentOverages')} · 上限 ${number(item, 'overageCap')}`);
  }
  if (body.overageConfiguration?.overageStatus) lines.push(`超额使用：${body.overageConfiguration.overageStatus}`);
  const reset = body.nextDateReset;
  if (reset) lines.push(`重置：${reset}`);
  return lines.join('\n');
}

export function usageRequest(snapshot) {
  const decode = row => {
    try { return row && JSON.parse(Buffer.from(row.value, 'hex').toString()); }
    catch { throw new Error('已保存的额度查询凭据格式无法识别。'); }
  };
  const token = decode(snapshot.auth?.find(row => row.key === 'kirocli:social:token') ?? snapshot.auth?.find(row => row.key === 'kirocli:odic:token'));
  const profile = token?.profile_arn ?? decode(snapshot.state?.find(row => row.key === 'api.codewhisperer.profile'))?.arn;
  if (typeof token?.access_token !== 'string' || !token.access_token || /[\r\n]/.test(token.access_token)) throw new Error('未找到可查询额度的 accessToken。');
  const region = (typeof profile === 'string' ? profile.split(':')[3] : null) || token.region || 'us-east-1';
  if (!/^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(region)) throw new Error('额度查询区域无效。');
  const suffix = region.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com';
  return { url: `https://${region === 'us-east-1' ? 'codewhisperer' : 'q'}.${region}.${suffix}/`, token: token.access_token, body: profile ? { profileArn: profile } : {} };
}

export async function getUsageLimits(snapshot, { env, spawnProcess = spawn }) {
  const request = usageRequest(snapshot);
  // Curl config on stdin keeps bearer tokens out of process arguments and files.
  const quote = value => '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n').replaceAll('\r', '\\r') + '"';
  const config = `url = ${quote(request.url)}\nheader = ${quote(`Authorization: Bearer ${request.token}`)}\ndata = ${quote(JSON.stringify(request.body))}\n`;
  const args = ['-q', '--config', '-', '--silent', '--show-error', '--proto', '=https', '--connect-timeout', '10', '--max-time', '20', '--max-filesize', '1048576',
    '--header', 'Content-Type: application/x-amz-json-1.0', '--header', 'X-Amz-Target: AmazonCodeWhispererService.GetUsageLimits', '--write-out', '\n%{http_code}'];
  const body = await new Promise((resolve, reject) => {
    const child = spawnProcess(process.platform === 'win32' ? 'curl.exe' : '/usr/bin/curl', args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', done = false;
    const fail = message => { if (!done) { done = true; clearTimeout(timer); child.kill(); reject(new Error(message)); } };
    const timer = setTimeout(() => fail('额度查询超时，请检查代理和网络。'), 25000);
    child.on('error', () => fail('额度查询网络请求失败。'));
    child.stdin.on('error', () => fail('额度查询网络请求失败。'));
    child.stderr.on('data', () => {});
    child.stdout.on('data', chunk => { output += chunk; if (output.length > 1048576) fail('额度响应过大。'); });
    child.on('close', code => {
      clearTimeout(timer); if (done) return;
      if (code !== 0) return fail('额度查询网络请求失败。');
      const split = output.lastIndexOf('\n'), status = Number(output.slice(split + 1));
      if (status !== 200) return fail(`额度查询失败（HTTP ${Number.isInteger(status) && status >= 100 && status <= 599 ? status : '未知'}）。`);
      try { const result = JSON.parse(output.slice(0, split)); done = true; resolve(result); }
      catch { fail('额度服务返回的格式无法识别。'); }
    });
    child.stdin.end(config);
  });
  return { summary: usageSummary(body), checkedAt: new Date().toISOString() };
}
