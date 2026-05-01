// test/route-pool.test.mjs
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { RoutePool } from '../src/route-pool.mjs';

// 模拟 transport：记录调用，返回预设响应
function mockTransport(responses = {}) {
  const calls = [];
  return {
    calls,
    async directFetch(url, options) {
      calls.push({ type: 'direct', url, options });
      const key = url.split('/').pop();
      if (responses[key] instanceof Error) throw responses[key];
      return responses[key] || { status: 'ok' };
    },
    async sniFetch(sniIp, host, path, options) {
      calls.push({ type: 'sni', sniIp, host, path, options });
      const key = path.replace('/', '');
      if (responses[key] instanceof Error) throw responses[key];
      return responses[key] || { status: 'ok' };
    },
    async proxyFetch(proxyUrl, host, path, options) {
      calls.push({ type: 'proxy', proxyUrl, host, path, options });
      const key = path === '/cdn-cgi/trace' ? 'trace' : path.replace('/', '');
      if (responses[key] instanceof Error) throw responses[key];
      return responses[key] || { status: 'ok' };
    },
  };
}

describe('RoutePool', () => {
  describe('constructor', () => {
    it('throws a descriptive error when routes are missing', () => {
      assert.throws(() => new RoutePool(), /routes is required/);
    });
  });

  describe('nextRoute', () => {
    it('round-robins across healthy routes', () => {
      const pool = new RoutePool({
        routes: [
          { name: 'a', worker: 'https://a.workers.dev' },
          { name: 'b', worker: 'https://b.workers.dev', sni: '1.2.3.4' },
          { name: 'c', worker: 'https://c.workers.dev', sni: '5.6.7.8' },
        ],
      });
      // 手动标记全部健康
      pool._routes.forEach(r => r.healthy = true);

      const names = [pool.nextRoute().name, pool.nextRoute().name, pool.nextRoute().name];
      assert.deepStrictEqual(names, ['a', 'b', 'c']);
      // 循环
      assert.equal(pool.nextRoute().name, 'a');
    });

    it('skips unhealthy routes', () => {
      const pool = new RoutePool({
        routes: [
          { name: 'a', worker: 'https://a.workers.dev' },
          { name: 'b', worker: 'https://b.workers.dev', sni: '1.2.3.4' },
        ],
      });
      pool._routes[0].healthy = false;
      pool._routes[1].healthy = true;

      assert.equal(pool.nextRoute().name, 'b');
      assert.equal(pool.nextRoute().name, 'b');
    });

    it('returns null when no healthy routes', () => {
      const pool = new RoutePool({ routes: [{ name: 'a', worker: 'https://a.workers.dev' }] });
      assert.equal(pool.nextRoute(), null);
    });

    it('uses latency strategy with round-robin among equally fast routes', () => {
      const pool = new RoutePool({
        strategy: 'latency',
        routes: [
          { name: 'slow', worker: 'https://slow.workers.dev' },
          { name: 'fast-a', worker: 'https://fast-a.workers.dev' },
          { name: 'fast-b', worker: 'https://fast-b.workers.dev' },
        ],
      });
      pool._routes.forEach(r => r.healthy = true);
      pool._routes[0]._healthMs = 50;
      pool._routes[1]._healthMs = 10;
      pool._routes[2]._healthMs = 10;

      assert.equal(pool.nextRoute().name, 'fast-a');
      assert.equal(pool.nextRoute().name, 'fast-b');
      assert.equal(pool.nextRoute().name, 'fast-a');
    });

    it('skips routes during failure cooldown and returns them after expiry', () => {
      const pool = new RoutePool({
        routes: [
          { name: 'a', worker: 'https://a.workers.dev' },
          { name: 'b', worker: 'https://b.workers.dev' },
        ],
      });
      pool._routes.forEach(r => r.healthy = true);
      pool._routes[0]._disabledUntil = Date.now() + 10000;

      assert.equal(pool.nextRoute().name, 'b');
      pool._routes[0]._disabledUntil = Date.now() - 1;
      pool._robin = 0;
      assert.equal(pool.nextRoute().name, 'a');
    });
  });

  describe('healthCheck', () => {
    it('marks routes healthy on successful /health', async () => {
      const transport = mockTransport({ health: { status: 'ok' }, ip: { origin: '1.1.1.1', cf_colo: 'NRT' } });
      const pool = new RoutePool({
        routes: [{ name: 'direct', worker: 'https://a.workers.dev' }],
        _transport: transport,
      });

      await pool.healthCheck();
      assert.equal(pool._routes[0].healthy, true);
      assert.equal(pool._routes[0].colo, 'NRT');
      assert.equal(typeof pool.status().routes[0].healthMs, 'number');
    });

    it('marks routes unhealthy on failure', async () => {
      const transport = mockTransport({ health: new Error('timeout') });
      const pool = new RoutePool({
        routes: [{ name: 'dead', worker: 'https://a.workers.dev' }],
        _transport: transport,
      });

      await pool.healthCheck();
      assert.equal(pool._routes[0].healthy, false);
      assert.equal(pool.status().routes[0].healthMs, null);
    });

    it('applies cooldown after repeated health check failures', async () => {
      const transport = mockTransport({ health: new Error('timeout') });
      const pool = new RoutePool({
        routes: [{ name: 'dead', worker: 'https://a.workers.dev' }],
        maxFails: 1,
        cooldownMs: 60000,
        _transport: transport,
      });

      await pool.healthCheck();

      const route = pool.status().routes[0];
      assert.equal(route.failCount, 1);
      assert.ok(route.disabledUntil);
    });

    it('clears failure cooldown on successful health check', async () => {
      const transport = mockTransport({ health: { status: 'ok' }, ip: { cf_colo: 'NRT' } });
      const pool = new RoutePool({
        routes: [{ name: 'a', worker: 'https://a.workers.dev' }],
        _transport: transport,
      });
      pool._routes[0]._failCount = 3;
      pool._routes[0]._disabledUntil = Date.now() + 10000;

      await pool.healthCheck();

      const route = pool.status().routes[0];
      assert.equal(route.failCount, 0);
      assert.equal(route.disabledUntil, null);
    });

    it('limits health check concurrency', async () => {
      let activeHealthChecks = 0;
      let maxActiveHealthChecks = 0;
      const transport = {
        async directFetch(url) {
          const key = url.split('/').pop();
          if (key === 'health') {
            activeHealthChecks++;
            maxActiveHealthChecks = Math.max(maxActiveHealthChecks, activeHealthChecks);
            await new Promise(r => setTimeout(r, 5));
            activeHealthChecks--;
            return { status: 'ok' };
          }
          return { cf_colo: 'NRT' };
        },
        async sniFetch() { throw new Error('not used'); },
        async proxyFetch() { throw new Error('not used'); },
      };
      const pool = new RoutePool({
        routes: Array.from({ length: 6 }, (_, i) => ({
          name: `r${i}`,
          worker: `https://r${i}.workers.dev`,
          volatile: true,
        })),
        healthConcurrency: 2,
        _transport: transport,
      });

      await pool.healthCheck();

      assert.ok(maxActiveHealthChecks <= 2);
      assert.equal(pool.status().healthy, 6);
    });

    it('checks volatile route trace before Worker health and keeps trace colo', async () => {
      const transport = mockTransport({ trace: 'colo=LAX\n', health: { status: 'ok' }, ip: { cf_colo: 'LAX' } });
      const pool = new RoutePool({
        routes: [
          { name: 'p1', worker: 'https://w1.workers.dev', proxy: 'http://1.2.3.4:80', volatile: true },
          { name: 'p2', worker: 'https://w2.workers.dev', proxy: 'http://5.6.7.8:80', volatile: true },
        ],
        _transport: transport,
      });

      await pool.healthCheck();

      const paths = transport.calls.map(c => c.path);
      assert.deepStrictEqual(paths.slice(0, 2), ['/cdn-cgi/trace', '/cdn-cgi/trace']);
      assert.deepStrictEqual(paths.slice(2), ['/health', '/health']);
      assert.ok(pool.status().routes.every(r => r.colo === 'LAX'));
    });

    it('does not call Worker /health when volatile trace fails', async () => {
      const transport = mockTransport({ trace: new Error('trace fail'), health: { status: 'ok' } });
      const pool = new RoutePool({
        routes: [{ name: 'p', worker: 'https://w.workers.dev', proxy: 'http://1.2.3.4:80', volatile: true }],
        _transport: transport,
      });

      await pool.healthCheck();

      assert.equal(pool.status().healthy, 0);
      assert.deepStrictEqual(transport.calls.map(c => c.path), ['/cdn-cgi/trace']);
    });

    it('does not record proxy failure when trace passes but Worker health fails', async () => {
      const proxyFailures = [];
      const transport = mockTransport({ trace: 'colo=LAX\n', health: new Error('worker down') });
      const pool = new RoutePool({
        routes: [
          { name: 'p-a', worker: 'https://a.workers.dev', proxy: 'http://1.2.3.4:80', volatile: true },
          { name: 'p-b', worker: 'https://b.workers.dev', proxy: 'http://1.2.3.4:80', volatile: true },
        ],
        onProxyFailure(route, details) { proxyFailures.push({ route: route.name, details }); },
        _transport: transport,
      });

      await pool.healthCheck();

      assert.equal(pool.status().healthy, 0);
      assert.equal(proxyFailures.length, 0);
      assert.deepStrictEqual(
        transport.calls.filter(c => c.path === '/health').map(c => c.host),
        ['a.workers.dev', 'b.workers.dev'],
      );
    });
  });

  describe('status', () => {
    it('returns summary', () => {
      const pool = new RoutePool({
        routes: [
          { name: 'a', worker: 'https://a.workers.dev' },
          { name: 'b', worker: 'https://b.workers.dev', sni: '1.2.3.4' },
        ],
      });
      pool._routes[0].healthy = true;
      pool._routes[0].colo = 'NRT';

      const s = pool.status();
      assert.equal(s.total, 2);
      assert.equal(s.healthy, 1);
      assert.equal(s.routes[0].colo, 'NRT');
      assert.equal(s.routes[1].sni, true);
      assert.equal(s.routes[0].healthMs, null);
      assert.equal(s.routes[0].failCount, 0);
      assert.equal(s.routes[0].disabledUntil, null);
      assert.equal(s.routes[0].worker, 'a-workers-dev');
      assert.equal(s.routes[0].workerUrl, 'https://a.workers.dev');
      assert.equal(s.routes[0].workerHost, 'a.workers.dev');
      assert.equal(s.routes[0].type, 'direct');
      assert.equal(s.routes[1].worker, 'b-workers-dev');
      assert.equal(s.routes[1].type, 'sni');
      assert.equal(s.strategy, 'round-robin');
    });
  });

  describe('fetch', () => {
    it('proxies through a healthy route', async () => {
      const transport = mockTransport({
        proxy: { status: 200, headers: { 'content-type': 'application/json' }, body: '{"ok":true}', cf_colo: 'NRT' },
      });
      const pool = new RoutePool({
        routes: [{ name: 'direct', worker: 'https://a.workers.dev' }],
        _transport: transport,
      });
      pool._routes[0].healthy = true;

      const res = await pool.fetch('https://api.example.com', { method: 'GET' });
      assert.equal(res.status, 200);
      assert.equal(res.ok, true);
      assert.equal(res.route, 'direct');
      assert.equal(res.worker, 'a-workers-dev');
      assert.equal(res.workerUrl, 'https://a.workers.dev');
    });

    it('retries on different route on failure', async () => {
      let callCount = 0;
      const transport = {
        calls: [],
        async directFetch(url) {
          callCount++;
          if (callCount === 1) throw new Error('first fail');
          return { status: 200, headers: {}, body: 'ok', cf_colo: 'LAX' };
        },
        async sniFetch() { throw new Error('not used'); },
      };
      const pool = new RoutePool({
        routes: [
          { name: 'a', worker: 'https://a.workers.dev' },
          { name: 'b', worker: 'https://b.workers.dev' },
        ],
        retries: 1,
        retryBaseMs: 0,
        _transport: transport,
      });
      pool._routes.forEach(r => r.healthy = true);

      const res = await pool.fetch('https://target.com');
      assert.equal(res.status, 200);
      assert.equal(callCount, 2);
    });

    it('pins fetch to a route by name', async () => {
      const transport = mockTransport({
        proxy: { status: 200, headers: {}, body: 'ok', cf_colo: 'LAX' },
      });
      const pool = new RoutePool({
        routes: [
          { name: 'a', worker: 'https://a.workers.dev' },
          { name: 'b', worker: 'https://b.workers.dev' },
        ],
        _transport: transport,
      });
      pool._routes.forEach(r => r.healthy = true);

      const res = await pool.fetch('https://target.com', { route: 'b' });

      assert.equal(res.route, 'b');
      assert.equal(transport.calls[0].url, 'https://b.workers.dev/proxy');
    });

    it('pins fetch to a route object returned by nextRoute', async () => {
      const transport = mockTransport({
        proxy: { status: 200, headers: {}, body: 'ok', cf_colo: 'LAX' },
      });
      const pool = new RoutePool({
        routes: [
          { name: 'a', worker: 'https://a.workers.dev' },
          { name: 'b', worker: 'https://b.workers.dev' },
        ],
        _transport: transport,
      });
      pool._routes.forEach(r => r.healthy = true);
      const route = pool.nextRoute();

      const res = await pool.fetch('https://target.com', { route });

      assert.equal(res.route, 'a');
      assert.equal(transport.calls[0].url, 'https://a.workers.dev/proxy');
    });

    it('does not serialize route pinning into the Worker envelope', async () => {
      const transport = mockTransport({
        proxy: { status: 200, headers: {}, body: 'ok', cf_colo: 'LAX' },
      });
      const pool = new RoutePool({
        routes: [{ name: 'a', worker: 'https://a.workers.dev' }],
        _transport: transport,
      });
      pool._routes[0].healthy = true;

      await pool.fetch('https://target.com', { route: 'a', method: 'POST', body: 'payload' });

      const body = JSON.parse(transport.calls[0].options.body);
      assert.equal(body.route, undefined);
      assert.equal(body.method, 'POST');
      assert.equal(body.body, 'payload');
    });

    it('retries a pinned route without falling back to another route', async () => {
      const calls = [];
      const transport = {
        async directFetch(url) {
          calls.push(url);
          throw new Error('pinned fail');
        },
        async sniFetch() { throw new Error('not used'); },
        async proxyFetch() { throw new Error('not used'); },
      };
      const pool = new RoutePool({
        routes: [
          { name: 'a', worker: 'https://a.workers.dev' },
          { name: 'b', worker: 'https://b.workers.dev' },
        ],
        retries: 1,
        retryBaseMs: 0,
        _transport: transport,
      });
      pool._routes.forEach(r => r.healthy = true);

      await assert.rejects(() => pool.fetch('https://target.com', { route: 'b' }), /pinned fail/);

      assert.deepStrictEqual(calls, [
        'https://b.workers.dev/proxy',
        'https://b.workers.dev/proxy',
      ]);
    });

    it('rejects pinned unhealthy or disabled routes without fallback', async () => {
      const transport = mockTransport({
        proxy: { status: 200, headers: {}, body: 'ok', cf_colo: 'LAX' },
      });
      const pool = new RoutePool({
        routes: [
          { name: 'a', worker: 'https://a.workers.dev' },
          { name: 'b', worker: 'https://b.workers.dev' },
        ],
        _transport: transport,
      });
      pool._routes[0].healthy = false;
      pool._routes[1].healthy = true;
      pool._routes[1]._disabledUntil = Date.now() + 10000;

      await assert.rejects(() => pool.fetch('https://target.com', { route: 'a' }), /Pinned route is not healthy/);
      await assert.rejects(() => pool.fetch('https://target.com', { route: 'b' }), /Pinned route is disabled/);
      assert.equal(transport.calls.length, 0);
    });

    it('rejects an unknown pinned route name', async () => {
      const pool = new RoutePool({
        routes: [{ name: 'a', worker: 'https://a.workers.dev' }],
      });
      pool._routes[0].healthy = true;

      await assert.rejects(() => pool.fetch('https://target.com', { route: 'missing' }), /Pinned route not found: missing/);
    });

    it('throws when all routes exhausted', async () => {
      const transport = mockTransport({ proxy: new Error('all dead') });
      const pool = new RoutePool({
        routes: [{ name: 'a', worker: 'https://a.workers.dev' }],
        retries: 1,
        retryBaseMs: 0,
        _transport: transport,
      });
      pool._routes[0].healthy = true;

      await assert.rejects(() => pool.fetch('https://target.com'), /all dead/);
    });

    it('passes configured timeout to route transport', async () => {
      const transport = mockTransport({
        proxy: { status: 200, headers: {}, body: 'ok', cf_colo: 'LAX' },
      });
      const pool = new RoutePool({
        routes: [{ name: 'p', worker: 'https://w.workers.dev', proxy: 'http://1.2.3.4:80' }],
        timeout: 4321,
        _transport: transport,
      });
      pool._routes[0].healthy = true;

      await pool.fetch('https://target.com');

      const proxyCall = transport.calls.find(c => c.type === 'proxy' && c.path === '/proxy');
      assert.equal(proxyCall.options.timeout, 4321);
    });

    it('passes token to direct, SNI, and proxy transports', async () => {
      const transport = mockTransport({
        trace: 'colo=LAX\n',
        health: { status: 'ok' },
        ip: { cf_colo: 'NRT' },
      });
      const pool = new RoutePool({
        token: 'secret',
        routes: [
          { name: 'direct', worker: 'https://d.workers.dev' },
          { name: 'sni', worker: 'https://s.workers.dev', sni: '1.2.3.4' },
          { name: 'proxy', worker: 'https://p.workers.dev', proxy: 'http://5.6.7.8:80', volatile: true },
        ],
        _transport: transport,
      });

      await pool.healthCheck();

      const healthCalls = transport.calls.filter(c => c.url?.endsWith('/health') || c.path === '/health');
      assert.equal(healthCalls.length, 3);
      assert.ok(healthCalls.every(c => c.options.headers.Authorization === 'Bearer secret'));
    });

    it('increments fail count and cools down route after repeated request failures', async () => {
      const transport = mockTransport({ proxy: new Error('boom') });
      const pool = new RoutePool({
        routes: [{ name: 'a', worker: 'https://a.workers.dev' }],
        retries: 0,
        maxFails: 1,
        cooldownMs: 60000,
        _transport: transport,
      });
      pool._routes[0].healthy = true;

      await assert.rejects(() => pool.fetch('https://target.com'), /boom/);

      const route = pool.status().routes[0];
      assert.equal(route.failCount, 1);
      assert.ok(route.disabledUntil);
      assert.equal(pool.nextRoute(), null);
    });

    it('counts one failure per route per fetch call even when retries hit the same route', async () => {
      const transport = mockTransport({ proxy: new Error('boom') });
      const pool = new RoutePool({
        routes: [{ name: 'a', worker: 'https://a.workers.dev' }],
        retries: 2,
        retryBaseMs: 1,
        maxFails: 3,
        cooldownMs: 60000,
        _transport: transport,
      });
      pool._routes[0].healthy = true;

      await assert.rejects(() => pool.fetch('https://target.com'), /boom/);

      const route = pool.status().routes[0];
      assert.equal(route.failCount, 1);
      assert.equal(route.disabledUntil, null);
    });
  });

  describe('proxy routes', () => {
    it('dispatches proxy route to proxyFetch', async () => {
      const transport = mockTransport({ trace: 'colo=LAX\n', health: { status: 'ok' }, ip: { cf_colo: 'LAX' } });
      const pool = new RoutePool({
        routes: [{ name: 'jp-proxy', worker: 'https://w.workers.dev', proxy: 'http://1.2.3.4:8080' }],
        _transport: transport,
      });
      await pool.healthCheck();

      const proxyCalls = transport.calls.filter(c => c.type === 'proxy');
      assert.ok(proxyCalls.length > 0);
      assert.equal(proxyCalls[0].proxyUrl, 'http://1.2.3.4:8080');
      assert.equal(proxyCalls[0].host, 'w.workers.dev');
    });

    it('routes with proxy field use proxyFetch, not directFetch or sniFetch', async () => {
      const transport = mockTransport({
        proxy: { status: 200, headers: {}, body: '{"ok":true}', cf_colo: 'NRT' },
      });
      const pool = new RoutePool({
        routes: [{ name: 'p', worker: 'https://w.workers.dev', proxy: 'socks5://5.6.7.8:1080' }],
        _transport: transport,
      });
      pool._routes[0].healthy = true;

      await pool.fetch('https://target.com');
      const types = transport.calls.map(c => c.type);
      assert.ok(types.includes('proxy'));
      assert.ok(!types.includes('direct'));
      assert.ok(!types.includes('sni'));
    });

    it('volatile routes get 5s health check timeout', async () => {
      const transport = mockTransport({ trace: 'colo=SIN\n', health: { status: 'ok' }, ip: { cf_colo: 'SIN' } });
      const pool = new RoutePool({
        routes: [{ name: 'p', worker: 'https://w.workers.dev', proxy: 'http://1.2.3.4:80', volatile: true }],
        _transport: transport,
      });
      await pool.healthCheck();

      const healthCall = transport.calls.find(c => c.path === '/health' || c.options?.timeout);
      assert.equal(healthCall.options.timeout, 5000);
    });

    it('non-volatile routes get 10s health check timeout', async () => {
      const transport = mockTransport({ health: { status: 'ok' }, ip: { cf_colo: 'NRT' } });
      const pool = new RoutePool({
        routes: [{ name: 'sni', worker: 'https://w.workers.dev', sni: '1.2.3.4' }],
        _transport: transport,
      });
      await pool.healthCheck();

      const healthCall = transport.calls.find(c => c.path === '/health');
      assert.equal(healthCall.options.timeout, 10000);
    });
  });

  describe('updateProxyRoutes', () => {
    it('replaces volatile routes and preserves stable ones', () => {
      const transport = mockTransport();
      const pool = new RoutePool({
        routes: [
          { name: 'stable', worker: 'https://w.workers.dev', sni: '1.2.3.4' },
          { name: 'old-proxy', worker: 'https://w.workers.dev', proxy: 'http://old:80', volatile: true },
        ],
        _transport: transport,
      });

      pool.updateProxyRoutes([
        { name: 'new-proxy-1', worker: 'https://w.workers.dev', proxy: 'http://new1:80', volatile: true },
        { name: 'new-proxy-2', worker: 'https://w.workers.dev', proxy: 'http://new2:80', volatile: true },
      ]);

      assert.equal(pool._routes.length, 3);
      assert.equal(pool._routes[0].name, 'stable');
      assert.equal(pool._routes[1].name, 'new-proxy-1');
      assert.equal(pool._routes[2].name, 'new-proxy-2');
      assert.ok(pool._routes[1].volatile);
    });

    it('resets robin index after update', () => {
      const transport = mockTransport();
      const pool = new RoutePool({
        routes: [{ name: 'a', worker: 'https://w.workers.dev' }],
        _transport: transport,
      });
      pool._robin = 42;

      pool.updateProxyRoutes([]);
      assert.equal(pool._robin, 0);
    });
  });

  describe('status with proxy fields', () => {
    it('includes proxy and volatile in status output', () => {
      const pool = new RoutePool({
        routes: [
          { name: 'direct', worker: 'https://w.workers.dev' },
          { name: 'sni', worker: 'https://w.workers.dev', sni: '1.2.3.4' },
          { name: 'proxy', worker: 'https://w.workers.dev', proxy: 'http://p:80', volatile: true },
        ],
      });

      const s = pool.status();
      assert.equal(s.routes[0].proxy, false);
      assert.equal(s.routes[0].volatile, false);
      assert.equal(s.routes[1].sni, true);
      assert.equal(s.routes[1].proxy, false);
      assert.equal(s.routes[2].proxy, true);
      assert.equal(s.routes[2].volatile, true);
      assert.equal(s.routes[2].qualityScore, 0);
      assert.equal(s.routes[2].qualityReason, '');
      assert.equal(s.routes[2].reputationScore, 0);
      assert.equal(s.routes[2].sourceCount, 0);
    });
  });
});
