import { open } from 'node:fs/promises';
import { accountIdentity } from './accounts.js';
import { refreshTokenByMethod } from '../kiro-account-manager/auth.js';

// Exported IdC secrets can carry registration metadata. This only decodes the
// expiry; it does not verify the signature or establish credential validity.
function embeddedClientExpiry(secret) {
  try {
    const payload = JSON.parse(Buffer.from(secret.split('.')[1], 'base64url').toString('utf8'));
    const { expirationTimestamp } = JSON.parse(payload.serialized);
    if (typeof expirationTimestamp !== 'number' || !Number.isFinite(expirationTimestamp) || expirationTimestamp <= 0) return null;
    return new Date(expirationTimestamp * 1000).toISOString();
  } catch { return null; }
}

// Parse locally; never echo JSON parser errors (they can contain token text).
function parseJson(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > 1024 * 1024) throw new Error('JSON 内容不能超过 1 MB。');
  let value;
  try { value = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { throw new Error('内容不是有效的 JSON。'); }
  return value;
}

export function parseAccountJson(text) {
  let value = parseJson(text);
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('请选择单个账号的 JSON 对象。');
  // Kiro Account Manager exports Account.credentials plus identity on Account.
  // Only credential fields go into CLI snapshots; its IDE metadata is not imported.
  if (value.credentials && typeof value.credentials === 'object' && !Array.isArray(value.credentials)) {
    value = { ...value.credentials, email: value.email ?? value.credentials.email,
      provider: value.credentials.provider ?? value.idp ?? value.provider,
      profileArn: value.credentials.profileArn ?? value.credentials.profile_arn ?? value.profileArn ?? value.profile_arn,
      region: value.credentials.region ?? value.region ?? 'us-east-1' };
  } else value = { ...value, provider: value.provider ?? value.idp };
  for (const field of ['authMethod', 'accessToken', 'refreshToken', 'expiresAt', 'clientId', 'clientSecret', 'clientSecretExpiresAt', 'profileArn', 'oauthFlow']) {
    value[field] ??= value[field.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`)];
  }
  for (const field of ['authMethod', 'provider', 'region', 'email', 'oauthFlow']) {
    if (typeof value[field] === 'string') value[field] = value[field].trim();
  }
  const lower = raw => typeof raw === 'string' ? raw.toLowerCase() : '';
  const provider = lower(value.provider) || (value.clientId && value.clientSecret ? 'builderid' : '');
  const method = lower(value.authMethod) || (['google', 'github'].includes(provider) ? 'social' : provider === 'builderid' ? 'idc' : '');
  const social = method === 'social' && ['google', 'github'].includes(provider);
  if (!social && (method !== 'idc' || provider !== 'builderid')) throw new Error('无法识别账号类型，请提供 Google、GitHub（social）或 BuilderId（IdC）的账号凭据。');
  const defaultRegion = !social && (value.region == null || value.region === '');
  if (defaultRegion) value.region = 'us-east-1';
  for (const field of ['refreshToken', 'email', ...(social ? [] : ['region', 'clientId', 'clientSecret'])]) {
    if (typeof value[field] !== 'string' || !value[field].trim()) throw new Error(`JSON 缺少有效的 ${field}。`);
  }
  value.accessToken = typeof value.accessToken === 'string' ? value.accessToken.trim() || null : null;
  if (typeof value.region === 'string') value.region = value.region.toLowerCase();
  if (!/^[^\s@]+@[^\s@]+$/.test(value.email) || (!social && !/^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(value.region))) throw new Error('JSON 中的邮箱或区域格式不正确。');
  function date(raw, field) {
    if (typeof raw === 'string') raw = raw.trim();
    // Some Kiro account exports append a redundant zero-microsecond group.
    if (field === 'expiresAt' && typeof raw === 'string') raw = raw.replace(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3})\.000(Z|[+-]\d{2}:\d{2})$/, '$1$2');
    if (raw == null || raw === '') return null;
    if (typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw)) raw = Number(raw);
    if (typeof raw === 'number') {
      const milliseconds = raw < 100000000000 ? raw * 1000 : raw;
      if (!Number.isFinite(milliseconds) || milliseconds <= 0 || !Number.isFinite(new Date(milliseconds).getTime())) return null;
      return new Date(milliseconds).toISOString();
    }
    if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(raw) || !Number.isFinite(Date.parse(raw))) return null;
    return new Date(raw).toISOString();
  }
  const expiresAt = date(value.expiresAt, 'expiresAt');
  const row = (key, object) => ({ key, type: 'text', value: Buffer.from(JSON.stringify(object)).toString('hex') });
  if (social) {
    value.profileArn = typeof value.profileArn === 'string' ? value.profileArn.trim() || null : null;
    return {
      account: accountIdentity({ email: value.email, accountType: 'Social', provider: provider === 'github' ? 'GitHub' : 'Google' }), expiresAt, warning: null,
      snapshot: { version: 2, state: [], auth: [row('kirocli:social:token', {
        access_token: value.accessToken, refresh_token: value.refreshToken, expires_at: expiresAt,
        provider, profile_arn: value.profileArn ?? null
      })] }
    };
  }
  const clientExpiry = date(value.clientSecretExpiresAt, 'clientSecretExpiresAt') ?? embeddedClientExpiry(value.clientSecret);
  const flow = { devicecode: 'DeviceCode', pkce: 'Pkce' }[lower(value.oauthFlow || 'DeviceCode').replace(/[\s_-]+/g, '')];
  if (!flow) throw new Error('不支持这个 oauthFlow。');
  if (typeof value.scopes === 'string') value.scopes = value.scopes.split(/[\s,]+/).filter(Boolean);
  const invalidScopes = value.scopes != null && (!Array.isArray(value.scopes) || value.scopes.some(scope => typeof scope !== 'string'));
  if (invalidScopes) value.scopes = null;
  const common = { region: value.region, oauth_flow: flow, scopes: value.scopes ?? null };
  return {
    account: accountIdentity({ email: value.email, accountType: 'BuilderId' }),
    expiresAt,
    warning: [clientExpiry ? null : '缺少 clientSecretExpiresAt：当前令牌到期后无法保证续期，届时需重新导入或官方登录。',
      defaultRegion ? '未提供 region，默认使用 us-east-1；如刷新失败，请核实账号区域。' : null,
      invalidScopes ? '无法识别 scopes，已按未知处理；如后续续期失败，请提供完整凭据。' : null].filter(Boolean).join('\n') || null,
    snapshot: { version: 2, state: [], auth: [
      row('kirocli:odic:token', { ...common, access_token: value.accessToken, refresh_token: value.refreshToken, expires_at: expiresAt, start_url: null }),
      row('kirocli:odic:device-registration', { ...common, client_id: value.clientId, client_secret: value.clientSecret, client_secret_expires_at: clientExpiry })
    ] }
  };
}

// Refresh only when needed. The server decides whether the registration and
// refresh token are valid; exported timestamps must not reject the request.
export async function refreshImportedAccount(imported, request, now = Date.now) {
  const socialRow = imported.snapshot.auth.find(row => row.key === 'kirocli:social:token');
  const tokenRow = socialRow ?? imported.snapshot.auth.find(row => row.key === 'kirocli:odic:token');
  const registrationRow = imported.snapshot.auth.find(row => row.key === 'kirocli:odic:device-registration');
  const token = JSON.parse(Buffer.from(tokenRow.value, 'hex').toString());
  const registration = registrationRow && JSON.parse(Buffer.from(registrationRow.value, 'hex').toString());
  const started = now();
  // CLI rejects social credentials without a profile ARN, even before expiry.
  if (token.access_token && Date.parse(token.expires_at) > started + 60000 && (!socialRow || token.profile_arn)) return imported;
  let result;
  try {
    result = await refreshTokenByMethod(token.refresh_token, registration?.client_id, registration?.client_secret,
      token.region, socialRow ? 'social' : 'IdC', request);
  } catch { throw new Error('刷新请求未完成，请检查 7892 代理及网络后重试。当前登录未改变。'); }
  if (!result.success) {
    const error = result.error;
    if (error === 'invalid_grant') throw new Error('认证服务器拒绝了 refreshToken（已失效或与客户端不匹配），请重新导出凭据或官方登录。');
    if (error === 'invalid_client' || error === 'unauthorized_client') throw new Error('认证服务器拒绝了客户端凭据，请重新导出完整 JSON 或官方登录。');
    if (result.status === 429 || error === 'slow_down') throw new Error('认证服务暂时限流，请稍后重试。当前登录未改变。');
    throw new Error('认证服务未能完成刷新，请稍后重试或使用官方登录。当前登录未改变。');
  }
  const expires = started + result?.expiresIn * 1000;
  if (typeof result?.accessToken !== 'string' || !result.accessToken.trim() || !Number.isSafeInteger(result.expiresIn) || result.expiresIn <= 60 ||
      !Number.isFinite(new Date(expires).getTime()) || (result.refreshToken != null && (typeof result.refreshToken !== 'string' || !result.refreshToken.trim()))) {
    throw new Error('认证服务返回了不完整的刷新结果，未保存账号。');
  }
  const expiresAt = new Date(expires).toISOString();
  const refreshed = { ...token, access_token: result.accessToken, refresh_token: result.refreshToken ?? token.refresh_token, expires_at: expiresAt };
  if (socialRow) {
    refreshed.profile_arn = result.profileArn ?? token.profile_arn;
    if (typeof refreshed.profile_arn !== 'string' || !refreshed.profile_arn.trim()) throw new Error('认证服务未返回 Kiro CLI 所需的 profileArn，未保存账号。请重新导出完整凭据或使用官方登录。');
  }
  return { ...imported, expiresAt, snapshot: { ...imported.snapshot, auth: imported.snapshot.auth.map(row => row === tokenRow
    ? { ...row, value: Buffer.from(JSON.stringify(refreshed)).toString('hex') } : row) } };
}

// Accept the manager's export envelope, an account array, or existing flat JSON.
// Each saved account uses the same CLI import path; a failed item cannot hide
// the result of items already saved. No account is activated during import.
export async function importAccountJson(text, accounts) {
  const value = parseJson(text);
  const items = Array.isArray(value) ? value : value?.accounts;
  if (items === undefined) return accounts.import(parseAccountJson(text));
  if (!Array.isArray(items) || !items.length) throw new Error('导出文件中没有账号。');
  const accountIds = [], messages = [];
  let failedImports = 0;
  for (const [index, item] of items.entries()) {
    try {
      const result = await accounts.import(parseAccountJson(JSON.stringify(item)));
      accountIds.push(result.accountId);
      messages.push(`第 ${index + 1} 项：成功 · ${result.message}`);
    } catch (error) {
      failedImports++;
      messages.push(`第 ${index + 1} 项：失败 · ${error.message}`);
    }
  }
  return { accountIds, failedImports, message: `导入完成：成功 ${accountIds.length}，未导入 ${failedImports}。\n${messages.join('\n')}` };
}

export async function readAccountJsonInput(stream) {
  const chunks = []; let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk); size += bytes.length;
    if (size > 1024 * 1024) throw new Error('JSON 内容不能超过 1 MB。');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function readAccountJsonText(path) {
  let file, text;
  try {
    file = await open(path, 'r');
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error();
    const bytes = Buffer.alloc(1024 * 1024 + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead > 1024 * 1024) throw new Error();
    text = bytes.subarray(0, bytesRead).toString('utf8');
  } catch { throw new Error('无法读取账号文件，请选择小于 1 MB 的 JSON 或文本文件。'); }
  finally { await file?.close(); }
  return text;
}

export async function readAccountJson(path) { return parseAccountJson(await readAccountJsonText(path)); }
