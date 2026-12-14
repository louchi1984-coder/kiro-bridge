import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const home = process.env.KIRO_HOME;
const settings = join(home, 'settings/cli.json');
const config = JSON.parse(await readFile(settings, 'utf8'));
await writeFile(process.env.KB_MODEL_FIXTURE_REPORT, JSON.stringify({
  argv: process.argv.slice(2), home: process.env.HOME, userProfile: process.env.USERPROFILE,
  data: process.env.KIRO_DATA_DIR, kiroHome: home, config,
  entries: await readdir(home), homeMode: (await stat(home)).mode & 0o777,
  settingsMode: (await stat(join(home, 'settings'))).mode & 0o777, configMode: (await stat(settings)).mode & 0o777
}));
const endpoint = config['api.cps.service']?.endpoint;
if (!endpoint) throw new Error('Fixture CLI did not receive a private CPS endpoint.');
const response = await fetch(endpoint, { method: 'POST', headers: { 'x-fixture-authorization': 'fixture-only' }, body: '{"modelList":true}' });
if (!response.ok) throw new Error('Fixture CPS request failed.');
const body = await response.text();
if (process.env.KB_MODEL_FIXTURE_MODE === 'cli-failure') { process.stderr.write('fixture CLI failed\n'); process.exit(17); }
process.stdout.write(process.env.KB_MODEL_FIXTURE_MODE === 'invalid-json' ? '{invalid model JSON' : body);
