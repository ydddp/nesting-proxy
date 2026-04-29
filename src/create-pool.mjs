// src/create-pool.mjs
// 便捷 API：一行创建带自动刷新的 RoutePool
import { RoutePool } from './route-pool.mjs';
import { crawlProxies, urlLabel } from './crawl-proxies.mjs';
import { shuffle } from './utils.mjs';
import { workerBaseUrl, proxyEndpoint } from './worker-url.mjs';

/**
 * 创建并初始化 RoutePool，可选自动爬取代理 + 定时刷新
 * @param {Object} opts
 * @param {string} opts.worker - CF Worker URL（必填）
 * @param {string|string[]} [opts.sni] - SNI 中继 VPS IP（单个或数组）
 * @param {boolean} [opts.crawl=true] - 是否爬取 SOCKS5 代理
 * @param {boolean} [opts.crawlFastOnly=false] - 仅 fast 源
 * @param {number} [opts.maxProxyRoutes=20] - 代理路线上限
 * @param {number} [opts.refreshInterval=300000] - 代理刷新间隔 ms，0 禁用
 * @param {number} [opts.timeout=25000] - RoutePool 请求超时
 * @param {number} [opts.retries=2] - RoutePool 重试次数
 * @param {string} [opts.token] - Worker 鉴权 token
 * @param {'tcp'|'connect'|'health'} [opts.validation='connect'] - 代理验证模式
 * @param {'round-robin'|'random'|'latency'} [opts.strategy='round-robin'] - 路线调度策略
 * @param {number} [opts.maxFails=3] - 路线连续失败后冷却阈值
 * @param {number} [opts.cooldownMs=60000] - 路线失败冷却时间
 * @param {Function} [opts.log] - 日志回调
 * @param {Object} [opts._transport] - 测试用 transport 注入
 * @returns {Promise<RoutePool>} 带 .destroy() 方法的 RoutePool
 */
export async function createPool({
  worker,
  sni,
  crawl = true,
  crawlFastOnly = false,
  maxProxyRoutes = 20,
  refreshInterval = 300000,
  timeout = 25000,
  retries = 2,
  token,
  validation = 'connect',
  strategy = 'round-robin',
  maxFails = 3,
  cooldownMs = 60000,
  log = () => {},
  _transport,
} = {}) {
  if (!worker) throw new Error('worker is required');

  const baseWorkerUrl = workerBaseUrl(worker);
  const crawlerWorkerUrl = proxyEndpoint(worker);
  const routes = [];

  // SNI 路线（stable）
  const sniList = sni ? (Array.isArray(sni) ? sni : [sni]) : [];
  for (const ip of sniList) {
    routes.push({ name: `sni-${ip}`, worker: baseWorkerUrl, sni: ip });
  }
  if (sniList.length) log(`SNI: ${sniList.length} routes`);

  // 爬取代理路线（volatile）
  if (crawl) {
    log('Crawling proxies...');
    const proxies = await crawlProxies({
      workerUrl: crawlerWorkerUrl,
      fastOnly: crawlFastOnly,
      token,
      validation,
      onSource(url, count) { log(`  ${urlLabel(url)}: +${count}`); },
      onSourceError(url, err) { log(`  ${urlLabel(url)}: failed (${err.message})`); },
    });
    log(`Crawled: ${proxies.length} verified proxies`);

    const proxyRoutes = proxiesToRoutes(proxies, baseWorkerUrl, maxProxyRoutes);
    routes.push(...proxyRoutes);
    if (proxyRoutes.length) log(`Proxy routes: ${proxyRoutes.length}`);
  }

  if (routes.length === 0) {
    throw new Error(
      'No routes available. Provide sni IPs, enable crawl, or both.'
    );
  }

  const poolConfig = { routes, timeout, retries, token, strategy, maxFails, cooldownMs };
  if (_transport) poolConfig._transport = _transport;
  const pool = new RoutePool(poolConfig);
  await pool.init();
  log(`Pool ready: ${pool.status().healthy}/${pool.status().total} healthy`);

  // 自动刷新
  let refreshTimer = null;
  let refreshing = false;
  if (crawl && refreshInterval > 0) {
    refreshTimer = setInterval(async () => {
      if (refreshing) return;
      refreshing = true;
      try {
        log('Refreshing proxies...');
        const proxies = await crawlProxies({
          workerUrl: crawlerWorkerUrl,
          fastOnly: crawlFastOnly,
          token,
          validation,
        });
        const newRoutes = proxiesToRoutes(proxies, baseWorkerUrl, maxProxyRoutes);
        pool.updateProxyRoutes(newRoutes);
        await pool.healthCheck();
        log(`Refreshed: ${pool.status().healthy}/${pool.status().total} healthy`);
      } catch (e) {
        log(`Refresh failed: ${e.message}`);
      } finally {
        refreshing = false;
      }
    }, refreshInterval);
  }

  const origDestroy = pool.destroy?.bind(pool);
  pool.destroy = () => {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
    origDestroy?.();
  };

  return pool;
}

function proxiesToRoutes(proxies, workerUrl, max) {
  let list = proxies;
  if (list.length > max) {
    list = shuffle([...list]).slice(0, max);
  }
  return list.map(url => {
    const m = url.match(/:\/\/([^:]+):(\d+)/);
    const label = m ? `${m[1]}-${m[2]}` : url.replace(/\W+/g, '-');
    return { name: `proxy-${label}`, worker: workerUrl, proxy: url, volatile: true };
  });
}
