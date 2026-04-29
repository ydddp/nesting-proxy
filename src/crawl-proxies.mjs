// src/crawl-proxies.mjs
// SOCKS5 代理爬虫核心 — 纯逻辑，无 console 输出，无源健康追踪
import { withConcurrency, tcpProbe } from './utils.mjs';
import { validateProxy } from './proxy-validation.mjs';
import { authHeaders } from './auth.mjs';

// ── 源列表 ────────────────────────────────────────────────────────

export const FAST_SOURCES = [
  'https://raw.githubusercontent.com/ProxyScraper/ProxyScraper/main/socks5.txt',
  'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt',
  'https://raw.githubusercontent.com/prxchk/proxy-list/main/socks5.txt',
  'https://cdn.jsdelivr.net/gh/sunny9577/proxy-scraper/generated/socks5_proxies.txt',
  'https://api.proxyscrape.com/v2/?request=getproxies&protocol=socks5&timeout=10000&country=all',
];

export const SLOW_SOURCES = [
  'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks5.txt',
  'https://cdn.jsdelivr.net/gh/databay-labs/free-proxy-list/socks5.txt',
  'https://cdn.jsdelivr.net/gh/Anonym0usWork1221/Free-Proxies/proxy_files/socks5_proxies.txt',
  'https://cdn.jsdelivr.net/gh/vakhov/fresh-proxy-list/socks5.txt',
  'https://cdn.jsdelivr.net/gh/hookzof/socks5_list/proxy.txt',
  'https://cdn.jsdelivr.net/gh/proxy4parsing/proxy-list/socks5.txt',
  'https://raw.githubusercontent.com/jetkai/proxy-list/main/online-proxies/txt/proxies-socks5.txt',
  'https://raw.githubusercontent.com/roosterkid/openproxylist/main/SOCKS5_RAW.txt',
  'https://raw.githubusercontent.com/ShiftyTR/Proxy-List/master/socks5.txt',
];

export const ALL_SOURCES = [...FAST_SOURCES, ...SLOW_SOURCES];

const IP_PORT_RE = /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}:\d{1,5}\b/g;
const FETCH_TIMEOUT = 15000;

// ── 工具函数 ──────────────────────────────────────────────────────

export function extractProxies(text) {
  return [...new Set(text.match(IP_PORT_RE) || [])];
}

export function formatOutput(proxies) {
  return proxies.join('\n')
    + `\n# Generated at ${new Date().toISOString()} | ${proxies.length} SOCKS5 proxies\n`;
}

export function urlLabel(url) {
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    if (u.hostname.includes('jsdelivr')) return parts.slice(1, 3).join('/');
    if (u.hostname.includes('github')) return parts.slice(0, 2).join('/');
    return u.hostname;
  } catch {
    return url.slice(0, 40);
  }
}

export async function fetchSource(url, workerUrl, token) {
  try {
    const res = await fetch(workerUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders(token) },
      body: JSON.stringify({ target_url: url, method: 'GET' }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    return extractProxies((data.body || '').trim());
  } catch (e) {
    throw new Error(`${urlLabel(url)}: ${e.message}`);
  }
}

/**
 * 爬取并验证 SOCKS5 代理（纯逻辑版本，无日志输出）
 * @param {Object} opts
 * @param {string} opts.workerUrl - CF Worker /proxy 端点（必填）
 * @param {string[]} [opts.sources] - 代理源 URL
 * @param {boolean} [opts.fastOnly=false] - 仅 fast 源
 * @param {number} [opts.concurrency=200] - TCP 验证并发
 * @param {number} [opts.timeout=3000] - TCP 验证超时 ms
 * @param {string} [opts.token] - Worker 鉴权 token
 * @param {'tcp'|'connect'|'health'} [opts.validation='connect'] - 代理验证模式
 * @param {(done: number, total: number, passed: number) => void} [opts.onProgress]
 * @param {(url: string, count: number) => void} [opts.onSource] - 每源完成回调
 * @param {(url: string, error: Error) => void} [opts.onSourceError] - 源失败回调
 * @returns {Promise<string[]>} 'socks5://ip:port' 数组
 */
export async function crawlProxies({
  workerUrl, sources, fastOnly, concurrency, timeout, token, validation = 'connect', onProgress, onSource, onSourceError,
}) {
  if (!workerUrl) throw new Error('workerUrl is required');

  const srcList = sources || (fastOnly ? FAST_SOURCES : ALL_SOURCES);
  const conc = concurrency || 200;
  const tcpTimeout = timeout || 3000;
  const workerHost = new URL(workerUrl).hostname;

  const allProxies = new Set();

  for (const url of srcList) {
    try {
      const proxies = await fetchSource(url, workerUrl, token);
      for (const p of proxies) allProxies.add(p);
      if (onSource) onSource(url, proxies.length);
    } catch (e) {
      if (onSourceError) onSourceError(url, e);
    }
  }

  const proxyList = [...allProxies];
  if (proxyList.length === 0) return [];

  let done = 0;
  let passed = 0;

  const working = await withConcurrency(proxyList, conc, async (proxy) => {
    const [ip, portStr] = proxy.split(':');
    const port = Number(portStr);
    if (!port || port > 65535) {
      done++;
      if (onProgress) onProgress(done, proxyList.length, passed);
      return null;
    }
    const proxyInfo = {
      protocol: 'socks5',
      host: ip,
      port,
      url: `socks5://${ip}:${port}`,
    };
    const ok = validation === 'tcp'
      ? await tcpProbe(ip, port, tcpTimeout)
      : await validateProxy(proxyInfo, { workerHost, validation, timeout: tcpTimeout, token });
    done++;
    if (ok) passed++;
    if (onProgress) onProgress(done, proxyList.length, passed);
    return ok ? proxyInfo.url : null;
  });

  return working;
}
