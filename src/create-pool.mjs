// src/create-pool.mjs
// 便捷 API：一行创建带自动刷新的 RoutePool
import { RoutePool } from './route-pool.mjs';
import { ALL_SOURCES, FAST_SOURCES, crawlProxies, urlLabel } from './crawl-proxies.mjs';
import { workerBaseUrl, proxyEndpoint } from './worker-url.mjs';
import { createProxyReputationStore, scoreProxyCandidate } from './proxy-reputation.mjs';

/**
 * 创建并初始化 RoutePool，可选自动爬取代理 + 定时刷新
 * @param {Object} opts
 * @param {string} [opts.worker] - CF Worker URL（单 Worker 模式）
 * @param {Array<string|{name?: string, url: string, weight?: number}>} [opts.workers] - CF Worker URL 列表（多 Worker 模式）
 * @param {string|string[]} [opts.sni] - SNI 中继 VPS IP（单个或数组）
 * @param {boolean} [opts.direct=false] - 是否为每个 Worker 创建 direct route
 * @param {'assign'|'cross-product'} [opts.proxyWorkerMode='assign'] - proxy 路线如何分配到 Worker
 * @param {'cross-product'|'assign'} [opts.sniWorkerMode='cross-product'] - SNI 路线如何分配到 Worker
 * @param {'primary'|'round-robin'} [opts.crawlWorkerStrategy='primary'] - crawlViaWorker 时使用哪个 Worker 抓源
 * @param {'round-robin'|'weighted'} [opts.workerStrategy='round-robin'] - route 生成阶段的 Worker 分配策略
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
  workers,
  sni,
  direct = false,
  proxyWorkerMode = 'assign',
  sniWorkerMode = 'cross-product',
  crawlWorkerStrategy = 'primary',
  workerStrategy = 'round-robin',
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
  const workerList = normalizeWorkers({ worker, workers });
  validateMode('proxyWorkerMode', proxyWorkerMode, ['assign', 'cross-product']);
  validateMode('sniWorkerMode', sniWorkerMode, ['assign', 'cross-product']);
  validateMode('crawlWorkerStrategy', crawlWorkerStrategy, ['primary', 'round-robin']);
  validateMode('workerStrategy', workerStrategy, ['round-robin', 'weighted']);

  const primaryWorker = workerList[0];
  const routes = [];
  let healthySources = [];
  const repStore = reputationStore || createProxyReputationStore({ filePath: reputationFile });
  const selectedCandidateLimit = candidateLimit || Math.max(maxProxyRoutes * 10, 300);
  const workerPicker = createWorkerPicker(workerList, workerStrategy);

  // Worker direct routes are opt-in to preserve old createPool behavior.
  if (direct) {
    for (const w of workerList) {
      routes.push(routeForWorker({
        worker: w,
        name: `direct-${w.name}`,
      }));
    }
    log(`Direct Workers: ${workerList.length} routes`);
  }

  // SNI 路线（stable）
  const sniList = sni ? (Array.isArray(sni) ? sni : [sni]) : [];
  for (const item of expandSniRoutes(sniList, workerList, sniWorkerMode, workerPicker)) {
    routes.push(routeForWorker({
      worker: item.worker,
      name: workerList.length === 1 ? `sni-${item.sni}` : `sni-${item.worker.name}-${item.sni}`,
      sni: item.sni,
    }));
  }
  if (sniList.length) log(`SNI: ${routes.filter(r => r.sni).length} routes`);

  // 爬取代理路线（volatile）
  if (crawl) {
    log(crawlViaWorker ? 'Crawling SOCKS5 proxy sources via Worker...' : 'Crawling SOCKS5 proxy sources locally...');
    const result = await crawlProxyBatch({
      workerUrls: crawlViaWorker ? crawlerWorkerUrls(workerList, crawlWorkerStrategy) : null,
      workerHost: primaryWorker.host,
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

    const proxyRoutes = proxiesToRoutes(result.proxyMeta, workerList, selectedCandidateLimit, {
      candidateLimit: selectedCandidateLimit,
      reputationStore: repStore,
      preferredPatterns,
      workerMode: proxyWorkerMode,
      workerStrategy,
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
          workerUrls: crawlViaWorker ? crawlerWorkerUrls(workerList, crawlWorkerStrategy) : null,
          workerHost: primaryWorker.host,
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
            workerUrls: crawlViaWorker ? crawlerWorkerUrls(workerList, crawlWorkerStrategy) : null,
            workerHost: primaryWorker.host,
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
        const newRoutes = proxiesToRoutes(result.proxyMeta, workerList, selectedCandidateLimit, {
          candidateLimit: selectedCandidateLimit,
          reputationStore: repStore,
          preferredPatterns,
          workerMode: proxyWorkerMode,
          workerStrategy,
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
  workerUrls,
  workerHost,
  sources,
  fastOnly,
  token,
  validation,
  prefilter,
  detailed,
  log,
}) {
  const list = normalizeWorkerUrls(workerUrls);
  if (list.length <= 1) {
    return crawlProxies({
      workerUrl: list[0] || null,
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

  const srcList = sources || (fastOnly ? FAST_SOURCES : ALL_SOURCES);
  const batches = await Promise.all(srcList.map((source, i) => crawlProxies({
    workerUrl: list[i % list.length],
    workerHost,
    sources: [source],
    fastOnly: false,
    token,
    validation,
    prefilter,
    detailed,
    onSource(url, count) { log(`  ${urlLabel(url)}: +${count}`); },
    onSourceError(url, err) { log(`  ${urlLabel(url)}: failed (${err.message})`); },
  })));

  return mergeCrawlResults(batches, detailed);
}

function logSourceHealth(sourceStats, log) {
  const healthy = sourceStats.filter(s => s.alive > 0);
  if (!sourceStats.length) return;
  const names = healthy.slice(0, 3).map(s => urlLabel(s.url)).join(', ');
  log(`Healthy proxy sources: ${healthy.length}${names ? ` (${names}${healthy.length > 3 ? ', ...' : ''})` : ''}`);
}

export function proxiesToRoutes(proxies, workerOrWorkers, max, options = {}) {
  const workerList = Array.isArray(workerOrWorkers)
    ? workerOrWorkers.map(w => normalizeWorker(w))
    : normalizeWorkers({ worker: workerOrWorkers });
  let list = (proxies || [])
    .map(proxy => scoreProxyCandidate(proxy, options))
    .filter(proxy => proxy.url);
  list.sort(compareProxyCandidate);
  const limit = options.candidateLimit || max;
  if (list.length > limit) list = list.slice(0, limit);
  if (list.length > max) list = list.slice(0, max);
  const workerMode = options.workerMode || 'assign';
  const picker = createWorkerPicker(workerList, options.workerStrategy || 'round-robin');
  const routeInputs = workerMode === 'cross-product'
    ? list.flatMap(proxy => workerList.map(worker => ({ proxy, worker }))).slice(0, max)
    : list.map(proxy => ({ proxy, worker: picker.next() }));

  return routeInputs.map(({ proxy, worker }) => {
    const url = proxy.url;
    const m = url.match(/:\/\/([^:]+):(\d+)/);
    const label = m ? `${m[1]}-${m[2]}` : url.replace(/\W+/g, '-');
    const name = workerList.length === 1 ? `proxy-${label}` : `proxy-${worker.name}-${label}`;
    return {
      name,
      worker: worker.url,
      workerName: worker.name,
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
    workerName: r.workerName,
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

function normalizeWorkers({ worker, workers } = {}) {
  if (worker && workers) throw new Error('Provide either worker or workers, not both');
  const raw = workers || (worker ? [worker] : null);
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('worker is required (or provide workers)');
  const seen = new Map();
  return raw.map(item => {
    const normalized = normalizeWorker(item);
    const baseName = normalized.name;
    const count = seen.get(baseName) || 0;
    seen.set(baseName, count + 1);
    return {
      ...normalized,
      name: count === 0 ? baseName : `${baseName}-${count + 1}`,
    };
  });
}

function normalizeWorker(item) {
  const input = typeof item === 'string' ? { url: item } : item || {};
  if (!input.url) throw new Error('worker url is required');
  const baseUrl = workerBaseUrl(input.url);
  const host = new URL(baseUrl).hostname;
  const name = input.name || host.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase();
  return {
    name,
    url: baseUrl,
    baseUrl,
    host,
    weight: Math.max(1, Number(input.weight || 1)),
  };
}

function routeForWorker({ worker, name, sni = null }) {
  return {
    name,
    worker: worker.url,
    workerName: worker.name,
    ...(sni ? { sni } : {}),
  };
}

function expandSniRoutes(sniList, workers, mode, picker) {
  if (mode === 'assign') {
    return sniList.map(sni => ({ sni, worker: picker.next() }));
  }
  return workers.flatMap(worker => sniList.map(sni => ({ sni, worker })));
}

function createWorkerPicker(workers, strategy = 'round-robin') {
  const pool = strategy === 'weighted'
    ? workers.flatMap(w => Array.from({ length: w.weight }, () => w))
    : workers;
  let idx = 0;
  return {
    next() {
      const worker = pool[idx % pool.length];
      idx++;
      return worker;
    },
  };
}

function crawlerWorkerUrls(workers, strategy) {
  if (strategy === 'round-robin') return workers.map(w => proxyEndpoint(w.url));
  return [proxyEndpoint(workers[0].url)];
}

function normalizeWorkerUrls(urls) {
  if (!urls) return [];
  return Array.isArray(urls) ? urls.filter(Boolean) : [urls];
}

function mergeCrawlResults(results, detailed) {
  const proxyMap = new Map();
  const sourceStats = [];
  const sourceIndex = new Map();

  for (const result of results) {
    const proxies = Array.isArray(result) ? result : result?.proxies || [];
    const stats = Array.isArray(result?.sourceStats) ? result.sourceStats : result._sourceStats || [];
    const meta = Array.isArray(result?.proxyMeta) ? result.proxyMeta : result._proxyMeta || [];

    for (const s of stats) {
      if (!sourceIndex.has(s.url)) {
        sourceIndex.set(s.url, sourceStats.length);
        sourceStats.push({ url: s.url, fetched: 0, alive: 0 });
      }
      const target = sourceStats[sourceIndex.get(s.url)];
      target.fetched += Number(s.fetched || 0);
      target.alive += Number(s.alive || 0);
    }

    for (const url of proxies) {
      if (!proxyMap.has(url)) proxyMap.set(url, { url, sources: new Set(), colo: null });
    }
    for (const m of meta) {
      if (!m?.url) continue;
      if (!proxyMap.has(m.url)) proxyMap.set(m.url, { url: m.url, sources: new Set(), colo: null });
      const target = proxyMap.get(m.url);
      if (m.colo && !target.colo) target.colo = m.colo;
      for (const source of m.sources || []) target.sources.add(source);
    }
  }

  const proxyMeta = [...proxyMap.values()].map(m => ({
    ...m,
    sources: [...m.sources],
  }));
  const proxies = proxyMeta.map(m => m.url);
  if (detailed) return { proxies, sourceStats, proxyMeta };
  Object.defineProperty(proxies, '_sourceStats', { value: sourceStats, enumerable: false });
  Object.defineProperty(proxies, '_proxyMeta', { value: proxyMeta, enumerable: false });
  return proxies;
}

function validateMode(name, value, allowed) {
  if (!allowed.includes(value)) throw new Error(`Unsupported ${name}: ${value}`);
}
