import { spawn } from 'node:child_process';

export function postOidcToken(region, body, options) {
  if (!/^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(region)) throw new Error('无效的认证区域。');
  const suffix = region.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com';
  return postToken(`https://oidc.${region}.${suffix}/token`, body, [], options);
}

export function postSocialToken(body, options) {
  return postToken('https://prod.us-east-1.auth.desktop.kiro.dev/refreshToken', body, ['--header', 'User-Agent: Kiro-CLI'], options);
}

// Use the Kiro proxy environment, fixed authentication hosts and stdin secrets.
// Disable curlrc and redirects so credentials cannot be sent to another host.
function postToken(endpoint, body, headers, { env, spawnProcess = spawn }) {
  const args = ['-q', '--silent', '--show-error', '--proto', '=https', '--connect-timeout', '10', '--max-time', '30',
    '--max-filesize', '1048576', '--request', 'POST', '--header', 'Content-Type: application/json',
    ...headers, '--data-binary', '@-', '--write-out', '\n%{http_code}', endpoint];
  return new Promise((resolve, reject) => {
    const child = spawnProcess(process.platform === 'win32' ? 'curl.exe' : '/usr/bin/curl', args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let size = 0, output = [], failed = false;
    const fail = () => { if (!failed) { failed = true; clearTimeout(timer); child.kill(); reject(new Error('认证网络请求失败。')); } };
    const timer = setTimeout(fail, 35000);
    child.on('error', fail); child.stdin.on('error', fail);
    child.stderr.on('data', () => {});
    child.stdout.on('data', chunk => { size += chunk.length; if (size > 1024 * 1024) fail(); else output.push(chunk); });
    child.on('close', code => {
      clearTimeout(timer); if (failed) return;
      if (code !== 0) { fail(); return; }
      try {
        const text = Buffer.concat(output).toString('utf8'), split = text.lastIndexOf('\n');
        const status = Number(text.slice(split + 1));
        if (split < 0 || !Number.isInteger(status) || status < 100 || status > 599) throw new Error();
        let body; try { body = JSON.parse(text.slice(0, split)); } catch { if (status === 200) throw new Error(); }
        resolve({ status, body });
      } catch { fail(); }
    });
    child.stdin.end(JSON.stringify(body));
  });
}
