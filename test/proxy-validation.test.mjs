import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { parseTraceColo, validateProxy } from '../src/proxy-validation.mjs';

const servers = [];

function createServer(handler) {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      handler(socket);
    });
    server.listen(0, '127.0.0.1', () => {
      servers.push(server);
      resolve({ server, port: server.address().port });
    });
  });
}

after(async () => {
  for (const server of servers) {
    await new Promise(resolve => server.close(resolve));
  }
});

describe('validateProxy', () => {
  it('validates HTTP CONNECT success and failure', async () => {
    const ok = await createServer((socket) => {
      socket.on('data', () => socket.end('HTTP/1.1 200 Connection established\r\n\r\n'));
    });
    const forbidden = await createServer((socket) => {
      socket.on('data', () => socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'));
    });

    assert.equal(
      await validateProxy(
        { protocol: 'http', host: '127.0.0.1', port: ok.port, url: `http://127.0.0.1:${ok.port}` },
        { workerHost: 'w.workers.dev', validation: 'connect', timeout: 500 },
      ),
      true,
    );
    assert.equal(
      await validateProxy(
        { protocol: 'http', host: '127.0.0.1', port: forbidden.port, url: `http://127.0.0.1:${forbidden.port}` },
        { workerHost: 'w.workers.dev', validation: 'connect', timeout: 500 },
      ),
      false,
    );
  });

  it('validates SOCKS5 CONNECT success and failure', async () => {
    const ok = await createServer((socket) => {
      let step = 0;
      socket.on('data', () => {
        if (step === 0) {
          step = 1;
          socket.write(Buffer.from([0x05, 0x00]));
          return;
        }
        socket.end(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      });
    });
    const bad = await createServer((socket) => {
      socket.on('data', () => socket.end(Buffer.from([0x05, 0xff])));
    });

    assert.equal(
      await validateProxy(
        { protocol: 'socks5', host: '127.0.0.1', port: ok.port, url: `socks5://127.0.0.1:${ok.port}` },
        { workerHost: 'w.workers.dev', validation: 'connect', timeout: 500 },
      ),
      true,
    );
    assert.equal(
      await validateProxy(
        { protocol: 'socks5', host: '127.0.0.1', port: bad.port, url: `socks5://127.0.0.1:${bad.port}` },
        { workerHost: 'w.workers.dev', validation: 'connect', timeout: 500 },
      ),
      false,
    );
  });

  it('supports tcp mode', async () => {
    const tcp = await createServer((socket) => socket.end());
    assert.equal(
      await validateProxy(
        { protocol: 'http', host: '127.0.0.1', port: tcp.port, url: `http://127.0.0.1:${tcp.port}` },
        { validation: 'tcp', timeout: 500 },
      ),
      true,
    );
  });

  it('returns false when proxy closes before CONNECT response', async () => {
    const closed = await createServer((socket) => socket.end());
    assert.equal(
      await validateProxy(
        { protocol: 'http', host: '127.0.0.1', port: closed.port, url: `http://127.0.0.1:${closed.port}` },
        { workerHost: 'w.workers.dev', validation: 'connect', timeout: 500 },
      ),
      false,
    );
  });
});

describe('parseTraceColo', () => {
  it('parses Cloudflare trace colo', () => {
    assert.equal(parseTraceColo('ip=203.0.113.1\ncolo=NRT\n'), 'NRT');
  });

  it('returns null when trace body has no colo', () => {
    assert.equal(parseTraceColo('ip=203.0.113.1\n'), null);
  });
});
