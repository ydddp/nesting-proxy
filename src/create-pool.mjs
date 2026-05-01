// src/create-pool.mjs
// 便捷 API：一行创建带自动刷新的 RoutePool
import { RoutePool } from './route-pool.mjs';
import { crawlProxies, urlLabel } from './crawl-proxies.mjs';
import { workerBaseUrl, proxyEndpoint } from './worker-url.mjs';
import { createProxyReputationStore, scoreProxyCandidate } from './proxy-reputation.mjs';

/**
 * 创建并初始化 RoutePool，可选自动爬取代理 + 定时刷新
 * @param {Object} opts
 * @param {string} opts.worker - CF Worker URL（必填）
 * @param {string|string[]} [opts.sni] - SNI 中继 VPS IP（单个或数组）
 * @param {boolean} [opts.crawl=true] - 是否爬取 SOCKS5 代理
 * @param {boolean} [opts.crawlViaWorker=false] - 是否通过 Worker /proxy 抓代理源（默认本机抓源）
 * @param {string[]} [opts.sources] - 自定义 SOCKS5 源列表
 * @param {boolean} [opts.crawlFastOnly=false] - 仅 fast 源
 * @param {number} [opts.maxProxyRoutes=20] - 代理路线上限
 * @param {number} [opts.refreshInterval=900000] - 代理刷新间隔 ms，0 禁用
 * @param {number} [opts.perColo=3] - 每个 CF colo 保留的健康代理路线数，0 禁用
 * @param {number} [opts.candidateLimit] - 进入 Worker 健康检查的代理候选上限
 * @param {string} [opts.reputationFile] - 可选信誉 JSON 文件
 * @param {Object} [opts.reputationStore] - 可选信誉 store
 * @param {Array} [opts.preferredPatterns] - 可选优选规则
 * @param {number} [opts.timeout=25000] - RoutePool 请求超时
 * @param {number} [opts.retries=2] - RoutePool 重试次数
 * @param {string} [opts.token] - Worker 鉴权 token
 * @param {'tcp'|'connect'|'health'} [opts.validation='connect'] - 代理验证模式
 * @param {'tcp'|'cloudflare-trace'} [opts.prefilter='tcp'] - Worker 验证前的本机预筛
 * @param {'round-robin'|'random'|'latency'} [opts.strategy='round-robin'] - 路线调度策略
 * @param {boolean} [opts.requireProxyRoutes=false] - 爬虫开启时要求至少一个健康 proxy route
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
  crawlViaWorker = false,
  sources,
  crawlFastOnly = false,
  maxProxyRoutes = 20,
  refreshInterval = 15 * 60 * 1000,
  perColo = 3,
  candidateLimit,
  timeout = 25000,
  retries = 2,
  token,
  validation = 'connect',
  prefilter = 'tcp',
  strategy = 'round-robin',
  requireProxyRoutes = false,
  maxFails = 3,
  cooldownMs = 60000,
  reputationFile,
  reputationStore,
  preferredPatterns,
  log = () => {},
  _transport,
} = {}) {
  if (!worker) throw new Error('worker is required');

  const baseWorkerUrl = workerBaseUrl(worker);
  const crawlerWorkerUrl = proxyEndpoint(worker);
  const workerHost = new URL(baseWorkerUrl).hostname;
  const routes = [];
  let healthySources = [];
  const repStore = reputationStore || createProxyReputationStore({ filePath: reputationFile });
  const selectedCandidateLimit = candidateLimit || Math.max(maxProxyRoutes * 10, 300);

  // SNI 路线（stable）
  const sniList = sni ? (Array.isArray(sni) ? sni : [sni]) : [];
  for (const ip of sniList) {
    routes.push({ name: `sni-${ip}`, worker: baseWorkerUrl, sni: ip });
  }
  if (sniList.length) log(`SNI: ${sniList.length} routes`);

  // 爬取代理路线（volatile）
  if (crawl) {
    log(crawlViaWorker ? 'Crawling SOCKS5 proxy sources via Worker...' : 'Crawling SOCKS5 proxy sources locally...');
    const result = await crawlProxyBatch({
      workerUrl: crawlViaWorker ? crawlerWorkerUrl : null,
      workerHost,
      sources,
      fastOnly: crawlFastOnly,
      token,
      validation,
      prefilter,
      detailed: true,
      log,
    });
    healthySources = result.sourceStats.filter(s => s.alive > 0).map(s => s.url);
    logSourceHealth(result.sourceStats, log);
    log(`Crawled: ${result.proxies.length} verified proxies`);

    const proxyRoutes = proxiesToRoutes(result.proxyMeta, baseWorkerUrl, selectedCandidateLimit, {
      candidateLimit: selectedCandidateLimit,
      reputationStore: repStore,
      preferredPatterns,
    });
    routes.push(...proxyRoutes);
    if (proxyRoutes.length) log(`Proxy routes: ${proxyRoutes.length}`);
  }

  if (routes.length === 0) {
    throw new Error(
      'No routes available. Provide sni IPs, enable crawl, or both.'
    );
  }

  const poolConfig = {
    routes,
    timeout,
    retries,
    token,
    strategy,
    maxFails,
    cooldownMs,
    perColo,
    onRouteSuccess: (route, details) => reportRouteSuccess(repStore, route, details),
    onProxyFailure: (_route, details) => reportProxyFailure(repStore, details),
  };
  if (_transport) poolConfig._transport = _transport;
  const pool = new RoutePool(poolConfig);
  await pool.init();
  if (crawl) {
    pool.updateProxyRoutes(exportHealthyProxyRoutes(pool, perColo, maxProxyRoutes));
  }
  if (crawl && requireProxyRoutes && pool.status().routes.filter(r => r.volatile && r.healthy).length === 0) {
    throw new Error('No healthy proxy routes after crawl');
  }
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
        let result = await crawlProxyBatch({
          workerUrl: crawlViaWorker ? crawlerWorkerUrl : null,
          workerHost,
          sources: healthySources.length ? healthySources : sources,
          fastOnly: crawlFastOnly,
          token,
          validation,
          prefilter,
          detailed: true,
          log,
        });
        if (healthySources.length && result.proxies.length === 0) {
          log('Healthy proxy sources produced 0 proxies; retrying all sources...');
          healthySources = [];
          result = await crawlProxyBatch({
            workerUrl: crawlViaWorker ? crawlerWorkerUrl : null,
            workerHost,
            sources,
            fastOnly: crawlFastOnly,
            token,
            validation,
            prefilter,
            detailed: true,
            log,
          });
        }
        healthySources = result.sourceStats.filter(s => s.alive > 0).map(s => s.url);
        logSourceHealth(result.sourceStats, log);
        const newRoutes = proxiesToRoutes(result.proxyMeta, baseWorkerUrl, selectedCandidateLimit, {
          candidateLimit: selectedCandidateLimit,
          reputationStore: repStore,
          preferredPatterns,
        });
        const tempPool = new RoutePool({
          ...poolConfig,
          routes: newRoutes,
          strategy,
          _transport,
        });
        await tempPool.healthCheck();
        const healthyProxyRoutes = exportHealthyProxyRoutes(tempPool, perColo, maxProxyRoutes);
        if (healthyProxyRoutes.length === 0) {
          if (requireProxyRoutes) throw new Error('No healthy proxy routes after refresh');
          log('Refresh produced no healthy proxy routes; keeping existing routes');
          return;
        }
        pool.updateProxyRoutes(healthyProxyRoutes);
        if (requireProxyRoutes && pool.status().routes.filter(r => r.volatile && r.healthy).length === 0) {
          throw new Error('No healthy proxy routes after refresh');
        }
        log(`Refreshed: ${pool.status().healthy}/${pool.status().total} healthy`);
      } catch (e) {
        log(`Refresh failed: ${e.message}`);
      } finally {
        refreshing = false;
      }
    }, refreshInterval);
    refreshTimer.unref?.();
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

async function crawlProxyBatch({
  workerUrl,
  workerHost,
  sources,
  fastOnly,
  token,
  validation,
  prefilter,
  detailed,
  log,
}) {
  return crawlProxies({
    workerUrl,
    workerHost,
    sources,
    fastOnly,
    token,
    validation,
    prefilter,
    detailed,
    onSource(url, count) { log(`  ${urlLabel(url)}: +${count}`); },
    onSourceError(url, err) { log(`  ${urlLabel(url)}: failed (${err.message})`); },
  });
}

function logSourceHealth(sourceStats, log) {
  const healthy = sourceStats.filter(s => s.alive > 0);
  if (!sourceStats.length) return;
  const names = healthy.slice(0, 3).map(s => urlLabel(s.url)).join(', ');
  log(`Healthy proxy sources: ${healthy.length}${names ? ` (${names}${healthy.length > 3 ? ', ...' : ''})` : ''}`);
}

export function proxiesToRoutes(proxies, workerUrl, max, options = {}) {
  let list = (proxies || [])
    .map(proxy => scoreProxyCandidate(proxy, options))
    .filter(proxy => proxy.url);
  list.sort(compareProxyCandidate);
  const limit = options.candidateLimit || max;
  if (list.length > limit) list = list.slice(0, limit);
  if (list.length > max) list = list.slice(0, max);
  return list.map(proxy => {
    const url = proxy.url;
    const m = url.match(/:\/\/([^:]+):(\d+)/);
    const label = m ? `${m[1]}-${m[2]}` : url.replace(/\W+/g, '-');
    return {
      name: `proxy-${label}`,
      worker: workerUrl,
      proxy: url,
      volatile: true,
      colo: proxy.colo || null,
      qualityScore: proxy.qualityScore,
      qualityReason: proxy.qualityReason,
      reputationScore: proxy.reputationScore,
      sourceCount: proxy.sourceCount,
    };
  });
}

function exportHealthyProxyRoutes(pool, perColo, maxRoutes = Infinity) {
  const routes = pool._routes.filter(r => r.volatile && r.proxy && r.healthy);
  const selected = perColo > 0 ? selectPerColo(routes, perColo) : [...routes].sort(compareRouteQuality);
  return selected.slice(0, maxRoutes).map(r => ({
    name: r.name,
    worker: r.workerUrl,
    proxy: r.proxy,
    volatile: true,
    colo: r.colo || null,
    healthy: r.healthy,
    healthMs: r._healthMs === Infinity ? null : r._healthMs,
    qualityScore: r.qualityScore,
    qualityReason: r.qualityReason,
    reputationScore: r.reputationScore,
    sourceCount: r.sourceCount,
  }));
}

function selectPerColo(routes, perColo) {
  const byColo = new Map();
  for (const r of routes) {
    const colo = r.colo || '__unknown__';
    if (!byColo.has(colo)) byColo.set(colo, []);
    byColo.get(colo).push(r);
  }
  const selected = [];
  for (const group of byColo.values()) {
    group.sort(compareRouteQuality);
    selected.push(...group.slice(0, perColo));
  }
  return selected;
}

function compareProxyCandidate(a, b) {
  return (b.qualityScore - a.qualityScore)
    || (b.reputationScore - a.reputationScore)
    || (b.sourceCount - a.sourceCount)
    || String(a.url).localeCompare(String(b.url));
}

function compareRouteQuality(a, b) {
  return (b.qualityScore - a.qualityScore)
    || (b.reputationScore - a.reputationScore)
    || (b.sourceCount - a.sourceCount)
    || (a._healthMs - b._healthMs);
}

function reportRouteSuccess(store, route, details = {}) {
  const proxy = details.proxy || route?.proxy;
  if (proxy) store.reportSuccess(proxy, { colo: route?.colo || null, reason: details.phase || 'route-success' });
}

function reportProxyFailure(store, details = {}) {
  if (details.proxy) store.reportFailure(details.proxy, { reason: details.error?.message || details.phase || 'proxy-failure' });
}
