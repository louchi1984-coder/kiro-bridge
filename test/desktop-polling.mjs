// Exercise the actual Swift model with a local fixture backend; no Kiro/auth calls.
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
const root = resolve(import.meta.dirname, '..'), temp = await mkdtemp(join(tmpdir(), 'kb-polling-'));
try {
  const app = join(temp, 'Test.app/Contents'), backend = join(temp, 'src/desktop');
  await mkdir(join(app, 'MacOS'), { recursive: true }); await mkdir(join(app, 'Resources')); await mkdir(backend, { recursive: true });
  await writeFile(join(app, 'Info.plist'), '<plist version="1.0"><dict><key>CFBundleExecutable</key><string>PollingTests</string><key>CFBundleIdentifier</key><string>local.kirobridge.polling-tests</string></dict></plist>');
  await writeFile(join(app, 'Resources/launcher.json'), JSON.stringify({ root: temp, node: process.execPath }));
  await writeFile(join(backend, 'control.mjs'), `import { readFile, appendFile } from 'node:fs/promises';
const action = process.argv[2], root = process.argv[3];
const scenario = JSON.parse(await readFile(root + '/scenario.json', 'utf8'))[action];
await appendFile(root + '/calls.txt', action + '\\n');
await new Promise(r => setTimeout(r, scenario?.delay ?? 0));
console.log(JSON.stringify(scenario?.reply ?? {ok:true}));`);
  const source = await readFile(join(root, 'src/desktop/BridgeApp.swift'), 'utf8');
  await writeFile(join(temp, 'BridgeModel.swift'), source.slice(0, source.indexOf('@main enum Main')));
  const binary = join(app, 'MacOS/PollingTests');
  execFileSync('/usr/bin/swiftc', ['-parse-as-library', join(temp, 'BridgeModel.swift'), join(root, 'src/desktop/UsagePresentation.swift'), join(root, 'test/desktop-polling.swift'), '-o', binary, '-framework', 'SwiftUI', '-framework', 'AppKit'], { stdio: 'inherit' });
  execFileSync(binary, [temp], { stdio: 'inherit', timeout: 15000 });
} finally { await rm(temp, { recursive: true, force: true }); }
