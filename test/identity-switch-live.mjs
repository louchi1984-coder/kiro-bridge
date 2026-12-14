import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createController } from '../src/desktop/control.mjs';

if (process.env.KB_LIVE !== '1' || !process.argv.includes('--approved')) throw new Error('Requires KB_LIVE=1 and explicit approval for account switching.');
const root = resolve(import.meta.dirname, '..'), data = join(root, 'work/data');
const state = JSON.parse(await readFile(join(data, 'accounts.json')));
if (state.pending) throw new Error('Pending account operation; not probing.');
const target = state.accounts.find(a => a.imported);
if (!target) throw new Error('No imported target.');
const secrets = [];
for (const account of state.accounts) {
  const snapshot = JSON.parse(await readFile(join(data, 'account-credentials', `${account.id}.json`)));
  for (const row of snapshot.auth) {
    try {
      const value = JSON.parse(Buffer.from(row.value, 'hex').toString());
      for (const [key, val] of Object.entries(value)) if (typeof val === 'string' && /token|secret|client_id/.test(key)) secrets.push(val);
    } catch {}
  }
}
function redact(text) {
  let result = String(text ?? '');
  for (const secret of secrets.sort((a, b) => b.length - a.length)) if (secret) result = result.split(secret).join('[REDACTED]');
  return result.replace(/\x1b\[[0-9;]*m/g, '').replace(/[\w.+-]+@[\w.-]+/g, '[EMAIL]').replace(/[A-Za-z0-9_+/=-]{70,}/g, '[OPAQUE]').slice(0, 3000);
}
const observations = [], exec = promisify(execFile);
const run = async (command, args, options) => {
  if (process.argv.includes('--chat-identity') && command === 'kiro-cli' && args[0] === 'whoami') command = 'kiro-cli-chat';
  try {
    const result = await exec(command, args, options);
    if (['kiro-cli', 'kiro-cli-chat'].includes(command) && args[0] === 'whoami' && args.includes('json')) {
      let parsed; try { parsed = JSON.parse(result.stdout); } catch {}
      observations.push(parsed ? { command, fields: Object.keys(parsed), accountType: parsed.accountType, emailPresent: typeof parsed.email === 'string',
        emailMatchesTarget: parsed.email?.toLowerCase() === target.email.toLowerCase() } : { nonJsonOutput: redact(result.stdout) });
    }
    return result;
  } catch (error) {
    if (['kiro-cli', 'kiro-cli-chat'].includes(command) && args[0] === 'whoami') observations.push({ command, code: error.code, killed: error.killed, stderr: redact(error.stderr), stdout: redact(error.stdout) });
    throw error;
  }
};
let result;
try { result = await createController({ root, run })('switchAccount', target.id); }
catch (error) { result = { error: redact(error.message) }; }
const output = { result, observations };
await writeFile(join(root, 'work/identity-diagnosis', process.argv.includes('--chat-identity') ? 'chat-result.json' : 'result.json'), JSON.stringify(output, null, 2), { mode: 0o600 });
console.log(JSON.stringify(output));
