// Explicit macOS integration test. Creates/removes only its own dummy vault entry.
// Does not read or modify any kirocli:* credential or account metadata.
import { createCredentials } from '../src/desktop/credentials.js';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
const root = new URL('..', import.meta.url).pathname;
const credentials = createCredentials({ root, home: homedir() });
const id = 'self-test-' + randomUUID();
try {
  await credentials.put(id, { testOnly: true, value: 'invalid-placeholder-not-a-token' });
  assert.deepEqual(await credentials.get(id), { testOnly: true, value: 'invalid-placeholder-not-a-token' });
  await credentials.put(id, { testOnly: true, value: 'updated-placeholder' });
  assert.equal((await credentials.get(id)).value, 'updated-placeholder');
  console.log('macOS Keychain create/read/update passed with dummy data');
} finally { await credentials.remove(id); }
await assert.rejects(credentials.get(id), /未找到/);
console.log('Dummy entry removed; no existing Kiro credentials accessed.');
