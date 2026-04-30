// src/crawl-proxies.mjs
// SOCKS5 代理爬虫核心 — 纯逻辑，无 console 输出，无源健康追踪
import { withConcurrency, tcpProbe } from './utils.mjs';
import { validateCloudflareTrace, validateProxy } from './proxy-validation.mjs';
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
    const res = workerUrl
      ? await fetch(workerUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders(token) },
          body: JSON.stringify({ target_url: url, method: 'GET' }),
          signal: AbortSignal.timeout(FETCH_TIMEOUT),
        })
      : await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (workerUrl) {
      const data = await res.json();
      return extractProxies((data.body || '').trim());
    }
    return extractProxies(await res.text());
  } catch (e) {
    throw new Error(`${urlLabel(url)}: ${e.message}`);
  }
}

/**
 * 爬取并验证 SOCKS5 代理（纯逻辑版本，无日志输出）
 * @param {Object} opts
 * @param {string} [opts.workerUrl] - 可选 CF Worker /proxy 端点；未传时本机直接抓源
 * @param {string} [opts.workerHost] - connect/health 验证目标 Worker host
 * @param {string[]} [opts.sources] - 代理源 URL
 * @param {boolean} [opts.fastOnly=false] - 仅 fast 源
 * @param {number} [opts.concurrency=200] - TCP 验证并发
 * @param {number} [opts.timeout=3000] - TCP 验证超时 ms
 * @param {string} [opts.token] - Worker 鉴权 token
 * @param {'tcp'|'connect'|'health'} [opts.validation] - 代理验证模式；有 workerHost 时默认 connect，否则默认 tcp
 * @param {'tcp'|'cloudflare-trace'} [opts.prefilter='tcp'] - Worker 验证前的本机预筛
 * @param {boolean} [opts.detailed=false] - 返回 proxies/sourceStats/proxyMeta 详情
 * @param {(done: number, total: number, passed: number) => void} [opts.onProgress]
 * @param {(url: string, count: number) => void} [opts.onSource] - 每源完成回调
 * @param {(url: string, error: Error) => void} [opts.onSourceError] - 源失败回调
 * @param {(stats: Array<{url: string, fetched: number, alive: number}>) => void} [opts.onSourceHealth]
 * @returns {Promise<string[]|{proxies: string[], sourceStats: object[], proxyMeta: object[]}>}
 */
export async function crawlProxies({
  workerUrl,
  workerHost,
  sources,
  fastOnly,
  concurrency,
  timeout,
  token,
  validation,
  prefilter = 'tcp',
  detailed = false,
  onProgress,
  onSource,
  onSourceError,
  onSourceHealth,
}) {
  const srcList = sources || (fastOnly ? FAST_SOURCES : ALL_SOURCES);
  const conc = concurrency || 200;
  const tcpTimeout = timeout || 3000;
  const targetWorkerHost = workerHost || (workerUrl ? new URL(workerUrl).hostname : null);
  const validationMode = validation || (targetWorkerHost ? 'connect' : 'tcp');

  const allProxies = new Map();
  const sourceStats = srcList.map(url => ({ url, fetched: 0, alive: 0 }));
  const sourceIndex = new Map(sourceStats.map((s, i) => [s.url, i]));

  for (const url of srcList) {
    try {
      const proxies = await fetchSource(url, workerUrl, token);
      sourceStats[sourceIndex.get(url)].fetched = proxies.length;
      for (const p of proxies) {
        if (!allProxies.has(p)) allProxies.set(p, { sources: new Set() });
        allProxies.get(p).sources.add(url);
      }
      if (onSource) onSource(url, proxies.length);
    } catch (e) {
      if (onSourceError) onSourceError(url, e);
    }
  }

  const proxyList = [...allProxies.keys()];
  if (proxyList.length === 0) return finishResult([], sourceStats, [], detailed);
  if (validationMode !== 'tcp' && !targetWorkerHost) {
    throw new Error('workerHost or workerUrl is required for connect/health proxy validation');
  }
  if (!['tcp', 'cloudflare-trace'].includes(prefilter)) {
    throw new Error(`Unsupported proxy prefilter: ${prefilter}`);
  }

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
    let colo = null;
    let ok = false;
    if (prefilter === 'cloudflare-trace') {
      const trace = await validateCloudflareTrace(proxyInfo, { timeout: tcpTimeout });
      ok = trace.ok;
      colo = trace.colo || null;
    } else if (validationMode === 'tcp') {
      ok = await tcpProbe(ip, port, tcpTimeout);
    } else {
      ok = true;
    }

    if (ok && validationMode !== 'tcp') {
      ok = await validateProxy(proxyInfo, {
        workerHost: targetWorkerHost,
        validation: validationMode,
        timeout: tcpTimeout,
        token,
      });
    }

    done++;
    if (ok) {
      passed++;
      for (const source of allProxies.get(proxy).sources) {
        sourceStats[sourceIndex.get(source)].alive++;
      }
    }
    if (onProgress) onProgress(done, proxyList.length, passed);
    return ok ? { url: proxyInfo.url, colo, sources: [...allProxies.get(proxy).sources] } : null;
  });

  if (onSourceHealth) onSourceHealth(sourceStats);
  return finishResult(working.map(p => p.url), sourceStats, working, detailed);
}

function finishResult(proxies, sourceStats, proxyMeta, detailed) {
  if (detailed) return { proxies, sourceStats, proxyMeta };
  Object.defineProperty(proxies, '_sourceStats', { value: sourceStats, enumerable: false });
  Object.defineProperty(proxies, '_proxyMeta', { value: proxyMeta, enumerable: false });
  return proxies;
}
