// src/route-pool.mjs
// 核心编排器：管理路由、健康检查、轮询分发、代理请求（重试+路由故障转移）
import { sniRequest } from './sni-agent.mjs';
import { proxyRequest } from './proxy-agent.mjs';
import { buildRequest, parseResponse } from './envelope.mjs';
import { withConcurrency } from './utils.mjs';
import { authHeaders, mergeHeaders } from './auth.mjs';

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
    this._token = config.token || null;
    this._strategy = config.strategy || 'round-robin';
    this._maxFails = config.maxFails ?? 3;
    this._cooldownMs = config.cooldownMs ?? 60000;
    this._robin = 0;

    // 依赖注入，方便测试
    this._transport = config._transport || {
      directFetch: (url, opts) => this._defaultDirectFetch(url, opts),
      sniFetch: (sniIp, host, path, opts) => sniRequest(sniIp, host, path, opts),
      proxyFetch: (proxyUrl, host, path, opts) => proxyRequest(proxyUrl, host, path, opts),
    };
  }

  _parseRoute(r) {
    return {
      name: r.name,
      workerUrl: r.worker,
      workerHost: new URL(r.worker).hostname,
      sniProxy: r.sni || null,
      proxy: r.proxy || null,
      volatile: r.volatile || false,
      healthy: false,
      colo: r.colo || null,
      _failCount: 0,
      _healthMs: Infinity,
      _disabledUntil: 0,
    };
  }

  async init() {
    await this.healthCheck();
    const h = this._routes.filter(r => r.healthy).length;
    if (h === 0) throw new Error(`No healthy routes (checked ${this._routes.length})`);
    return this.status();
  }

  async healthCheck() {
    await withConcurrency(this._routes, this._healthConcurrency, async (r) => {
      await this._checkHealth(r);
      return true;
    });

    const needColo = this._routes.filter(r => r.healthy && r.volatile && !r.colo);
    if (needColo.length > 0) {
      await withConcurrency(needColo, Math.min(needColo.length, 50), async (r) => {
        await this._checkColo(r);
        return true;
      });
    }

    return this.status();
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
    } catch {
      route.healthy = false;
      route._healthMs = Infinity;
      this._recordRouteFailure(route);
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
        this._recordRouteSuccess(route);
        return resp;
      } catch (e) {
        lastError = e;
        if (!failedRoutes.has(route)) {
          failedRoutes.add(route);
          this._recordRouteFailure(route);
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

  _recordRouteSuccess(route) {
    route._failCount = 0;
    route._disabledUntil = 0;
  }

  _recordRouteFailure(route) {
    route._failCount++;
    if (route._failCount >= this._maxFails) {
      route._disabledUntil = Date.now() + this._cooldownMs;
    }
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
        colo: r.colo,
        sni: !!r.sniProxy,
        proxy: !!r.proxy,
        volatile: r.volatile,
        healthMs: r._healthMs === Infinity ? null : r._healthMs,
        failCount: r._failCount,
        disabledUntil: r._disabledUntil ? new Date(r._disabledUntil).toISOString() : null,
      })),
    };
  }
}
