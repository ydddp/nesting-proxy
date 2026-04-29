// test/proxy-agent.test.mjs
// 代理隧道传输单元测试：mock TCP 服务器验证 CONNECT/SOCKS5 握手 + TLS 升级 + HTTP 响应解析
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { proxyRequest } from '../src/proxy-agent.mjs';

// ── 自签证书（openssl 运行时生成，Windows 兼容）──────────────────

let _certCache = undefined; // undefined=未尝试, null=不可用, object=可用

function getTestCert() {
  if (_certCache !== undefined) return _certCache;
  try {
    const tmpKey = path.join(os.tmpdir(), `np-test-${process.pid}.pem`);
    execFileSync('openssl', ['ecparam', '-genkey', '-name', 'prime256v1', '-noout', '-out', tmpKey]);
    const cert = execFileSync('openssl', [
      'req', '-new', '-x509', '-key', tmpKey,
      '-days', '1', '-subj', '/CN=test.workers.dev',
      '-addext', 'subjectAltName=DNS:test.workers.dev,DNS:localhost,IP:127.0.0.1',
    ]);
    const key = fs.readFileSync(tmpKey);
    fs.unlinkSync(tmpKey);
    _certCache = { key, cert };
  } catch {
    _certCache = null;
  }
  return _certCache;
}

// ── Mock 服务器工具 ─────────────────────────────────────────────

const _servers = []; // 统一收集，测试结束时关闭

/**
 * 创建 mock TCP 服务器，返回 { port, server }
 */
function createTcpServer(handler) {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      socket.on('error', () => {}); // 忽略客户端断开引起的错误
      handler(socket);
    });
    server.listen(0, '127.0.0.1', () => {
      _servers.push(server);
      resolve({ port: server.address().port, server });
    });
  });
}

// 所有 describe 共享的清理
after(async () => {
  for (const s of _servers) {
    await new Promise(r => { s.close(r); setTimeout(r, 100); });
  }
});

// ── 测试 ────────────────────────────────────────────────────────

describe('proxyRequest', () => {

  describe('URL 解析', () => {
    it('rejects unsupported protocol', async () => {
      await assert.rejects(
        () => proxyRequest('ftp://1.2.3.4:21', 'w.dev', '/health'),
        /Unsupported proxy URL/,
      );
    });

    it('rejects malformed URL', async () => {
      await assert.rejects(
        () => proxyRequest('not-a-url', 'w.dev', '/health'),
        /Unsupported proxy URL/,
      );
    });
  });

  describe('HTTP CONNECT 隧道', () => {
    it('sends correct CONNECT request bytes', async () => {
      let received = '';
      const { port } = await createTcpServer((socket) => {
        socket.on('data', (chunk) => {
          received += chunk.toString();
          // 收到 CONNECT 后立刻关闭，只验证发送的字节
          socket.end();
        });
      });

      await assert.rejects(
        () => proxyRequest(`http://127.0.0.1:${port}`, 'np.workers.dev', '/health', { timeout: 3000 }),
      );

      assert.ok(received.startsWith('CONNECT np.workers.dev:443 HTTP/1.1\r\n'), `got: ${received.slice(0, 80)}`);
      assert.ok(received.includes('Host: np.workers.dev:443'));
    });

    it('reports CONNECT failure with status line', async () => {
      const { port } = await createTcpServer((socket) => {
        socket.on('data', () => {
          socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        });
      });

      await assert.rejects(
        () => proxyRequest(`http://127.0.0.1:${port}`, 'np.workers.dev', '/health', { timeout: 3000 }),
        /Proxy CONNECT failed: HTTP\/1\.1 403 Forbidden/,
      );
    });

    it('completes full request through CONNECT tunnel', async () => {
      const certs = getTestCert();
      if (!certs) { console.log('    # skip: openssl unavailable'); return; }

      const workerHost = 'test.workers.dev';
      const responseJson = { status: 'ok', cf_colo: 'NRT' };

      const { port } = await createTcpServer((socket) => {
        let buf = '';
        const onData = (chunk) => {
          buf += chunk.toString();
          if (!buf.includes('\r\n\r\n')) return;
          socket.removeListener('data', onData);

          if (!buf.startsWith('CONNECT')) { socket.end(); return; }

          // 回复 200，建立隧道
          socket.write('HTTP/1.1 200 Connection established\r\n\r\n');

          // 在同一 socket 上启动 TLS 服务端
          const tlsSock = new tls.TLSSocket(socket, {
            isServer: true, key: certs.key, cert: certs.cert,
          });
          tlsSock.on('error', () => {});

          let httpBuf = '';
          tlsSock.on('data', (c) => {
            httpBuf += c.toString();
            if (!httpBuf.includes('\r\n\r\n')) return;
            const body = JSON.stringify(responseJson);
            tlsSock.end(`HTTP/1.1 200 OK\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
          });
        };
        socket.on('data', onData);
      });

      const result = await proxyRequest(`http://127.0.0.1:${port}`, workerHost, '/health', { timeout: 5000, rejectUnauthorized: false });
      assert.deepStrictEqual(result, responseJson);
    });
  });

  describe('SOCKS5 隧道', () => {
    it('sends correct SOCKS5 greeting bytes', async () => {
      const chunks = [];
      const { port } = await createTcpServer((socket) => {
        socket.on('data', (chunk) => {
          chunks.push(Buffer.from(chunk));
          socket.end(); // 立刻关闭
        });
      });

      await assert.rejects(
        () => proxyRequest(`socks5://127.0.0.1:${port}`, 'w.dev', '/health', { timeout: 3000 }),
      );

      assert.ok(chunks.length >= 1, 'should have received at least 1 chunk');
      const greeting = chunks[0];
      assert.equal(greeting[0], 0x05, 'VER = 5');
      assert.equal(greeting[1], 0x01, 'NMETHODS = 1');
      assert.equal(greeting[2], 0x00, 'METHOD = no auth');
    });

    it('handles SOCKS5 handshake failure', async () => {
      const { port } = await createTcpServer((socket) => {
        socket.on('data', () => {
          // 回复不支持的认证方法
          socket.end(Buffer.from([0x05, 0xFF]));
        });
      });

      await assert.rejects(
        () => proxyRequest(`socks5://127.0.0.1:${port}`, 'w.dev', '/health', { timeout: 3000 }),
        /SOCKS5 handshake failed/,
      );
    });

    it('sends correct SOCKS5 connect request after greeting', async () => {
      const chunks = [];
      const { port } = await createTcpServer((socket) => {
        let step = 0;
        socket.on('data', (chunk) => {
          chunks.push(Buffer.from(chunk));
          if (step === 0) {
            socket.write(Buffer.from([0x05, 0x00])); // 握手成功
            step = 1;
          } else {
            socket.end(); // 收到连接请求后关闭
          }
        });
      });

      await assert.rejects(
        () => proxyRequest(`socks5://127.0.0.1:${port}`, 'w.dev', '/health', { timeout: 3000 }),
      );

      assert.ok(chunks.length >= 2, `expected >=2 chunks, got ${chunks.length}`);
      const conn = chunks[1];
      assert.equal(conn[0], 0x05, 'VER');
      assert.equal(conn[1], 0x01, 'CMD = connect');
      assert.equal(conn[2], 0x00, 'RSV');
      assert.equal(conn[3], 0x03, 'ATYP = domain');
      assert.equal(conn[4], 5, 'domain length');
      assert.equal(conn.slice(5, 10).toString(), 'w.dev');
      assert.equal(conn.readUInt16BE(10), 443, 'port = 443');
    });

    it('completes full request through SOCKS5 tunnel', async () => {
      const certs = getTestCert();
      if (!certs) { console.log('    # skip: openssl unavailable'); return; }

      const workerHost = 'test.workers.dev';
      const responseJson = { healthy: true };

      const { port } = await createTcpServer((socket) => {
        let step = 0;
        socket.on('data', (chunk) => {
          if (step === 0) {
            socket.write(Buffer.from([0x05, 0x00])); // 握手成功
            step = 1;
            return;
          }
          if (step === 1) {
            // 连接成功：VER=05 REP=00 RSV=00 ATYP=01 BND.ADDR=0.0.0.0 BND.PORT=0
            socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            step = 2;

            // 隧道建立，启动 TLS 服务端
            const tlsSock = new tls.TLSSocket(socket, {
              isServer: true, key: certs.key, cert: certs.cert,
            });
            tlsSock.on('error', () => {});

            let httpBuf = '';
            tlsSock.on('data', (c) => {
              httpBuf += c.toString();
              if (!httpBuf.includes('\r\n\r\n')) return;
              const body = JSON.stringify(responseJson);
              tlsSock.end(`HTTP/1.1 200 OK\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
            });
            return;
          }
        });
      });

      const result = await proxyRequest(`socks5://127.0.0.1:${port}`, workerHost, '/health', { timeout: 5000, rejectUnauthorized: false });
      assert.deepStrictEqual(result, responseJson);
    });
  });

  describe('超时', () => {
    it('rejects on timeout when proxy never responds', async () => {
      const { port } = await createTcpServer(() => {
        // 不做任何事，让连接挂起
      });

      await assert.rejects(
        () => proxyRequest(`http://127.0.0.1:${port}`, 'w.dev', '/health', { timeout: 500 }),
        /timeout/i,
      );
    });
  });

  describe('chunked 响应', () => {
    it('decodes chunked transfer-encoding', async () => {
      const certs = getTestCert();
      if (!certs) { console.log('    # skip: openssl unavailable'); return; }

      const responseJson = { chunked: true, data: 'hello' };
      const jsonStr = JSON.stringify(responseJson);

      const { port } = await createTcpServer((socket) => {
        let buf = '';
        const onData = (chunk) => {
          buf += chunk.toString();
          if (!buf.includes('\r\n\r\n')) return;
          socket.removeListener('data', onData);

          if (!buf.startsWith('CONNECT')) { socket.end(); return; }

          socket.write('HTTP/1.1 200 Connection established\r\n\r\n');

          const tlsSock = new tls.TLSSocket(socket, {
            isServer: true, key: certs.key, cert: certs.cert,
          });
          tlsSock.on('error', () => {});

          let httpBuf = '';
          tlsSock.on('data', (c) => {
            httpBuf += c.toString();
            if (!httpBuf.includes('\r\n\r\n')) return;
            // 分两个 chunk 发送
            const c1 = jsonStr.slice(0, 10);
            const c2 = jsonStr.slice(10);
            let resp = 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n';
            resp += `${c1.length.toString(16)}\r\n${c1}\r\n`;
            resp += `${c2.length.toString(16)}\r\n${c2}\r\n`;
            resp += '0\r\n\r\n';
            tlsSock.end(resp);
          });
        };
        socket.on('data', onData);
      });

      const result = await proxyRequest(`http://127.0.0.1:${port}`, 'test.workers.dev', '/proxy', { timeout: 5000, rejectUnauthorized: false });
      assert.deepStrictEqual(result, responseJson);
    });
  });
});
