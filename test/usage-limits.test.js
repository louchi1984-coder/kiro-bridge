import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { usageRequest, usageSummary, getUsageLimits } from '../src/desktop/usage-limits.js';

const row = (key, value) => ({ key, value: Buffer.from(JSON.stringify(value)).toString('hex') });
const snapshot = { auth: [row('kirocli:odic:token', { access_token: 'test-secret', region: 'us-east-1' })], state: [] };
const body = { subscriptionInfo: { subscriptionTitle: 'KIRO PRO' }, nextDateReset: 1793491200,
  usageBreakdownList: [{ resourceType: 'CREDIT', currentUsage: 100, currentUsageWithPrecision: 100.25, usageLimit: 1000,
    freeTrialInfo: { currentUsage: 1, usageLimit: 50, freeTrialStatus: 'EXPIRED' }, bonuses: [{ currentUsage: 2, usageLimit: 20, status: 'ACTIVE' }] }] };

test('usage uses the selected snapshot profile region and does not require a fabricated Builder ID profile', () => {
  assert.deepEqual(usageRequest(snapshot).body, {});
  assert.equal(usageRequest(snapshot).url, 'https://codewhisperer.us-east-1.amazonaws.com/');
  const profileArn = 'arn:aws:codewhisperer:eu-central-1:123:profile/example';
  const social = { auth: [row('kirocli:social:token', { access_token: 'social-secret', profile_arn: profileArn })] };
  assert.equal(usageRequest(social).url, 'https://q.eu-central-1.amazonaws.com/');
  assert.deepEqual(usageRequest(social).body, { profileArn });
  const withState = { ...snapshot, state: [row('api.codewhisperer.profile', { arn: profileArn })] };
  assert.deepEqual(usageRequest(withState).body, { profileArn });
  assert.throws(() => usageRequest({ auth: [{ key: 'kirocli:odic:token', value: Buffer.from('private-invalid-secret').toString('hex') }] }), error => !error.message.includes('private-invalid-secret'));
});

test('summary preserves precision, separates trial and bonus, and does not invent missing balances', () => {
  const summary = usageSummary(body);
  assert.match(summary, /100\.25/); assert.match(summary, /1,000/);
  assert.match(summary, /试用.*EXPIRED/); assert.match(summary, /赠送.*ACTIVE/);
  assert.match(summary, /重置/);
  assert.match(usageSummary({ usageBreakdownList: [{ resourceType: 'CREDIT' }] }), /已用 未知 · 套餐额度 未知/);
  assert.throws(() => usageSummary({}), /未返回额度/);
});

function fakeSpawn(response, status = 200, code = 0) {
  const record = {};
  record.spawn = (command, args, options) => {
    Object.assign(record, { command, args, options });
    const child = new EventEmitter(); child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
    record.input = ''; child.stdin.on('data', chunk => { record.input += chunk; });
    child.stdin.on('finish', () => { child.stdout.write(`${JSON.stringify(response)}\n${status}`); child.emit('close', code); });
    return child;
  };
  return record;
}
test('quota transport uses proxy, passes bearer only on stdin, and returns sanitized display fields', async () => {
  const fake = fakeSpawn(body), env = { HTTPS_PROXY: 'http://127.0.0.1:7892' };
  const result = await getUsageLimits(snapshot, { env, spawnProcess: fake.spawn });
  assert.match(result.summary, /KIRO PRO/);
  assert.equal(fake.options.env, env);
  assert.equal(fake.args[0], '-q'); assert.ok(!fake.args.includes('--location'));
  assert.ok(!JSON.stringify(fake.args).includes('test-secret'));
  assert.match(fake.input, /Authorization: Bearer test-secret/);
  assert.ok(!JSON.stringify(result).includes('test-secret'));
});
test('HTTP and transport failures never expose upstream response or token', async () => {
  for (const fake of [fakeSpawn({ message: 'test-secret' }, 401), fakeSpawn({}, 200, 7)]) {
    await assert.rejects(getUsageLimits(snapshot, { env: {}, spawnProcess: fake.spawn }), error => /额度查询/.test(error.message) && !error.message.includes('test-secret'));
  }
});
