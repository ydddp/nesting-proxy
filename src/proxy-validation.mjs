import net from 'node:net';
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
  socket.on('data', (chunk) => {
    buf += chunk.toString();
    if (!buf.includes('\r\n\r\n')) return;
    const statusLine = buf.slice(0, buf.indexOf('\r\n'));
    const code = Number(statusLine.split(' ')[1]);
    done(code === 200);
  });
  socket.write(`CONNECT ${workerHost}:443 HTTP/1.1\r\nHost: ${workerHost}:443\r\n\r\n`);
}

function validateSocks5Connect(socket, workerHost, done) {
  let step = 0;
  let pending = Buffer.alloc(0);

  socket.on('data', (chunk) => {
    pending = Buffer.concat([pending, chunk]);

    if (step === 0) {
      if (pending.length < 2) return;
      if (pending[0] !== 0x05 || pending[1] !== 0x00) return done(false);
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
      if (pending[0] !== 0x05 || pending[1] !== 0x00) return done(false);

      const atyp = pending[3];
      let replyLen = 10;
      if (atyp === 0x04) replyLen = 22;
      else if (atyp === 0x03) {
        if (pending.length < 5) return;
        replyLen = 5 + pending[4] + 2;
      }
      if (pending.length < replyLen) return;
      done(true);
    }
  });

  socket.write(Buffer.from([0x05, 0x01, 0x00]));
}
