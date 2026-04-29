// test/smoke.test.mjs
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { RoutePool } from '../src/index.mjs';

const ROUTES = JSON.parse(process.env.NP_ROUTES || 'null');

describe('smoke test', { skip: !ROUTES && 'Set NP_ROUTES env to run' }, () => {
  let pool;

  before(async () => {
    pool = new RoutePool({ routes: ROUTES, retries: 1 });
    await pool.init();
  });

  it('all routes healthy', () => {
    const s = pool.status();
    assert.equal(s.healthy, s.total, `Only ${s.healthy}/${s.total} routes healthy`);
  });

  it('routes use different colos', () => {
    const s = pool.status();
    const colos = new Set(s.routes.map(r => r.colo).filter(Boolean));
    if (s.total > 1) {
      assert.ok(colos.size > 1, `Expected multiple colos, got: ${[...colos].join(', ')}`);
    }
  });

  it('can proxy a GET request', async () => {
    const res = await pool.fetch('https://httpbin.org/get');
    assert.equal(res.status, 200);
    assert.ok(res.route, 'response should include route name');
    const body = JSON.parse(res.body);
    assert.ok(body.url, 'httpbin should echo url');
  });

  it('can proxy a POST request', async () => {
    const res = await pool.fetch('https://httpbin.org/post', {
      method: 'POST',
      body: { test: 'nesting-proxy' },
      headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.deepStrictEqual(JSON.parse(body.data), { test: 'nesting-proxy' });
  });

  it('different requests use different routes', async () => {
    const routes = new Set();
    for (let i = 0; i < ROUTES.length * 2; i++) {
      const res = await pool.fetch('https://httpbin.org/get');
      routes.add(res.route);
    }
    if (ROUTES.length > 1) {
      assert.ok(routes.size > 1, `Expected round-robin across routes, only used: ${[...routes].join(', ')}`);
    }
  });
});
