// test/crawl-proxies.test.mjs
import { describe, it, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { extractProxies, formatOutput, crawlProxies } from '../src/crawl-proxies.mjs';

function startTcpServer() {
  return new Promise(resolve => {
    const srv = createServer(sock => sock.destroy());
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

function mockFetch(impl) {
  return mock.method(globalThis, 'fetch', impl);
}

function workerEnvelope(body) {
  return new Response(JSON.stringify({ status: 200, body }), {
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => mock.restoreAll());

describe('extractProxies', () => {
  it('从纯文本提取 ip:port', () => {
    const result = extractProxies('1.2.3.4:1080\n5.6.7.8:9050\n');
    assert.deepStrictEqual(result, ['1.2.3.4:1080', '5.6.7.8:9050']);
  });

  it('从 HTML 中提取', () => {
    const html = '<td>10.0.0.1:8080</td><td>20.0.0.2:1080</td>';
    const result = extractProxies(html);
    assert.deepStrictEqual(result, ['10.0.0.1:8080', '20.0.0.2:1080']);
  });

  it('去重', () => {
    const result = extractProxies('1.1.1.1:80\n2.2.2.2:80\n1.1.1.1:80\n');
    assert.deepStrictEqual(result, ['1.1.1.1:80', '2.2.2.2:80']);
  });

  it('空文本返回空数组', () => {
    assert.deepStrictEqual(extractProxies(''), []);
    assert.deepStrictEqual(extractProxies('no proxies here'), []);
  });

  it('处理边界端口', () => {
    const result = extractProxies('1.2.3.4:1\n5.6.7.8:65535\n');
    assert.equal(result.length, 2);
  });
});

describe('formatOutput', () => {
  it('每行一个代理 + 时间戳尾行', () => {
    const output = formatOutput(['socks5://1.2.3.4:1080', 'socks5://5.6.7.8:9050']);
    const lines = output.trim().split('\n');
    assert.equal(lines[0], 'socks5://1.2.3.4:1080');
    assert.equal(lines[1], 'socks5://5.6.7.8:9050');
    assert.ok(lines[2].startsWith('# Generated at'));
    assert.ok(lines[2].includes('2 SOCKS5 proxies'));
  });
});

describe('crawlProxies', () => {
  it('不传 workerUrl 且 sources 为空时返回空数组', async () => {
    const result = await crawlProxies({ sources: [] });
    assert.deepStrictEqual(result, []);
    assert.deepStrictEqual(result._sourceStats, []);
  });

  it('本机抓取并提取代理', async () => {
    const s1 = await startTcpServer();
    const s2 = await startTcpServer();
    try {
      mockFetch(async () => new Response(
        `127.0.0.1:${s1.port}\n127.0.0.1:${s2.port}\n127.0.0.1:1\n`
      ));

      const result = await crawlProxies({
        sources: ['https://source1.test/socks5.txt'],
        validation: 'tcp',
        trackHealth: false,
      });

      assert.equal(result.length, 2);
      assert.ok(result.every(r => r.startsWith('socks5://127.0.0.1:')));
    } finally {
      s1.srv.close();
      s2.srv.close();
    }
  });

  it('无 workerHost 时默认使用 tcp 验证', async () => {
    const s1 = await startTcpServer();
    try {
      mockFetch(async () => new Response(`127.0.0.1:${s1.port}\n`));

      const result = await crawlProxies({
        sources: ['https://source1.test/socks5.txt'],
      });

      assert.deepStrictEqual(result, [`socks5://127.0.0.1:${s1.port}`]);
    } finally {
      s1.srv.close();
    }
  });

  it('显式 connect 验证仍要求 workerHost 或 workerUrl', async () => {
    mockFetch(async () => new Response('127.0.0.1:1\n'));

    await assert.rejects(
      () => crawlProxies({
        sources: ['https://source1.test/socks5.txt'],
        validation: 'connect',
      }),
      /workerHost or workerUrl/,
    );
  });

  it('显式传 workerUrl 时通过 Worker 抓源', async () => {
    const s1 = await startTcpServer();
    const fetchUrls = [];
    try {
      mockFetch(async (url) => {
        fetchUrls.push(url);
        return workerEnvelope(`127.0.0.1:${s1.port}\n`);
      });

      const result = await crawlProxies({
        workerUrl: 'https://fake.workers.dev/proxy',
        sources: ['https://source1.test/socks5.txt'],
        validation: 'tcp',
      });

      assert.equal(result.length, 1);
      assert.deepStrictEqual(fetchUrls, ['https://fake.workers.dev/proxy']);
    } finally {
      s1.srv.close();
    }
  });

  it('抓取源列表时携带 token', async () => {
    const s1 = await startTcpServer();
    const authHeaders = [];
    try {
      mockFetch(async (_url, init) => {
        authHeaders.push(init.headers.Authorization);
        return workerEnvelope(`127.0.0.1:${s1.port}\n`);
      });

      await crawlProxies({
        workerUrl: 'https://fake.workers.dev/proxy',
        sources: ['https://source1.test/socks5.txt'],
        validation: 'tcp',
        token: 'secret',
      });

      assert.deepStrictEqual(authHeaders, ['Bearer secret']);
    } finally {
      s1.srv.close();
    }
  });

  it('源失败时不崩溃，继续其他源', async () => {
    const s1 = await startTcpServer();
    try {
      let callCount = 0;
      mockFetch(async () => {
        callCount++;
        if (callCount === 1) throw new Error('network error');
        return workerEnvelope(`127.0.0.1:${s1.port}\n`);
      });

      const result = await crawlProxies({
        sources: ['https://fail.test/bad.txt', 'https://good.test/socks5.txt'],
        validation: 'tcp',
        trackHealth: false,
      });

      assert.equal(result.length, 1);
      assert.ok(result[0].includes(String(s1.port)));
    } finally {
      s1.srv.close();
    }
  });

  it('跨源去重', async () => {
    const s1 = await startTcpServer();
    try {
      mockFetch(async () => workerEnvelope(`127.0.0.1:${s1.port}\n`));

      const result = await crawlProxies({
        sources: ['https://a.test/s5.txt', 'https://b.test/s5.txt'],
        validation: 'tcp',
        trackHealth: false,
      });

      assert.equal(result.length, 1);
    } finally {
      s1.srv.close();
    }
  });

  it('onProgress 回调被触发', async () => {
    const s1 = await startTcpServer();
    try {
      mockFetch(async () => workerEnvelope(`127.0.0.1:${s1.port}\n`));

      const calls = [];
      await crawlProxies({
        sources: ['https://test.test/s5.txt'],
        validation: 'tcp',
        trackHealth: false,
        onProgress(done, total, passed) { calls.push({ done, total, passed }); },
      });

      assert.ok(calls.length > 0);
      const last = calls[calls.length - 1];
      assert.equal(last.done, last.total);
      assert.ok(last.passed >= 1);
    } finally {
      s1.srv.close();
    }
  });

  it('过滤无效端口', async () => {
    mockFetch(async () => new Response('1.2.3.4:0\n5.6.7.8:99999\n'));

    const result = await crawlProxies({
      sources: ['https://test.test/s5.txt'],
      validation: 'tcp',
      trackHealth: false,
    });

    assert.equal(result.length, 0);
  });

  it('detailed 模式返回源健康和代理元数据', async () => {
    const s1 = await startTcpServer();
    try {
      mockFetch(async () => new Response(`127.0.0.1:${s1.port}\n`));

      const result = await crawlProxies({
        sources: ['https://source.test/s5.txt'],
        validation: 'tcp',
        detailed: true,
      });

      assert.deepStrictEqual(result.proxies, [`socks5://127.0.0.1:${s1.port}`]);
      assert.deepStrictEqual(result.sourceStats, [{ url: 'https://source.test/s5.txt', fetched: 1, alive: 1 }]);
      assert.equal(result.proxyMeta[0].url, `socks5://127.0.0.1:${s1.port}`);
      assert.deepStrictEqual(result.proxyMeta[0].sources, ['https://source.test/s5.txt']);
    } finally {
      s1.srv.close();
    }
  });
});
