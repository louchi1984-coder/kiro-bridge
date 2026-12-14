import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseAccountJson, readAccountJson, readAccountJsonInput, refreshImportedAccount } from '../src/desktop/import-account.js';
import { postOidcToken, postSocialToken } from '../src/desktop/oidc.js';
import { Readable } from 'node:stream';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { createController } from '../src/desktop/control.mjs';
import { spawnSync } from 'node:child_process';
import { accountIdentity } from '../src/desktop/accounts.js';

const value = { authMethod: 'IdC', provider: 'BuilderId', email: 'test@example.test', region: 'us-east-1',
  accessToken: 'private-access', refreshToken: 'private-refresh', clientId: 'private-client', clientSecret: 'private-secret', expiresAt: '2099-01-01T00:00:00Z' };
const parse = updates => parseAccountJson(JSON.stringify({ ...value, ...updates }));
const records = result => Object.fromEntries(result.snapshot.auth.map(row => [row.key, JSON.parse(Buffer.from(row.value, 'hex').toString())]));
const secretWithExpiry = expirationTimestamp => `header.${Buffer.from(JSON.stringify({ serialized: JSON.stringify({ expirationTimestamp }) })).toString('base64url')}.signature`;
const social = { authMethod: 'social', provider: 'Google', email: 'social@example.test', region: 'us-east-1',
  accessToken: 'private-social-access', refreshToken: 'private-social-refresh', expiresAt: 1791733847679 };
const parseSocial = updates => parseAccountJson(JSON.stringify({ ...social, ...updates }));
test('GitHub social export matches CLI identity and refreshes without retaining unrelated secrets', async () => {
  const input = { ...social, provider: 'Github', authMethod: 'social', profileArn: 'test-profile', password: 'do-not-save', sessionSnapshot: { secret: 'do-not-save' } };
  const imported = parseAccountJson(JSON.stringify(input));
  assert.equal(imported.account.provider, 'GitHub');
  assert.equal(imported.account.id, accountIdentity({ accountType: 'Social', provider: 'GitHub', email: input.email }).id);
  assert.equal(records(imported)['kirocli:social:token'].provider, 'github');
  assert.ok(!JSON.stringify(imported).includes('do-not-save'));
  const refreshed = await refreshImportedAccount(imported, async (_region, body, method) => {
    assert.equal(method, 'social'); assert.equal(body.refreshToken, input.refreshToken);
    return { status: 200, body: { accessToken: 'new-access', refreshToken: 'rotated', expiresIn: 3600 } };
  }, () => Date.parse('2026-11-22T00:00:00Z'));
  assert.equal(records(refreshed)['kirocli:social:token'].provider, 'github');
  assert.equal(records(refreshed)['kirocli:social:token'].refresh_token, 'rotated');
  assert.equal(records(refreshed)['kirocli:social:token'].profile_arn, 'test-profile');
  assert.equal(parseAccountJson(JSON.stringify({ ...input, authMethod: undefined })).account.provider, 'GitHub');
  assert.equal(parseAccountJson(JSON.stringify({ ...input, expiresAt: '2026-11-22T04:33:41.071.000Z' })).expiresAt, '2026-11-22T04:33:41.071Z');
  assert.equal(parseAccountJson(JSON.stringify({ ...input, expiresAt: '2026-11-22T04:33:41.071.123Z' })).expiresAt, null);
});
test('equivalent camelCase and CLI snake_case fields produce the same credentials', () => {
  for (const input of [value, { ...social, profileArn: 'test-profile' }]) {
    const snake = Object.fromEntries(Object.entries(input).map(([key, v]) => [key.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`), v]));
    assert.deepEqual(parseAccountJson(JSON.stringify(snake)), parseAccountJson(JSON.stringify(input)));
  }
  assert.deepEqual(parse({ authMethod: ' idc ', provider: ' builderid ', oauthFlow: 'devicecode' }), parse({}));
  assert.deepEqual(parseSocial({ authMethod: 'SOCIAL', provider: ' google ', region: undefined }), parseSocial({}));
  assert.deepEqual(parse({ authMethod: undefined, provider: undefined }), parse({}));
  assert.deepEqual(parseSocial({ authMethod: undefined }), parseSocial({}));
});
test('optional export metadata accepts common formats and never invents an expiry', async () => {
  const imported = parse({ email: 'name@internal', expiresAt: 'not-a-date', clientSecretExpiresAt: 'unknown', oauthFlow: 'device_code', scopes: 'scope:a, scope:b' });
  const rows = records(imported);
  assert.equal(imported.expiresAt, null);
  assert.equal(rows['kirocli:odic:device-registration'].client_secret_expires_at, null);
  assert.equal(rows['kirocli:odic:token'].oauth_flow, 'DeviceCode');
  assert.deepEqual(rows['kirocli:odic:token'].scopes, ['scope:a', 'scope:b']);
  const refreshed = await refreshImportedAccount(imported, async () => ({ status: 200, body: { accessToken: 'fresh', expiresIn: 3600 } }));
  assert.equal(records(refreshed)['kirocli:odic:token'].access_token, 'fresh');
  const missingExpiry = parse({ expiresAt: -1 });
  assert.equal(missingExpiry.expiresAt, null);
});
test('unusable optional metadata can be recovered through refresh', async () => {
  const builder = parse({ accessToken: 123, scopes: [42], expiresAt: '2099-01-01T00:00:00Z' });
  assert.equal(records(builder)['kirocli:odic:token'].access_token, null);
  assert.equal(records(builder)['kirocli:odic:token'].scopes, null);
  assert.match(builder.warning, /scopes/);
  const refreshed = await refreshImportedAccount(builder, async () => ({ status: 200, body: { accessToken: 'fresh', expiresIn: 3600 } }));
  assert.equal(records(refreshed)['kirocli:odic:token'].access_token, 'fresh');
  const social = parseSocial({ profileArn: 42, expiresAt: '2099-01-01T00:00:00Z' });
  const refreshedSocial = await refreshImportedAccount(social, async () => ({ status: 200, body: { accessToken: 'fresh', expiresIn: 3600, profileArn: 'valid-profile' } }));
  assert.equal(records(refreshedSocial)['kirocli:social:token'].profile_arn, 'valid-profile');
});
test('nested credentials can supply email and inherit the enclosing region and profile', () => {
  const { email, region, ...credentials } = value;
  assert.deepEqual(parseAccountJson(JSON.stringify({ region, credentials: { ...credentials, email } })), parse({}));
  const socialInput = { region: 'us-east-1', profile_arn: 'test-profile', credentials: { ...social, email: social.email } };
  assert.equal(records(parseAccountJson(JSON.stringify(socialInput)))['kirocli:social:token'].profile_arn, 'test-profile');
});
test('both login types accept seconds, milliseconds, numeric strings and ISO time zones', () => {
  const ms = Date.parse('2026-10-12T00:00:00Z');
  for (const expiresAt of [ms, ms / 1000, String(ms), String(ms / 1000), '2026-10-12T08:00:00+08:00']) {
    assert.equal(parse({ expiresAt }).expiresAt, '2026-10-12T00:00:00.000Z');
    assert.equal(parseSocial({ expiresAt }).expiresAt, '2026-10-12T00:00:00.000Z');
  }
});
test('missing access token or expiry is obtained by refresh rather than rejecting the export', async () => {
  for (const parseInput of [parse, parseSocial]) {
    for (const updates of [{ expiresAt: undefined }, { expiresAt: '' }, { accessToken: undefined, expiresAt: '2099-01-01T00:00:00Z' }, { accessToken: '', expiresAt: undefined }]) {
      let calls = 0;
      const imported = parseInput(updates);
      const refreshed = await refreshImportedAccount(imported, async (_region, body) => {
        calls++; assert.ok(body.refreshToken);
        return { status: 200, body: { accessToken: 'refreshed-access', expiresIn: 3600, profileArn: 'test-profile' } };
      }, () => Date.parse('2026-10-12T00:00:00Z'));
      assert.equal(calls, 1);
      assert.equal(refreshed.expiresAt, '2026-10-12T01:00:00.000Z');
      assert.equal(Object.values(records(refreshed))[0].access_token, 'refreshed-access');
    }
  }
});
test('Google export with millisecond expiry needs no OIDC registration', () => {
  const result = parseSocial({});
  assert.equal(result.account.provider, 'Google');
  assert.equal(result.expiresAt, new Date(social.expiresAt).toISOString());
  assert.equal(result.warning, null);
  assert.deepEqual(Object.keys(records(result)), ['kirocli:social:token']);
  assert.deepEqual(records(result)['kirocli:social:token'], { access_token: social.accessToken,
    refresh_token: social.refreshToken, expires_at: result.expiresAt, provider: 'google', profile_arn: null });
  assert.deepEqual(parseSocial({ profileArn: '' }), result);
  for (const updates of [{ provider: 'unknown' }]) {
    assert.throws(() => parseSocial(updates), error => !error.message.includes('private-'));
  }
});
test('Google refresh obtains missing CLI profile even with a future access-token expiry', async () => {
  const imported = parseSocial({ expiresAt: '2099-01-01T00:00:00Z' }), original = structuredClone(imported);
  const result = await refreshImportedAccount(imported, async (region, body, method) => {
    assert.equal(region, 'us-east-1'); assert.equal(method, 'social');
    assert.deepEqual(body, { refreshToken: social.refreshToken });
    return { status: 200, body: { accessToken: 'new-social-access', refreshToken: 'rotated-social-refresh', expiresIn: 3600, profileArn: 'test-profile' } };
  }, () => Date.parse('2026-10-12T00:00:00Z'));
  const token = records(result)['kirocli:social:token'];
  assert.equal(token.profile_arn, 'test-profile'); assert.equal(token.refresh_token, 'rotated-social-refresh');
  assert.equal(token.expires_at, '2026-10-12T01:00:00.000Z');
  assert.deepEqual(imported, original);
});
test('Google refresh requires a CLI profile and retains existing profile and refresh token', async () => {
  const request = async () => ({ status: 200, body: { accessToken: 'new-social-access', expiresIn: 3600 } });
  await assert.rejects(refreshImportedAccount(parseSocial({}), request), /profileArn/);
  const refreshed = await refreshImportedAccount(parseSocial({ profileArn: 'test-profile' }), request);
  assert.equal(records(refreshed)['kirocli:social:token'].profile_arn, 'test-profile');
  assert.equal(records(refreshed)['kirocli:social:token'].refresh_token, social.refreshToken);
  const valid = parseSocial({ expiresAt: '2099-01-01T00:00:00Z', profileArn: 'test-profile' });
  assert.equal(await refreshImportedAccount(valid, () => assert.fail('unexpected refresh')), valid);
  await assert.rejects(refreshImportedAccount(parseSocial({}), async () => ({ status: 401, body: { message: 'private-social-refresh' } })), e => !e.message.includes('private-'));
});
test('social transport uses fixed Kiro refresh endpoint, proxy and stdin without OIDC fields', async () => {
  const env = { HTTPS_PROXY: 'http://127.0.0.1:7892' }; let input = '';
  await postSocialToken({ refreshToken: 'private-social-refresh' }, { env, spawnProcess(command, args, options) {
    assert.equal(command, '/usr/bin/curl'); assert.equal(options.env, env);
    assert.equal(args.at(-1), 'https://prod.us-east-1.auth.desktop.kiro.dev/refreshToken');
    assert.equal(args[0], '-q'); assert.ok(!args.includes('-L')); assert.ok(!args.includes('--insecure'));
    assert.ok(!args.join(' ').includes('private-')); assert.ok(args.includes('User-Agent: Kiro-CLI'));
    const child = new EventEmitter(); child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
    child.stdin.on('data', chunk => { input += chunk; });
    child.stdin.on('finish', () => { child.stdout.write('{}\n200'); child.emit('close', 0); });
    return child;
  } });
  assert.deepEqual(JSON.parse(input), { refreshToken: 'private-social-refresh' });
});
test('client expiry embedded in IdC client secret is preserved in CLI registration', () => {
  const clientSecret = secretWithExpiry(Date.parse('2027-01-06T14:04:20.581Z') / 1000);
  const result = parse({ clientSecret });
  const registration = records(result)['kirocli:odic:device-registration'];
  assert.equal(registration.client_secret_expires_at, '2027-01-06T14:04:20.581Z');
  assert.equal(registration.client_secret, clientSecret);
  assert.equal(result.warning, null);
});
test('explicit client expiry takes precedence over embedded metadata', () => {
  const result = parse({ clientSecret: secretWithExpiry(1), clientSecretExpiresAt: '2027-02-01T08:00:00+08:00' });
  assert.equal(records(result)['kirocli:odic:device-registration'].client_secret_expires_at, '2027-02-01T00:00:00.000Z');
});
test('invalid or absent embedded expiry stays unknown without fabricating or exposing secrets', () => {
  for (const clientSecret of ['private-secret', 'header.%%%.signature',
    `header.${Buffer.from(JSON.stringify({ serialized: 'private-invalid-json' })).toString('base64url')}.signature`,
    ...[undefined, null, '1799244260', 0, -1, 1e100].map(secretWithExpiry)]) {
    const result = parse({ clientSecret });
    assert.equal(records(result)['kirocli:odic:device-registration'].client_secret_expires_at, null);
    assert.match(result.warning, /无法保证续期/);
    assert.ok(!result.warning.includes(clientSecret));
  }
});
test('refresh preserves embedded registration expiry and rotated refresh token', async () => {
  const imported = parse({ clientSecret: secretWithExpiry(1), expiresAt: '2020-01-01T00:00:00Z' });
  const result = await refreshImportedAccount(imported, async () => ({ status: 200, body: { accessToken: 'new-access', refreshToken: 'rotated', expiresIn: 3600 } }));
  assert.equal(records(result)['kirocli:odic:device-registration'].client_secret_expires_at, '1970-01-01T00:00:01.000Z');
  assert.equal(records(result)['kirocli:odic:token'].refresh_token, 'rotated');
});
test('Builder ID export converts to SQLite token and registration with matching flow', () => {
  const result = parse({ clientSecretExpiresAt: '2099-02-01T00:00:00Z', oauthFlow: 'Pkce', scopes: ['codewhisperer:conversations'] });
  const rows = records(result), token = rows['kirocli:odic:token'], registration = rows['kirocli:odic:device-registration'];
  assert.equal(result.warning, null); assert.equal(token.access_token, value.accessToken);
  assert.equal(registration.client_secret, value.clientSecret); assert.equal(registration.oauth_flow, token.oauth_flow);
  assert.equal(token.start_url, null); assert.deepEqual(token.scopes, ['codewhisperer:conversations']);
  assert.equal(result.snapshot.version, 2); assert.deepEqual(result.snapshot.state, []);
});
test('Builder ID without region uses the existing default and can refresh', async () => {
  for (const region of [undefined, null, '', '  ']) {
    const imported = parse({ region, expiresAt: undefined });
    const rows = records(imported);
    assert.equal(rows['kirocli:odic:token'].region, 'us-east-1');
    assert.equal(rows['kirocli:odic:device-registration'].region, 'us-east-1');
    assert.match(imported.warning, /us-east-1/);
    const refreshed = await refreshImportedAccount(imported, async (actualRegion, request) => {
      assert.equal(actualRegion, 'us-east-1'); assert.equal(request.refreshToken, value.refreshToken);
      return { status: 200, body: { accessToken: 'fake-new-access', expiresIn: 3600 } };
    });
    assert.equal(records(refreshed)['kirocli:odic:token'].region, 'us-east-1');
  }
  assert.equal(records(parse({ region: 'eu-west-1' }))['kirocli:odic:token'].region, 'eu-west-1');
  for (const region of ['not a region', 123]) assert.throws(() => parse({ region }), /region|区域/);
});
test('missing client expiry is never fabricated and always reported', () => {
  const result = parse({});
  assert.match(result.warning, /无法保证续期/);
  assert.equal(records(result)['kirocli:odic:device-registration'].client_secret_expires_at, null);
});
test('malformed and unsupported input is rejected without exposing values', () => {
  for (const updates of [{ refreshToken: null }, { provider: 'Google' }, { authMethod: 'Social' },
    { email: 'invalid' }, { region: 'https://attacker.test' }, { oauthFlow: 'unknown' }]) {
    assert.throws(() => parse(updates), error => !error.message.includes('private-'));
  }
  assert.throws(() => parseAccountJson('{"accessToken":"private-access"'), error => error.message === '内容不是有效的 JSON。');
  assert.throws(() => parseAccountJson('[]'), /单个账号/);
});

test('expired access token with missing registration expiry reaches refresh server and saves rotated token', async () => {
  const imported = parse({ expiresAt: '2020-01-01T00:00:00Z' }), original = structuredClone(imported);
  const now = Date.parse('2026-10-09T00:00:00Z');
  const refreshed = await refreshImportedAccount(imported, async (region, body) => {
    assert.equal(region, 'us-east-1');
    assert.deepEqual(body, { clientId: value.clientId, clientSecret: value.clientSecret, refreshToken: value.refreshToken, grantType: 'refresh_token' });
    return { status: 200, body: { accessToken: 'new-access', refreshToken: 'new-refresh', expiresIn: 3600 } };
  }, () => now);
  assert.equal(refreshed.expiresAt, '2026-10-09T01:00:00.000Z');
  const rows = records(refreshed);
  assert.equal(rows['kirocli:odic:token'].access_token, 'new-access');
  assert.equal(rows['kirocli:odic:token'].refresh_token, 'new-refresh');
  assert.equal(rows['kirocli:odic:device-registration'].client_secret_expires_at, null);
  assert.deepEqual(imported, original, 'refresh must not mutate input before success');
});
test('valid access token skips refresh; expired registration metadata does not prevent server validation', async () => {
  const valid = parse({});
  assert.equal(await refreshImportedAccount(valid, async () => { throw new Error('must not request'); }), valid);
  const imported = parse({ expiresAt: '2020-01-01T00:00:00Z', clientSecretExpiresAt: '2020-01-01T00:00:00Z' });
  const refreshed = await refreshImportedAccount(imported, async () => ({ status: 200, body: { accessToken: 'new-access', expiresIn: 3600 } }));
  assert.equal(records(refreshed)['kirocli:odic:token'].refresh_token, value.refreshToken, 'retain old refresh token when server omits it');
});
test('refresh failures are actionable without exposing server or network secret echoes', async () => {
  const imported = parse({ expiresAt: '2020-01-01T00:00:00Z' });
  for (const [status, error, expected] of [[400, 'invalid_grant', /refreshToken/], [401, 'invalid_client', /客户端凭据/], [429, 'slow_down', /限流/], [302, '', /未能完成/]]) {
    await assert.rejects(refreshImportedAccount(imported, async () => ({ status, body: { error, error_description: 'private-secret' } })), e => expected.test(e.message) && !e.message.includes('private-secret'));
  }
  await assert.rejects(refreshImportedAccount(imported, async () => { throw new Error('private-secret'); }), /代理及网络/);
  for (const body of [null, {}, { accessToken: 'new-access', expiresIn: 0 }, { accessToken: 'new-access', expiresIn: '3600' }, { accessToken: 'new-access', expiresIn: 3600, refreshToken: '' }]) {
    await assert.rejects(refreshImportedAccount(imported, async () => ({ status: 200, body })), /不完整/);
  }
});
test('OIDC transport uses proxy env, stdin secrets, fixed TLS host and no redirects or curlrc', async () => {
  const env = { HTTPS_PROXY: 'http://127.0.0.1:7892' }; let input = '';
  const response = await postOidcToken('us-east-1', { clientSecret: 'private-secret' }, { env, spawnProcess(command, args, options) {
    assert.equal(command, '/usr/bin/curl'); assert.equal(options.env, env);
    assert.equal(args[0], '-q'); assert.ok(!args.includes('-L')); assert.ok(!args.includes('--insecure'));
    assert.equal(args.at(-1), 'https://oidc.us-east-1.amazonaws.com/token');
    assert.ok(!args.join(' ').includes('private-secret'));
    const child = new EventEmitter(); child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
    child.stdin.on('data', chunk => { input += chunk; });
    child.stdin.on('finish', () => { child.stdout.write('{"accessToken":"fake-response"}\n200'); child.emit('close', 0); });
    return child;
  } });
  assert.equal(JSON.parse(input).clientSecret, 'private-secret'); assert.equal(response.status, 200);
  assert.throws(() => postOidcToken('evil.test/path', {}, { env }), /无效/);
});

test('pasted JSON uses the same validator and vault path without file or process calls', async () => {
  const saved = [];
  const controller = createController({ root: '/unused', accountStore: { import: async value => { saved.push(value); return { message: 'saved' }; } },
    run: async () => { throw new Error('unexpected process'); }, request: async () => { throw new Error('unexpected request'); } });
  assert.deepEqual(await controller('importAccountText', JSON.stringify(value)), { message: 'saved' });
  assert.deepEqual(saved, [parse({})]);
  await assert.rejects(controller('importAccountText', 'private-invalid-secret'), /不是有效/);
  assert.equal(saved.length, 1);
});
test('stdin preserves split UTF-8, enforces size limit and never exposes malformed credentials', async () => {
  const bytes = Buffer.from(JSON.stringify({ ...value, note: '中文' }));
  const stream = Readable.from([...bytes].map(byte => Buffer.from([byte])));
  assert.equal(await readAccountJsonInput(stream), bytes.toString());
  await assert.rejects(readAccountJsonInput(Readable.from([Buffer.alloc(1024 * 1024), Buffer.from('x')])), /1 MB/);
  assert.throws(() => parseAccountJson('x'.repeat(1024 * 1024 + 1)), /1 MB/);
  const child = spawnSync(process.execPath, [new URL('../src/desktop/control.mjs', import.meta.url).pathname, 'importAccountText', '/unused'], {
    input: '{"accessToken":"private-invalid-secret"', encoding: 'utf8'
  });
  assert.equal(child.status, 1); assert.equal(JSON.parse(child.stdout).ok, false);
  assert.ok(!(child.stdout + child.stderr).includes('private-invalid-secret'));
});
test('file import supports pasted txt and BOM while limiting size and hiding path errors', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-import-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'account.txt'); await writeFile(file, '\uFEFF' + JSON.stringify(value));
  assert.equal((await readAccountJson(file)).account.email, value.email);
  await writeFile(file, 'x'.repeat(1024 * 1024 + 1));
  await assert.rejects(readAccountJson(file), /小于 1 MB/);
  await assert.rejects(readAccountJson(join(dir, 'private-secret')), error => !error.message.includes('private-secret'));
});
