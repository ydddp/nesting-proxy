// test/proxy-source.test.mjs
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { ProxySource } from '../src/proxy-source.mjs';

// 工具：创建临时文件
const tmpFiles = [];
async function writeTmpFile(content) {
  const name = `proxy-source-test-${randomBytes(6).toString('hex')}.txt`;
  const path = join(tmpdir(), name);
  await writeFile(path, content, 'utf8');
  tmpFiles.push(path);
  return path;
}

// 工具：启动 TCP 服务器（OS 随机端口）
function startTcpServer() {
  return new Promise(resolve => {
    const srv = createServer(sock => sock.destroy());
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      resolve({ srv, port });
    });
  });
}

afterEach(async () => {
  // 清理临时文件
  while (tmpFiles.length) {
    try { await unlink(tmpFiles.pop()); } catch {}
  }
});

describe('ProxySource', () => {

  describe('constructor', () => {
    it('缺少 proxies 和 filePath 时抛出错误', () => {
      assert.throws(
        () => new ProxySource({ workerUrl: 'https://w.dev' }),
        /proxies.*filePath/
      );
    });

    it('缺少 workerUrl 时抛出错误', () => {
      assert.throws(
        () => new ProxySource({ proxies: ['http://1.2.3.4:80'] }),
        /workerUrl/
      );
    });
  });

  describe('load() from array', () => {
    it('正确解析代理数组', async () => {
      const src = new ProxySource({
        proxies: ['http://1.2.3.4:8080', 'socks5://5.6.7.8:1080'],
        workerUrl: 'https://w.dev',
      });
      const list = await src.load();
      assert.equal(list.length, 2);
      assert.equal(list[0].protocol, 'http');
      assert.equal(list[0].host, '1.2.3.4');
      assert.equal(list[0].port, 8080);
      assert.equal(list[1].protocol, 'socks5');
      assert.equal(list[1].port, 1080);
    });
  });

  describe('load() from file', () => {
    it('从文件加载，跳过注释和空行', async () => {
      const path = await writeTmpFile([
        '# 这是注释',
        '',
        'http://10.0.0.1:3128',
        '  socks5://10.0.0.2:1080  ',
        'ftp://invalid:21',
        'not-a-url',
        'https://10.0.0.3:443',
      ].join('\n'));

      const src = new ProxySource({ filePath: path, workerUrl: 'https://w.dev' });
      const list = await src.load();
      assert.equal(list.length, 3);
      assert.equal(list[0].host, '10.0.0.1');
      assert.equal(list[1].protocol, 'socks5');
      assert.equal(list[2].protocol, 'https');
    });
  });

  describe('load() deduplication', () => {
    it('相同 protocol + host:port 去重', async () => {
      const src = new ProxySource({
        proxies: [
          'http://1.2.3.4:8080',
          'http://1.2.3.4:8080',          // 完全重复
          'https://1.2.3.4:8080',         // 协议不同，应保留
          'socks5://1.2.3.4:8080',        // 协议不同，应保留
          'http://5.6.7.8:9090',
        ],
        workerUrl: 'https://w.dev',
      });
      const list = await src.load();
      assert.equal(list.length, 4);
      assert.deepStrictEqual(
        list.map(p => p.url),
        [
          'http://1.2.3.4:8080',
          'https://1.2.3.4:8080',
          'socks5://1.2.3.4:8080',
          'http://5.6.7.8:9090',
        ],
      );
    });
  });

  describe('load() skips invalid', () => {
    it('跳过不支持的协议和格式', async () => {
      const src = new ProxySource({
        proxies: [
          'ftp://nope:21',
          'ws://nope:80',
          'just-a-string',
          '://malformed',
          'http://good:8080',
        ],
        workerUrl: 'https://w.dev',
      });
      const list = await src.load();
      assert.equal(list.length, 1);
      assert.equal(list[0].host, 'good');
    });
  });

  describe('validate()', () => {
    it('通过 TCP 连通测试的代理保留，不可达的过滤', async () => {
      // 启动两个真实 TCP 服务器
      const s1 = await startTcpServer();
      const s2 = await startTcpServer();

      try {
        const list = [
          { protocol: 'http', host: '127.0.0.1', port: s1.port, url: `http://127.0.0.1:${s1.port}` },
          { protocol: 'http', host: '127.0.0.1', port: s2.port, url: `http://127.0.0.1:${s2.port}` },
          // 用一个极可能不监听的端口模拟不可达
          { protocol: 'http', host: '127.0.0.1', port: 1, url: 'http://127.0.0.1:1' },
        ];

        const src = new ProxySource({ proxies: ['http://x:1'], workerUrl: 'https://w.dev', validation: 'tcp' });
        const valid = await src.validate(list);

        // 两个真实服务器应该通过
        assert.equal(valid.length, 2);
        const ports = valid.map(v => v.port).sort((a, b) => a - b);
        assert.deepStrictEqual(ports, [s1.port, s2.port].sort((a, b) => a - b));
      } finally {
        s1.srv.close();
        s2.srv.close();
      }
    });
  });

  describe('toRoutes()', () => {
    it('生成正确的路由配置格式', () => {
      const src = new ProxySource({
        proxies: ['http://x:1'],
        workerUrl: 'https://worker.example.dev/proxy',
      });
      const routes = src.toRoutes([
        { protocol: 'http', host: '1.2.3.4', port: 8080, url: 'http://1.2.3.4:8080' },
      ]);

      assert.equal(routes.length, 1);
      assert.equal(routes[0].name, 'proxy-1.2.3.4-8080');
      assert.equal(routes[0].worker, 'https://worker.example.dev');
      assert.equal(routes[0].proxy, 'http://1.2.3.4:8080');
      assert.equal(routes[0].volatile, true);
    });

    it('maxRoutes 截断', () => {
      const src = new ProxySource({
        proxies: ['http://x:1'],
        workerUrl: 'https://w.dev',
        maxRoutes: 5,
      });

      // 构造 30 个代理
      const proxies = Array.from({ length: 30 }, (_, i) => ({
        protocol: 'http',
        host: `10.0.0.${i + 1}`,
        port: 8080,
        url: `http://10.0.0.${i + 1}:8080`,
      }));

      const routes = src.toRoutes(proxies);
      assert.equal(routes.length, 5);
      // 每个路由都有正确的字段
      for (const r of routes) {
        assert.ok(r.name.startsWith('proxy-'));
        assert.equal(r.worker, 'https://w.dev');
        assert.ok(r.proxy.startsWith('http://'));
        assert.equal(r.volatile, true);
      }
    });
  });

  describe('init() end-to-end', () => {
    it('加载 + 验证 + 生成路由完整流程', async () => {
      const s1 = await startTcpServer();
      const s2 = await startTcpServer();

      try {
        const src = new ProxySource({
          proxies: [
            `http://127.0.0.1:${s1.port}`,
            `http://127.0.0.1:${s2.port}`,
            'http://127.0.0.1:1', // 不可达
          ],
          workerUrl: 'https://worker.test.dev',
          maxRoutes: 10,
          validation: 'tcp',
        });

        const routes = await src.init();

        // 应该只有两个可达的服务器
        assert.equal(routes.length, 2);
        for (const r of routes) {
          assert.equal(r.worker, 'https://worker.test.dev');
          assert.equal(r.volatile, true);
          assert.ok(r.name.startsWith('proxy-127.0.0.1-'));
        }
      } finally {
        s1.srv.close();
        s2.srv.close();
      }
    });
  });
});
