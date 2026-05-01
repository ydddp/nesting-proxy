// src/route-pool.mjs
// 核心编排器：管理路由、健康检查、轮询分发、代理请求（重试+路由故障转移）
import { sniRequest } from './sni-agent.mjs';
import { proxyRequest } from './proxy-agent.mjs';
import { buildRequest, parseResponse } from './envelope.mjs';
import { withConcurrency } from './utils.mjs';
import { authHeaders, mergeHeaders } from './auth.mjs';
import { parseTraceColo } from './proxy-validation.mjs';

export class RoutePool {
  constructor(config = {}) {
    if (!Array.isArray(config.routes)) {
      throw new Error('routes is required');
    }

    this._routes = config.routes.map(r => this._parseRoute(r));
    this._timeout = config.timeout || 25000;
    this._retries = config.retries ?? 2;
    this._retryBaseMs = config.retryBaseMs ?? 1000;
    this._healthConcurrency = config.healthConcurrency || 200;
    this._volatilePerColoHealthLimit = config.volatilePerColoHealthLimit ?? config.perColo ?? 0;
    this._token = config.token || null;
    this._strategy = config.strategy || 'round-robin';
    this._maxFails = config.maxFails ?? 3;
    this._cooldownMs = config.cooldownMs ?? 60000;
    this._robin = 0;
    this._onRouteSuccess = config.onRouteSuccess || null;
    this._onRouteFailure = config.onRouteFailure || null;
    this._onProxyFailure = config.onProxyFailure || null;

    // 依赖注入，方便测试
    this._transport = config._transport || {
      directFetch: (url, opts) => this._defaultDirectFetch(url, opts),
      sniFetch: (sniIp, host, path, opts) => sniRequest(sniIp, host, path, opts),
      proxyFetch: (proxyUrl, host, path, opts) => proxyRequest(proxyUrl, host, path, opts),
    };
  }

  _parseRoute(r) {
    const workerHost = new URL(r.worker).hostname;
    return {
      name: r.name,
      workerUrl: r.worker,
      workerHost,
      workerName: r.workerName || r.workerLabel || workerNameFromHost(workerHost),
      sniProxy: r.sni || null,
      proxy: r.proxy || null,
      volatile: r.volatile || false,
      healthy: r.healthy === true,
      colo: r.colo || null,
      qualityScore: Number(r.qualityScore || 0),
      qualityReason: r.qualityReason || '',
      reputationScore: Number(r.reputationScore || 0),
      sourceCount: Number(r.sourceCount || 0),
      _failCount: 0,
      _healthMs: Number.isFinite(r.healthMs) ? r.healthMs : Infinity,
      _disabledUntil: 0,
      _traceMs: Infinity,
      _traceOk: false,
    };
  }

  async init() {
    await this.healthCheck();
    const h = this._routes.filter(r => r.healthy).length;
    if (h === 0) throw new Error(`No healthy routes (checked ${this._routes.length})`);
    return this.status();
  }

  async healthCheck() {
    const volatileProxy = this._routes.filter(r => r.volatile && r.proxy);
    const regular = this._routes.filter(r => !(r.volatile && r.proxy));

    await withConcurrency(regular, this._healthConcurrency, async (r) => {
      await this._checkHealth(r);
      return true;
    });

    if (volatileProxy.length > 0) {
      await withConcurrency(volatileProxy, this._healthConcurrency, async (r) => {
        await this._checkVolatileTrace(r);
        return true;
      });

      const candidates = this._selectVolatileHealthCandidates(volatileProxy);
      const candidateSet = new Set(candidates);
      for (const r of volatileProxy) {
        if (!candidateSet.has(r)) {
          r.healthy = false;
          r._healthMs = Infinity;
        }
      }

      await withConcurrency(candidates, this._healthConcurrency, async (r) => {
        await this._checkWorkerHealth(r, 5000);
        return true;
      });
    }

    const needColo = this._routes.filter(r => r.healthy && r.volatile && !r.colo);
    if (needColo.length > 0) {
      await withConcurrency(needColo, Math.min(needColo.length, 50), async (r) => {
        await this._checkColo(r);
        return true;
      });
    }

    return this.status();
  }

  _selectVolatileHealthCandidates(routes) {
    const traced = routes.filter(r => r._traceOk);
    const limit = this._volatilePerColoHealthLimit;
    if (limit <= 0) return traced;

    const byColo = new Map();
    for (const r of traced) {
      const colo = r.colo || '__unknown__';
      if (!byColo.has(colo)) byColo.set(colo, []);
      byColo.get(colo).push(r);
    }

    const selected = [];
    for (const coloRoutes of byColo.values()) {
      coloRoutes.sort(compareRouteQuality);
      selected.push(...coloRoutes.slice(0, limit));
    }
    return selected;
  }

  async _checkVolatileTrace(route) {
    route._traceOk = false;
    route.healthy = false;
    route._healthMs = Infinity;
    const t0 = Date.now();
    try {
      const trace = await this._checkCloudflareTrace(route, 5000);
      route.colo = trace.colo || route.colo;
      route._traceMs = Date.now() - t0;
      route._traceOk = true;
    } catch (e) {
      route._traceMs = Infinity;
      this._recordRouteFailure(route, { phase: 'cloudflare-trace', error: e });
      this._recordProxyFailure(route, route.proxy, e, { phase: 'cloudflare-trace' });
    }
  }

  async _checkWorkerHealth(route, timeout) {
    const t0 = Date.now();
    try {
      const json = await this._rawFetch(route, '/health', { timeout });
      route.healthy = json?.status === 'ok';
      if (route.healthy) {
        route._healthMs = Date.now() - t0;
        this._recordRouteSuccess(route, { phase: 'worker-health' });
      } else {
        route._healthMs = Infinity;
        this._recordRouteFailure(route, { phase: 'worker-health' });
      }
    } catch (e) {
      route.healthy = false;
      route._healthMs = Infinity;
      this._recordRouteFailure(route, { phase: 'worker-health', error: e });
    }
  }

  async _checkCloudflareTrace(route, timeout) {
    if (!route.proxy) throw new Error('Cloudflare trace requires a proxy route');
    const body = await this._transport.proxyFetch(route.proxy, '1.1.1.1', '/cdn-cgi/trace', {
      method: 'GET',
      timeout,
      parseJson: false,
      headers: { Accept: 'text/plain' },
    });
    const colo = parseTraceColo(body);
    if (!colo) throw new Error('Cloudflare trace missing colo');
    return { colo };
  }

  async _checkHealth(route) {
    const timeout = route.volatile ? 5000 : 10000;
    const t0 = Date.now();
    try {
      const json = await this._rawFetch(route, '/health', { timeout });
      route.healthy = json?.status === 'ok';
      if (route.healthy) {
        route._healthMs = Date.now() - t0;
        this._recordRouteSuccess(route);
        if (!route.volatile) await this._checkColo(route, timeout);
      } else {
        route._healthMs = Infinity;
      }
    } catch (e) {
      route.healthy = false;
      route._healthMs = Infinity;
      this._recordRouteFailure(route, { phase: 'health', error: e });
      if (route.proxy) this._recordProxyFailure(route, route.proxy, e, { phase: 'health' });
    }
  }

  async _checkColo(route, timeout = 5000) {
    try {
      const ip = await this._rawFetch(route, '/ip', { timeout });
      route.colo = ip?.cf_colo || null;
    } catch {}
  }

  async _rawFetch(route, path, options = {}) {
    const opts = this._withAuth(options);
    if (route.sniProxy) {
      return this._transport.sniFetch(route.sniProxy, route.workerHost, path, opts);
    }
    if (route.proxy) {
      return this._transport.proxyFetch(route.proxy, route.workerHost, path, opts);
    }
    return this._transport.directFetch(`${route.workerUrl}${path}`, opts);
  }

  _withAuth(options = {}) {
    return {
      ...options,
      headers: mergeHeaders(authHeaders(this._token), options.headers),
    };
  }

  async _defaultDirectFetch(url, options = {}) {
    const res = await fetch(url, {
      method: options.method || 'GET',
      body: options.body,
      headers: mergeHeaders(options.body ? { 'Content-Type': 'application/json' } : null, options.headers),
      signal: AbortSignal.timeout(options.timeout || this._timeout),
    });
    return res.json();
  }

  nextRoute() {
    const healthy = this._availableRoutes();
    if (healthy.length === 0) return null;

    if (this._strategy === 'random') {
      return healthy[Math.floor(Math.random() * healthy.length)];
    }

    if (this._strategy === 'latency') {
      const min = Math.min(...healthy.map(r => r._healthMs));
      const fastest = healthy.filter(r => r._healthMs === min);
      const route = fastest[this._robin % fastest.length];
      this._robin++;
      return route;
    }

    const route = healthy[this._robin % healthy.length];
    this._robin++;
    return route;
  }

  _availableRoutes() {
    const now = Date.now();
    return this._routes.filter(r => r.healthy && (!r._disabledUntil || r._disabledUntil <= now));
  }

  async fetch(targetUrl, init = {}) {
    const { route: pinnedRoute, ...requestInit } = init;
    const payload = buildRequest(targetUrl, requestInit);
    const fixedRoute = pinnedRoute ? this._resolvePinnedRoute(pinnedRoute) : null;
    let lastError;
    const failedRoutes = new Set();

    for (let attempt = 0; attempt <= this._retries; attempt++) {
      const route = fixedRoute || this.nextRoute();
      if (!route) throw lastError || new Error('No healthy routes');

      try {
        const json = await this._rawFetch(route, '/proxy', {
          method: 'POST',
          body: JSON.stringify(payload),
          timeout: requestInit.timeout ?? this._timeout,
        });

        if (json.error) throw new Error(json.error);

        const resp = parseResponse(json);
        resp.route = route.name;
        resp.worker = route.workerName;
        resp.workerUrl = route.workerUrl;
        this._recordRouteSuccess(route);
        return resp;
      } catch (e) {
        lastError = e;
        if (!failedRoutes.has(route)) {
          failedRoutes.add(route);
          this._recordRouteFailure(route, { phase: 'fetch', error: e });
          if (route.proxy) this._recordProxyFailure(route, route.proxy, e, { phase: 'fetch' });
        }
        if (attempt < this._retries) {
          await new Promise(r => setTimeout(r, Math.min(this._retryBaseMs * 2 ** attempt, 10000)));
        }
      }
    }

    throw lastError;
  }

  _resolvePinnedRoute(route) {
    const resolved = typeof route === 'string'
      ? this._routes.find(r => r.name === route)
      : route;
    if (!resolved) {
      throw new Error(`Pinned route not found: ${route}`);
    }
    const now = Date.now();
    if (!resolved.healthy) {
      throw new Error(`Pinned route is not healthy: ${resolved.name || '<unknown>'}`);
    }
    if (resolved._disabledUntil && resolved._disabledUntil > now) {
      throw new Error(`Pinned route is disabled: ${resolved.name || '<unknown>'}`);
    }
    return resolved;
  }

  _recordRouteSuccess(route, details = {}) {
    route._failCount = 0;
    route._disabledUntil = 0;
    this._onRouteSuccess?.(route, { proxy: route.proxy || null, ...details });
  }

  _recordRouteFailure(route, details = {}) {
    route._failCount++;
    if (route._failCount >= this._maxFails) {
      route._disabledUntil = Date.now() + this._cooldownMs;
    }
    this._onRouteFailure?.(route, { proxy: route.proxy || null, ...details });
  }

  _recordProxyFailure(route, proxy, error, details = {}) {
    this._onProxyFailure?.(route, { proxy, error, ...details });
  }

  // 原子替换所有 volatile 路线（代理刷新用）
  updateProxyRoutes(newRoutes) {
    this._routes = this._routes.filter(r => !r.volatile);
    this._routes.push(...newRoutes.map(r => this._parseRoute(r)));
    this._robin = 0;
  }

  status() {
    return {
      total: this._routes.length,
      healthy: this._routes.filter(r => r.healthy).length,
      strategy: this._strategy,
      routes: this._routes.map(r => ({
        name: r.name,
        healthy: r.healthy,
        worker: r.workerName,
        workerUrl: r.workerUrl,
        workerHost: r.workerHost,
        type: r.proxy ? 'proxy' : r.sniProxy ? 'sni' : 'direct',
        colo: r.colo,
        sni: !!r.sniProxy,
        proxy: !!r.proxy,
        volatile: r.volatile,
        healthMs: r._healthMs === Infinity ? null : r._healthMs,
        failCount: r._failCount,
        disabledUntil: r._disabledUntil ? new Date(r._disabledUntil).toISOString() : null,
        qualityScore: r.qualityScore,
        qualityReason: r.qualityReason,
        reputationScore: r.reputationScore,
        sourceCount: r.sourceCount,
      })),
    };
  }
}

function compareRouteQuality(a, b) {
  return (b.qualityScore - a.qualityScore)
    || (b.reputationScore - a.reputationScore)
    || (b.sourceCount - a.sourceCount)
    || (a._traceMs - b._traceMs)
    || (a._healthMs - b._healthMs);
}

function workerNameFromHost(host) {
  return host.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase();
}
