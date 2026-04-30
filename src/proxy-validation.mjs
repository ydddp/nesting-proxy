import net from 'node:net';
import tls from 'node:tls';
import { tcpProbe } from './utils.mjs';
import { proxyRequest } from './proxy-agent.mjs';
import { authHeaders } from './auth.mjs';

export async function validateProxy(proxy, {
  workerHost,
  validation = 'connect',
  timeout = 5000,
  token,
} = {}) {
  if (validation === 'tcp') {
    return tcpProbe(proxy.host, proxy.port, timeout);
  }

  if (!workerHost) throw new Error('workerHost is required for proxy validation');

  if (validation === 'health') {
    try {
      const json = await proxyRequest(proxy.url, workerHost, '/health', {
        timeout,
        headers: authHeaders(token),
      });
      return json?.status === 'ok';
    } catch {
      return false;
    }
  }

  if (validation === 'connect') {
    return validateConnect(proxy, workerHost, timeout);
  }

  throw new Error(`Unsupported proxy validation mode: ${validation}`);
}

export async function validateCloudflareTrace(proxy, {
  timeout = 5000,
} = {}) {
  try {
    const body = await proxyTextRequest(proxy, '1.1.1.1', '/cdn-cgi/trace', { timeout });
    const colo = parseTraceColo(body);
    return colo ? { ok: true, colo } : { ok: false, colo: null };
  } catch {
    return { ok: false, colo: null };
  }
}

export function parseTraceColo(body) {
  const match = String(body || '').match(/^colo=([A-Z0-9_-]+)$/m);
  return match ? match[1] : null;
}

function validateConnect(proxy, workerHost, timeout) {
  return new Promise((resolve) => {
    const socket = net.connect(proxy.port, proxy.host);
    let settled = false;

    const done = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };

    socket.setTimeout(timeout);
    socket.on('error', () => done(false));
    socket.on('timeout', () => done(false));
    socket.on('close', () => done(false));

    socket.on('connect', () => {
      if (proxy.protocol === 'socks5') {
        validateSocks5Connect(socket, workerHost, done);
      } else {
        validateHttpConnect(socket, workerHost, done);
      }
    });
  });
}

function validateHttpConnect(socket, workerHost, done) {
  let buf = '';
  const finish = (ok) => {
    socket.removeListener('data', onData);
    done(ok);
  };
  const onData = (chunk) => {
    buf += chunk.toString();
    if (!buf.includes('\r\n\r\n')) return;
    const statusLine = buf.slice(0, buf.indexOf('\r\n'));
    const code = Number(statusLine.split(' ')[1]);
    finish(code === 200);
  };
  socket.on('data', onData);
  socket.write(`CONNECT ${workerHost}:443 HTTP/1.1\r\nHost: ${workerHost}:443\r\n\r\n`);
}

function validateSocks5Connect(socket, workerHost, done) {
  let step = 0;
  let pending = Buffer.alloc(0);

  const finish = (ok) => {
    socket.removeListener('data', onData);
    done(ok);
  };

  const onData = (chunk) => {
    pending = Buffer.concat([pending, chunk]);

    if (step === 0) {
      if (pending.length < 2) return;
      if (pending[0] !== 0x05 || pending[1] !== 0x00) return finish(false);
      pending = pending.slice(2);
      step = 1;

      const hostBuf = Buffer.from(workerHost, 'ascii');
      const req = Buffer.alloc(7 + hostBuf.length);
      req[0] = 0x05;
      req[1] = 0x01;
      req[2] = 0x00;
      req[3] = 0x03;
      req[4] = hostBuf.length;
      hostBuf.copy(req, 5);
      req.writeUInt16BE(443, 5 + hostBuf.length);
      socket.write(req);
    }

    if (step === 1) {
      if (pending.length < 4) return;
      if (pending[0] !== 0x05 || pending[1] !== 0x00) return finish(false);

      const atyp = pending[3];
      let replyLen = 10;
      if (atyp === 0x04) replyLen = 22;
      else if (atyp === 0x03) {
        if (pending.length < 5) return;
        replyLen = 5 + pending[4] + 2;
      }
      if (pending.length < replyLen) return;
      finish(true);
    }
  };

  socket.on('data', onData);
  socket.write(Buffer.from([0x05, 0x01, 0x00]));
}

function proxyTextRequest(proxy, host, path, options = {}) {
  return new Promise((resolve, reject) => {
    const timeout = options.timeout || 5000;
    const socket = net.connect(proxy.port, proxy.host);
    let settled = false;

    const done = (err, body) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) reject(err);
      else resolve(body);
    };

    socket.setTimeout(timeout);
    socket.on('error', (e) => done(e));
    socket.on('timeout', () => done(new Error('Proxy trace timeout')));
    socket.on('close', () => done(new Error('Proxy closed during trace validation')));

    socket.on('connect', () => {
      const onTunnel = (ok) => {
        if (!ok) return done(new Error('Proxy tunnel failed'));
        tlsTextRequest(socket, host, path, timeout, done);
      };
      if (proxy.protocol === 'socks5') {
        validateSocks5Connect(socket, host, onTunnel);
      } else {
        validateHttpConnect(socket, host, onTunnel);
      }
    });
  });
}

function tlsTextRequest(socket, host, path, timeout, done) {
  const tlsSocket = tls.connect({
    socket,
    servername: host,
  });
  let raw = Buffer.alloc(0);

  tlsSocket.setTimeout(timeout);
  tlsSocket.on('error', (e) => done(e));
  tlsSocket.on('timeout', () => done(new Error('Trace TLS timeout')));
  tlsSocket.on('secureConnect', () => {
    tlsSocket.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
  });
  tlsSocket.on('data', (chunk) => {
    raw = Buffer.concat([raw, chunk]);
  });
  tlsSocket.on('end', () => {
    const sep = raw.indexOf('\r\n\r\n');
    if (sep === -1) return done(new Error('Trace response missing headers'));
    const head = raw.slice(0, sep).toString();
    const status = Number(head.split(/\s+/)[1]);
    if (status < 200 || status >= 300) return done(new Error(`Trace HTTP ${status}`));
    done(null, raw.slice(sep + 4).toString());
  });
}
