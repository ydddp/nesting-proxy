// test/create-pool.test.mjs
import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { createPool } from '../src/create-pool.mjs';

function mockTransport(responses = {}) {
  const calls = [];
  const handler = async (type, keySource, options) => {
    calls.push({ type, key: keySource, options });
    const key = keySource === '/cdn-cgi/trace' ? 'trace' : keySource.split('/').pop().replace('/', '');
    if (responses[key] instanceof Error) throw responses[key];
    return responses[key] || { status: 'ok' };
  };
  return {
    calls,
    async directFetch(url, opts) { return handler('direct', url, opts); },
    async sniFetch(sniIp, host, path, opts) { return handler('sni', path, opts); },
    async proxyFetch(proxyUrl, host, path, opts) { return handler('proxy', path, opts); },
  };
}

function healthyTransport() {
  return mockTransport({
    trace: 'colo=LAX\n',
    health: { status: 'ok' },
    ip: { origin: '1.2.3.4', cf_colo: 'LAX' },
  });
}

function startTcpServer() {
  return new Promise(resolve => {
    const srv = createServer(sock => sock.destroy());
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

function workerEnvelope(body) {
  return new Response(JSON.stringify({ status: 200, body }), {
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => mock.restoreAll());

describe('createPool', () => {
  it('worker 缺失时抛出错误', async () => {
    await assert.rejects(() => createPool({}), /worker is required/);
  });

  it('worker 和 workers 不能同时传', async () => {
    await assert.rejects(
      () => createPool({
        worker: 'https://w.workers.dev',
        workers: ['https://w2.workers.dev'],
        crawl: false,
      }),
      /either worker or workers/,
    );
  });

  it('纯 SNI 模式 (crawl: false)', async () => {
    const t = healthyTransport();
    const pool = await createPool({
      worker: 'https://w.workers.dev',
      sni: ['1.2.3.4', '5.6.7.8'],
      crawl: false,
      _transport: t,
    });

    const status = pool.status();
    assert.equal(status.total, 2);
    assert.ok(status.routes.every(r => r.sni));
    assert.ok(status.routes.every(r => !r.volatile));
    pool.destroy();
  });

  it('sni 接受字符串（非数组）', async () => {
    const t = healthyTransport();
    const pool = await createPool({
      worker: 'https://w.workers.dev',
      sni: '10.0.0.1',
      crawl: false,
      _transport: t,
    });

    assert.equal(pool.status().total, 1);
    assert.equal(pool.status().routes[0].name, 'sni-10.0.0.1');
    pool.destroy();
  });

  it('workers 数组默认生成 SNI cross-product 路线', async () => {
    const t = healthyTransport();
    const pool = await createPool({
      workers: ['https://w1.workers.dev', 'https://w2.workers.dev'],
      sni: ['10.0.0.1', '10.0.0.2'],
      crawl: false,
      _transport: t,
    });

    const routes = pool.status().routes;
    assert.equal(routes.length, 4);
    assert.deepStrictEqual(new Set(routes.map(r => r.worker)), new Set(['w1-workers-dev', 'w2-workers-dev']));
    assert.ok(routes.every(r => r.type === 'sni'));
    pool.destroy();
  });

  it('direct: true 为每个 Worker 创建 direct route', async () => {
    const t = healthyTransport();
    const pool = await createPool({
      workers: [
        { name: 'east', url: 'https://east.workers.dev' },
        { name: 'west', url: 'https://west.workers.dev' },
      ],
      direct: true,
      crawl: false,
      _transport: t,
    });

    const routes = pool.status().routes;
    assert.deepStrictEqual(routes.map(r => r.name).sort(), ['direct-east', 'direct-west']);
    assert.ok(routes.every(r => r.type === 'direct'));
    pool.destroy();
  });

  it('crawl 模式产出 volatile 代理路线', async () => {
    const s1 = await startTcpServer();
    const s2 = await startTcpServer();
    const t = healthyTransport();
    try {
      mock.method(globalThis, 'fetch', async () =>
        new Response(`127.0.0.1:${s1.port}\n127.0.0.1:${s2.port}\n`)
      );

      const pool = await createPool({
        worker: 'https://w.workers.dev',
        crawl: true,
        sources: ['https://source.test/s5.txt'],
        validation: 'tcp',
        _transport: t,
      });

      const status = pool.status();
      assert.equal(status.total, 2);
      assert.ok(status.routes.every(r => r.volatile));
      assert.ok(status.routes.every(r => r.proxy));
      pool.destroy();
    } finally {
      s1.srv.close();
      s2.srv.close();
    }
  });

  it('crawl 模式默认本机抓取源列表', async () => {
    const s1 = await startTcpServer();
    const t = healthyTransport();
    const fetchUrls = [];
    try {
      mock.method(globalThis, 'fetch', async (url) => {
        fetchUrls.push(url);
        return workerEnvelope(`127.0.0.1:${s1.port}\n`);
      });

      const pool = await createPool({
        worker: 'https://w.workers.dev/',
        crawl: true,
        sources: ['https://source.test/s5.txt'],
        validation: 'tcp',
        _transport: t,
      });

      assert.ok(fetchUrls.length > 0);
      assert.ok(fetchUrls.every(url => url !== 'https://w.workers.dev/proxy'));
      pool.destroy();
    } finally {
      s1.srv.close();
    }
  });

  it('crawlViaWorker: true 时用 /proxy 端点抓取源列表', async () => {
    const s1 = await startTcpServer();
    const t = healthyTransport();
    const fetchUrls = [];
    try {
      mock.method(globalThis, 'fetch', async (url) => {
        fetchUrls.push(url);
        return workerEnvelope(`127.0.0.1:${s1.port}\n`);
      });

      const pool = await createPool({
        worker: 'https://w.workers.dev/',
        crawl: true,
        crawlViaWorker: true,
        sources: ['https://source.test/s5.txt'],
        validation: 'tcp',
        _transport: t,
      });

      assert.ok(fetchUrls.length > 0);
      assert.ok(fetchUrls.every(url => url === 'https://w.workers.dev/proxy'));
      pool.destroy();
    } finally {
      s1.srv.close();
    }
  });

  it('crawlViaWorker round-robin 用多个 Worker /proxy 抓源', async () => {
    const s1 = await startTcpServer();
    const t = healthyTransport();
    const fetchUrls = [];
    try {
      mock.method(globalThis, 'fetch', async (url) => {
        fetchUrls.push(url);
        return workerEnvelope(`127.0.0.1:${s1.port}\n`);
      });

      const pool = await createPool({
        workers: ['https://w1.workers.dev', 'https://w2.workers.dev'],
        crawl: true,
        crawlViaWorker: true,
        crawlWorkerStrategy: 'round-robin',
        sources: ['https://source.test/one.txt', 'https://source.test/two.txt'],
        validation: 'tcp',
        _transport: t,
      });

      assert.deepStrictEqual(fetchUrls, [
        'https://w1.workers.dev/proxy',
        'https://w2.workers.dev/proxy',
      ]);
      pool.destroy();
    } finally {
      s1.srv.close();
    }
  });

  it('混合模式 SNI + crawl 代理都出现', async () => {
    const s1 = await startTcpServer();
    const t = healthyTransport();
    try {
      mock.method(globalThis, 'fetch', async () =>
        new Response(`127.0.0.1:${s1.port}\n`)
      );

      const pool = await createPool({
        worker: 'https://w.workers.dev',
        sni: '10.0.0.1',
        crawl: true,
        sources: ['https://source.test/s5.txt'],
        validation: 'tcp',
        _transport: t,
      });

      const status = pool.status();
      assert.ok(status.total >= 2); // 1 sni + at least 1 proxy
      assert.ok(status.routes.some(r => r.sni && !r.volatile));
      assert.ok(status.routes.some(r => r.proxy && r.volatile));
      pool.destroy();
    } finally {
      s1.srv.close();
    }
  });

  it('maxProxyRoutes 限制代理路线数量', async () => {
    const servers = [];
    const ports = [];
    for (let i = 0; i < 5; i++) {
      const s = await startTcpServer();
      servers.push(s);
      ports.push(s.port);
    }
    const t = healthyTransport();
    try {
      mock.method(globalThis, 'fetch', async () =>
        new Response(ports.map(p => `127.0.0.1:${p}`).join('\n'))
      );

      const pool = await createPool({
        worker: 'https://w.workers.dev',
        maxProxyRoutes: 3,
        crawl: true,
        sources: ['https://source.test/s5.txt'],
        validation: 'tcp',
        _transport: t,
      });

      const proxyRoutes = pool.status().routes.filter(r => r.volatile);
      assert.ok(proxyRoutes.length <= 3);
      assert.ok(proxyRoutes.length > 0);
      pool.destroy();
    } finally {
      for (const s of servers) s.srv.close();
    }
  });

  it('proxy 默认 assign 到多个 Worker 且不随 Worker 数倍增', async () => {
    const servers = [];
    const ports = [];
    for (let i = 0; i < 4; i++) {
      const s = await startTcpServer();
      servers.push(s);
      ports.push(s.port);
    }
    const t = healthyTransport();
    try {
      mock.method(globalThis, 'fetch', async () =>
        new Response(ports.map(p => `127.0.0.1:${p}`).join('\n'))
      );

      const pool = await createPool({
        workers: [
          { name: 'a', url: 'https://a.workers.dev' },
          { name: 'b', url: 'https://b.workers.dev' },
        ],
        maxProxyRoutes: 4,
        perColo: 0,
        crawl: true,
        sources: ['https://source.test/s5.txt'],
        validation: 'tcp',
        _transport: t,
      });

      const proxyRoutes = pool.status().routes.filter(r => r.type === 'proxy');
      assert.equal(proxyRoutes.length, 4);
      assert.deepStrictEqual(new Set(proxyRoutes.map(r => r.worker)), new Set(['a', 'b']));
      pool.destroy();
    } finally {
      for (const s of servers) s.srv.close();
    }
  });

  it('proxy cross-product 模式生成 Worker x proxy 路线', async () => {
    const servers = [await startTcpServer(), await startTcpServer()];
    const t = healthyTransport();
    try {
      mock.method(globalThis, 'fetch', async () =>
        new Response(servers.map(s => `127.0.0.1:${s.port}`).join('\n'))
      );

      const pool = await createPool({
        workers: [
          { name: 'a', url: 'https://a.workers.dev' },
          { name: 'b', url: 'https://b.workers.dev' },
        ],
        proxyWorkerMode: 'cross-product',
        maxProxyRoutes: 4,
        perColo: 0,
        crawl: true,
        sources: ['https://source.test/s5.txt'],
        validation: 'tcp',
        _transport: t,
      });

      const proxyRoutes = pool.status().routes.filter(r => r.type === 'proxy');
      assert.equal(proxyRoutes.length, 4);
      assert.deepStrictEqual(new Set(proxyRoutes.map(r => r.worker)), new Set(['a', 'b']));
      assert.equal(new Set(proxyRoutes.map(r => r.name)).size, 4);
      pool.destroy();
    } finally {
      for (const s of servers) s.srv.close();
    }
  });

  it('0 路线时抛描述性错误', async () => {
    await assert.rejects(
      () => createPool({
        worker: 'https://w.workers.dev',
        crawl: false,
      }),
      /No routes available/
    );
  });

  it('destroy() 清理定时器且可重复调用', async () => {
    const t = healthyTransport();
    const pool = await createPool({
      worker: 'https://w.workers.dev',
      sni: '1.2.3.4',
      crawl: false,
      refreshInterval: 1000,
      _transport: t,
    });

    assert.equal(typeof pool.destroy, 'function');
    pool.destroy();
    pool.destroy();
  });

  it('refreshInterval: 0 不启动定时器', async () => {
    const t = healthyTransport();
    const pool = await createPool({
      worker: 'https://w.workers.dev',
      sni: '1.2.3.4',
      crawl: false,
      refreshInterval: 0,
      _transport: t,
    });

    assert.equal(pool.status().healthy, 1);
    pool.destroy();
  });

  it('log 回调被调用', async () => {
    const t = healthyTransport();
    const logs = [];
    const pool = await createPool({
      worker: 'https://w.workers.dev',
      sni: '1.2.3.4',
      crawl: false,
      log: (msg) => logs.push(msg),
      _transport: t,
    });

    assert.ok(logs.length > 0);
    assert.ok(logs.some(l => l.includes('SNI')));
    assert.ok(logs.some(l => l.includes('Pool ready')));
    pool.destroy();
  });

  it('perColo limits retained healthy proxy routes per colo', async () => {
    const servers = [];
    const ports = [];
    for (let i = 0; i < 4; i++) {
      const s = await startTcpServer();
      servers.push(s);
      ports.push(s.port);
    }
    const t = healthyTransport();
    try {
      mock.method(globalThis, 'fetch', async () =>
        new Response(ports.map(p => `127.0.0.1:${p}`).join('\n'))
      );

      const pool = await createPool({
        worker: 'https://w.workers.dev',
        maxProxyRoutes: 4,
        perColo: 2,
        crawl: true,
        sources: ['https://source.test/s5.txt'],
        validation: 'tcp',
        _transport: t,
      });

      const proxyRoutes = pool.status().routes.filter(r => r.volatile);
      assert.equal(proxyRoutes.length, 2);
      assert.ok(proxyRoutes.every(r => r.colo === 'LAX'));
      pool.destroy();
    } finally {
      for (const s of servers) s.srv.close();
    }
  });

  it('worker 传 /proxy 端点时路线仍使用 base URL', async () => {
    const calls = [];
    const transport = {
      async directFetch(url, opts) {
        calls.push({ type: 'direct', url, opts });
        return { status: 'ok' };
      },
      async sniFetch(sniIp, host, path, opts) {
        calls.push({ type: 'sni', sniIp, host, path, opts });
        return { status: 'ok' };
      },
      async proxyFetch() { throw new Error('not used'); },
    };

    const pool = await createPool({
      worker: 'https://w.workers.dev/proxy',
      sni: '1.2.3.4',
      crawl: false,
      _transport: transport,
    });

    assert.deepStrictEqual(
      calls.map(c => `${c.host}${c.path}`),
      ['w.workers.dev/health', 'w.workers.dev/ip'],
    );
    pool.destroy();
  });

  it('worker 传 /proxy 端点且 crawlViaWorker 时爬虫仍使用 /proxy 且代理路线使用 base URL', async () => {
    const s1 = await startTcpServer();
    const t = healthyTransport();
    const fetchUrls = [];
    try {
      mock.method(globalThis, 'fetch', async (url) => {
        fetchUrls.push(url);
        return workerEnvelope(`127.0.0.1:${s1.port}\n`);
      });

      const pool = await createPool({
        worker: 'https://w.workers.dev/proxy',
        crawl: true,
        crawlViaWorker: true,
        sources: ['https://source.test/s5.txt'],
        validation: 'tcp',
        _transport: t,
      });

      assert.ok(fetchUrls.length > 0);
      assert.ok(fetchUrls.every(url => url === 'https://w.workers.dev/proxy'));
      const proxyRoute = pool._routes.find(r => r.proxy);
      assert.equal(proxyRoute.workerUrl, 'https://w.workers.dev');
      pool.destroy();
    } finally {
      s1.srv.close();
    }
  });

  it('refresh 后的代理路线也使用 base URL', async () => {
    const servers = [await startTcpServer(), await startTcpServer()];
    const transport = healthyTransport();
    const logs = [];
    let fetchCount = 0;
    try {
      mock.method(globalThis, 'fetch', async () => {
        const port = servers[Math.min(fetchCount, servers.length - 1)].port;
        fetchCount++;
        return new Response(`127.0.0.1:${port}\n`);
      });

      const pool = await createPool({
        worker: 'https://w.workers.dev/proxy',
        crawl: true,
        sources: ['https://source.test/s5.txt'],
        validation: 'tcp',
        refreshInterval: 10,
        log: (msg) => logs.push(msg),
        _transport: transport,
      });

      await new Promise(resolve => setTimeout(resolve, 40));

      assert.ok(logs.some(l => l.includes('Refreshed')), 'expected refresh to run');
      const proxyRoutes = pool._routes.filter(r => r.proxy);
      assert.ok(proxyRoutes.length > 0);
      assert.ok(proxyRoutes.every(r => r.workerUrl === 'https://w.workers.dev'));
      pool.destroy();
    } finally {
      for (const s of servers) s.srv.close();
    }
  });

  it('refresh keeps existing proxy routes when new routes are unhealthy', async () => {
    const servers = [await startTcpServer(), await startTcpServer()];
    let fetchCount = 0;
    const transport = mockTransport({
      trace: 'colo=LAX\n',
      health: { status: 'ok' },
      ip: { cf_colo: 'LAX' },
    });
    try {
      mock.method(globalThis, 'fetch', async () => {
        const body = fetchCount === 0
          ? `127.0.0.1:${servers[0].port}\n`
          : `127.0.0.1:${servers[1].port}\n`;
        fetchCount++;
        return new Response(body);
      });

      const pool = await createPool({
        worker: 'https://w.workers.dev',
        crawl: true,
        sources: ['https://source.test/s5.txt'],
        validation: 'tcp',
        refreshInterval: 10,
        log: () => {},
        _transport: transport,
      });
      const originalProxy = pool._routes.find(r => r.proxy).proxy;
      transport.calls.length = 0;
      transport.proxyFetch = async (proxyUrl, host, path, opts) => {
        transport.calls.push({ type: 'proxy', key: path, proxyUrl, host, options: opts });
        if (path === '/cdn-cgi/trace') throw new Error('trace down');
        return { status: 'ok' };
      };

      await new Promise(resolve => setTimeout(resolve, 40));

      const proxyRoutes = pool._routes.filter(r => r.proxy);
      assert.equal(proxyRoutes.length, 1);
      assert.equal(proxyRoutes[0].proxy, originalProxy);
      pool.destroy();
    } finally {
      for (const s of servers) s.srv.close();
    }
  });

  it('records one reputation failure per proxy transport failure', async () => {
    const s1 = await startTcpServer();
    const failures = [];
    const reputationStore = {
      score() { return { score: 0, downgraded: false, reasons: [] }; },
      reportSuccess() {},
      reportFailure(proxy, details) { failures.push({ proxy, details }); },
    };
    const transport = mockTransport({ trace: new Error('trace down') });
    try {
      mock.method(globalThis, 'fetch', async () => new Response(`127.0.0.1:${s1.port}\n`));

      await assert.rejects(
        () => createPool({
          worker: 'https://w.workers.dev',
          crawl: true,
          sources: ['https://source.test/s5.txt'],
          validation: 'tcp',
          reputationStore,
          _transport: transport,
        }),
        /No healthy routes/,
      );

      assert.equal(failures.length, 1);
      assert.equal(failures[0].proxy, `socks5://127.0.0.1:${s1.port}`);
    } finally {
      s1.srv.close();
    }
  });

  it('requireProxyRoutes 开启时无健康代理路线会失败', async () => {
    const t = healthyTransport();
    mock.method(globalThis, 'fetch', async () => new Response(''));

    await assert.rejects(
      () => createPool({
        worker: 'https://w.workers.dev',
        sni: '1.2.3.4',
        crawl: true,
        sources: ['https://source.test/s5.txt'],
        validation: 'tcp',
        requireProxyRoutes: true,
        _transport: t,
      }),
      /No healthy proxy routes after crawl/,
    );
  });

  it('透传 token 和调度配置到 RoutePool', async () => {
    const t = healthyTransport();
    const pool = await createPool({
      worker: 'https://w.workers.dev',
      sni: '1.2.3.4',
      crawl: false,
      token: 'secret',
      strategy: 'latency',
      maxFails: 2,
      cooldownMs: 1234,
      _transport: t,
    });

    assert.equal(pool.status().strategy, 'latency');
    const healthCall = t.calls.find(c => c.key === '/health');
    assert.equal(healthCall.options.headers.Authorization, 'Bearer secret');
    pool.destroy();
  });

  it('crawl 模式日志包含源信息', async () => {
    const s1 = await startTcpServer();
    const t = healthyTransport();
    const logs = [];
    try {
      mock.method(globalThis, 'fetch', async () =>
        new Response(`127.0.0.1:${s1.port}\n`)
      );

      const pool = await createPool({
        worker: 'https://w.workers.dev',
        crawl: true,
        sources: ['https://source.test/s5.txt'],
        validation: 'tcp',
        log: (msg) => logs.push(msg),
        _transport: t,
      });

      assert.ok(logs.some(l => l.includes('Crawling')));
      assert.ok(logs.some(l => l.includes('Crawled')));
      pool.destroy();
    } finally {
      s1.srv.close();
    }
  });
});
