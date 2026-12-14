import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
// Explicit environment settings win; otherwise re-read the OS for each operation.
export async function proxySettings(env = process.env, { run = exec, platform = process.platform } = {}) {
  const result = {};
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) result[name] = result[name.toLowerCase()] = env[name] || env[name.toLowerCase()] || '';
  const bypass = [env.NO_PROXY, env.no_proxy, 'localhost', '127.0.0.1', '::1'].filter(Boolean);
  if (!result.HTTP_PROXY && !result.HTTPS_PROXY && !result.ALL_PROXY && platform === 'darwin') {
    let stdout;
    try { ({ stdout } = await run('/usr/sbin/scutil', ['--proxy'], { timeout: 3000, maxBuffer: 65536 })); }
    catch { throw new Error('无法读取 macOS 系统代理，请检查系统网络设置。'); }
    const fields = Object.fromEntries([...stdout.matchAll(/^\s*([A-Za-z]\w*)\s*:\s*([^\r\n]+)$/gm)].map(match => [match[1], match[2].trim()]));
    const address = name => {
      if (fields[`${name}Enable`] !== '1') return '';
      const host = fields[`${name}Proxy`], port = Number(fields[`${name}Port`]);
      if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('系统 HTTP/HTTPS 代理地址无效。');
      return new URL(`http://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`).href.replace(/\/$/, '');
    };
    result.HTTP_PROXY = address('HTTP');
    result.HTTPS_PROXY = address('HTTPS') || result.HTTP_PROXY;
    result.ALL_PROXY = result.HTTPS_PROXY || result.HTTP_PROXY;
    if (!result.ALL_PROXY && (fields.ProxyAutoConfigEnable === '1' || fields.ProxyAutoDiscoveryEnable === '1' || fields.SOCKSEnable === '1')) throw new Error('当前系统仅配置 PAC 或 SOCKS，请启用 VPN 的 HTTP/HTTPS 代理，或手动指定 HTTPS_PROXY。');
    for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) result[name.toLowerCase()] = result[name];
    const exceptions = stdout.match(/ExceptionsList\s*:\s*<array>\s*\{([^}]+)\}/)?.[1] ?? '';
    bypass.push(...[...exceptions.matchAll(/\d+\s*:\s*([^\r\n]+)/g)].map(match => match[1].trim()));
  }
  if (!result.HTTP_PROXY && !result.HTTPS_PROXY && !result.ALL_PROXY && platform === 'win32') {
    let stdout;
    try { ({ stdout } = await run('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], { timeout: 3000, maxBuffer: 65536, windowsHide: true })); }
    catch { throw new Error('无法读取 Windows 系统代理，请检查系统网络设置。'); }
    const fields = Object.fromEntries([...stdout.matchAll(/^\s*(\w+)\s+REG_\w+\s+([^\r\n]*)$/gm)].map(match => [match[1].toLowerCase(), match[2].trim()]));
    if (Number(fields.proxyenable) === 1 && fields.proxyserver) {
      const server = fields.proxyserver;
      const protocols = server.includes('=') ? Object.fromEntries(server.split(';').filter(Boolean).map(value => { const index = value.indexOf('='); return [value.slice(0, index).trim().toLowerCase(), value.slice(index + 1).trim()]; })) : { http: server, https: server };
      const address = value => {
        if (!value) return '';
        let url;
        try { url = new URL(value.includes('://') ? value : `http://${value}`); } catch { throw new Error('系统 HTTP/HTTPS 代理地址无效。'); }
        if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) throw new Error('系统 HTTP/HTTPS 代理地址无效。');
        return url.href.replace(/\/$/, '');
      };
      result.HTTP_PROXY = address(protocols.http);
      result.HTTPS_PROXY = address(protocols.https) || result.HTTP_PROXY;
      result.ALL_PROXY = result.HTTPS_PROXY || result.HTTP_PROXY;
      if (!result.ALL_PROXY && protocols.socks) throw new Error('当前系统仅配置 SOCKS，请启用 VPN 的 HTTP/HTTPS 代理，或手动指定 HTTPS_PROXY。');
      bypass.push(...(fields.proxyoverride ?? '').split(';').filter(value => value && value.toLowerCase() !== '<local>'));
    }
    if (!result.ALL_PROXY && fields.autoconfigurl) throw new Error('当前系统仅配置 PAC，请启用 VPN 的 HTTP/HTTPS 代理，或手动指定 HTTPS_PROXY。');
    for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) result[name.toLowerCase()] = result[name];
  }
  result.NO_PROXY = result.no_proxy = [...new Set(bypass.flatMap(value => value.split(',')).map(value => value.trim()).filter(Boolean))].join(',');
  return result;
}
