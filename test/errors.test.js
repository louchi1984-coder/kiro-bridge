import test from 'node:test';
import assert from 'node:assert/strict';
import { errorInfo, errorLogFields } from '../src/api/anthropic.js';
test('errors are classified by source and keep their response mapping', () => {
  const client = Object.assign(new Error('Invalid API key'), { status: 401, type: 'authentication_error' });
  assert.equal(errorInfo(client).source, 'client_key'); assert.equal(errorInfo(client).status, 401);
  assert.equal(errorInfo(Object.assign(new Error('bad'), { status: 400 })).source, 'request');
  assert.equal(errorInfo(Object.assign(new Error('exit'), { crashed: true })).source, 'kiro_exit');
  assert.equal(errorInfo(Object.assign(new Error('spawn kiro-cli ENOENT'), { code: 'ENOENT' })).source, 'kiro_missing');
  const auth = errorInfo(new Error('User is not logged in'));
  assert.equal(auth.source, 'kiro_auth'); assert.equal(auth.type, 'authentication_error'); assert.equal(auth.status, 401);
  assert.equal(errorInfo(new Error('Rate limit exceeded')).source, 'kiro_rate');
  assert.equal(errorInfo(new Error('boom')).source, 'internal');
});
test('request_error log fields include upstream detail only for non-client errors', () => {
  const client = errorLogFields(Object.assign(new Error('Invalid API key sk-SECRET'), { status: 401, type: 'authentication_error' }));
  assert.equal(client.detail, undefined); assert.ok(!JSON.stringify(client).includes('SECRET'));
  const upstream = errorLogFields(new Error('Authentication failed:\n token expired ' + 'x'.repeat(400)));
  assert.equal(upstream.source, 'kiro_auth'); assert.equal(upstream.type, 'authentication_error'); assert.equal(upstream.status, 401);
  assert.ok(upstream.detail.length <= 160); assert.ok(!upstream.detail.includes('\n'));
});

test('Kiro monthly quota hidden in ACP error.data is a permanent readable error', () => {
  const error = Object.assign(new Error('Internal error'), { code: -32603, data: 'Encountered an error in the response stream: The monthly usage limit has been reached (request_id: private-id)' });
  const info = errorInfo(error);
  assert.equal(info.status, 400);
  assert.equal(info.type, 'invalid_request_error');
  assert.equal(info.source, 'kiro_quota');
  assert.equal(info.retry, false);
  assert.match(info.message, /monthly usage limit/);
  assert.ok(!info.message.includes('private-id'));
  assert.equal(errorInfo(Object.assign(new Error('Internal error'), { code: -32603, data: 'dispatch failure' })).status, 502);
});

for (const [detail, source, status, type, message, retry] of [
  ['Encountered an error in the response stream: An unknown error occurred: dispatch failure', 'kiro_network', 502, 'api_error', /connection/i, undefined],
  ['tls handshake eof', 'kiro_network', 502, 'api_error', /connection/i, undefined],
  ["The model 'claude-opus-5.5' is not available. Please use '/model' to select a different model", 'kiro_model', 400, 'invalid_request_error', /model.*unavailable/i, false],
  ['Your User ID (PRIVATE) temporarily is suspended. We detected unusual user activity and locked it as a security precaution.', 'kiro_suspended', 403, 'permission_error', /suspended/i, false],
  ['AccessDeniedException: not authorized to access this resource', 'kiro_permission', 403, 'permission_error', /denied/i, false],
  ['User is not logged in', 'kiro_auth', 401, 'authentication_error', /sign in/i, false],
  ['ModelOverloadedError: service overloaded', 'kiro_overload', 529, 'overloaded_error', /busy/i, undefined],
  ['ThrottlingException: too many requests', 'kiro_rate', 429, 'rate_limit_error', /limit/i, undefined],
]) test(`ACP error data classifies ${source} without exposing private details`, () => {
  for (const data of [detail + ' PRIVATE_TOKEN', { message: detail, token: 'PRIVATE_TOKEN' }]) {
    const error = Object.assign(new Error('Internal error'), { code: -32603, data });
    const info = errorInfo(error);
    assert.equal(info.source, source); assert.equal(info.status, status); assert.equal(info.type, type);
    assert.equal(info.retry, retry); assert.match(info.message, message);
    assert.ok(!JSON.stringify(info).includes('PRIVATE'));
    assert.ok(!JSON.stringify(errorLogFields(error)).includes('PRIVATE'));
  }
});
test('generic transport failures do not claim a ban or a definite proxy fault', () => {
  const info = errorInfo(Object.assign(new Error('Internal error'), { code: -32603, data: 'dispatch failure' }));
  assert.equal(info.source, 'kiro_network'); assert.doesNotMatch(info.message, /suspended|banned/i);
  assert.equal(errorInfo(Object.assign(new Error('Internal error'), { data: { token: 'suspended' } })).source, 'internal');
});
