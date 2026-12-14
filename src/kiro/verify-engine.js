import { dirname } from 'node:path';
import { AcpClient } from './acp-client.js';

// Both platforms must verify the publisher before calling this function.
export async function verifyEngine(command, expected, env, run, createClient = options => new AcpClient(options)) {
  const options = { env, windowsHide: true, timeout: 120000, maxBuffer: 65536 };
  const { stdout } = await run(command, ['--version'], options);
  const version = /^kiro-cli(?:-chat)? (\d+\.\d+\.\d+)$/.exec(stdout.trim())?.[1];
  if (!version || expected !== undefined && expected !== version) throw new Error('Kiro CLI 版本校验失败，保留当前版本。');
  const args = ['acp', '--agent-engine', 'v2'];
  const client = createClient({ command, args, cwd: dirname(command), env, timeout: 15000 });
  let result;
  try {
    result = await client.initialize();
  } catch (error) {
    // Official CLI may require login before initialize. Never treat a generic
    // crash or an unsupported flag as a successful handshake.
    if (!error.crashed || !/^Not logged in\. Set the KIRO_API_KEY environment variable or run .?kiro-cli login.? first\.$/i.test(client.stderrTail?.trim())) throw error;
    const help = await run(command, [...args, '--help'], options);
    if (!/--agent-engine\b[\s\S]*?\bv2\b/.test(help.stdout)) throw new Error('Kiro CLI 未声明支持 ACP v2。');
    return version;
  } finally { await client.close(); }
  if (result?.protocolVersion !== 1 || result.agentInfo?.version && result.agentInfo.version !== version) throw new Error('Kiro CLI 的 ACP v2 启动方式不兼容。');
  return version;
}
