// src/proxy-agent.mjs
// 代理隧道传输：通过 HTTP CONNECT 或 SOCKS5 代理建立隧道，再 TLS 升级后发送 HTTP 请求
import net from 'node:net';
import tls from 'node:tls';

/**
 * 通过代理隧道向 CF Worker 发送请求，返回解析后的 JSON
 * @param {string} proxyUrl  - 代理地址，如 http://1.2.3.4:8080 或 socks5://5.6.7.8:1080
 * @param {string} workerHost - Worker 域名，如 np-proxy.xxx.workers.dev
 * @param {string} path       - 请求路径，如 /health, /proxy
 * @param {object} options    - { method?, body?, headers?, timeout?, parseJson? }
 */
export function proxyRequest(proxyUrl, workerHost, path, options = {}) {
  return new Promise((resolve, reject) => {
    const proxy = parseProxyUrl(proxyUrl);
    const timeout = options.timeout || 25000;

    const hasBody = options.body != null;
    const bodyStr = hasBody
      ? (typeof options.body === 'string' ? options.body : JSON.stringify(options.body))
      : null;

    // 防止多次 resolve/reject（socket error + tunnel callback 可能同时触发）
    let settled = false;
    const safeResolve = (v) => { if (!settled) { settled = true; resolve(v); } };
    const safeReject = (e) => { if (!settled) { settled = true; reject(e); } };

    // 第一步：TCP 连接到代理
    const socket = net.connect(proxy.port, proxy.host);
    socket.setTimeout(timeout);

    socket.on('error', (e) => safeReject(new Error(`Proxy connect failed: ${proxyUrl} — ${e.message}`)));
    socket.on('timeout', () => { destroyAll(socket); safeReject(new Error(`Proxy request timeout: ${proxyUrl} → ${workerHost}${path}`)); });

    // 第二步：建立隧道（CONNECT 或 SOCKS5）
    if (proxy.protocol === 'http') {
      httpConnect(socket, workerHost, (err) => {
        if (err) return safeReject(err);
        tlsAndRequest(socket, workerHost, path, bodyStr, hasBody, options, timeout, safeResolve, safeReject);
      });
    } else if (proxy.protocol === 'socks5') {
      socks5Connect(socket, workerHost, (err) => {
        if (err) return safeReject(err);
        tlsAndRequest(socket, workerHost, path, bodyStr, hasBody, options, timeout, safeResolve, safeReject);
      });
    }
  });
}

// ── URL 解析 ────────────────────────────────────────────────────

function parseProxyUrl(url) {
  const m = url.match(/^(https?|socks5):\/\/([^/:]+):(\d+)/);
  if (!m) throw new Error(`Unsupported proxy URL: ${url}`);
  return {
    protocol: m[1] === 'https' ? 'http' : m[1], // https 代理同样走 CONNECT
    host: m[2],
    port: Number(m[3]),
  };
}

// ── HTTP CONNECT 隧道 ──────────────────────────────────────────

function httpConnect(socket, workerHost, cb) {
  const connectReq = `CONNECT ${workerHost}:443 HTTP/1.1\r\nHost: ${workerHost}:443\r\n\r\n`;
  let buf = '';
  let done = false;

  const finish = (err) => {
    if (done) return;
    done = true;
    socket.removeListener('data', onData);
    socket.removeListener('close', onClose);
    cb(err);
  };

  const onData = (chunk) => {
    buf += chunk.toString();
    const idx = buf.indexOf('\r\n\r\n');
    if (idx === -1) return; // 等待完整响应头

    const statusLine = buf.slice(0, buf.indexOf('\r\n'));
    const code = parseInt(statusLine.split(' ')[1], 10);
    if (code === 200) return finish(null);
    finish(new Error(`Proxy CONNECT failed: ${statusLine}`));
  };

  const onClose = () => finish(new Error(`Proxy closed during CONNECT: ${workerHost}`));

  socket.on('data', onData);
  socket.on('close', onClose);
  socket.write(connectReq);
}

// ── SOCKS5 隧道 ────────────────────────────────────────────────

function socks5Connect(socket, workerHost, cb) {
  let step = 0; // 0=等待握手响应, 1=等待连接响应
  let done = false;
  let pending = Buffer.alloc(0);

  const finish = (err) => {
    if (done) return;
    done = true;
    socket.removeListener('data', onData);
    socket.removeListener('close', onClose);
    cb(err);
  };

  const onData = (chunk) => {
    pending = Buffer.concat([pending, chunk]);

    if (step === 0) {
      if (pending.length < 2) return;
      if (pending[0] !== 0x05 || pending[1] !== 0x00) {
        return finish(new Error('SOCKS5 handshake failed: unexpected greeting response'));
      }
      pending = pending.slice(2);
      step = 1;

      const hostBuf = Buffer.from(workerHost, 'ascii');
      const req = Buffer.alloc(7 + hostBuf.length);
      req[0] = 0x05; // VER
      req[1] = 0x01; // CMD: connect
      req[2] = 0x00; // RSV
      req[3] = 0x03; // ATYP: domain
      req[4] = hostBuf.length;
      hostBuf.copy(req, 5);
      req.writeUInt16BE(443, 5 + hostBuf.length); // DSTPORT
      socket.write(req);
    }

    if (step === 1) {
      // SOCKS5 connect reply: VER(1) REP(1) RSV(1) ATYP(1) + BND.ADDR + BND.PORT(2)
      if (pending.length < 4) return;
      if (pending[0] !== 0x05 || pending[1] !== 0x00) {
        return finish(new Error(`SOCKS5 connect failed: status 0x${pending[1]?.toString(16) ?? '??'}`));
      }
      const atyp = pending[3];
      let replyLen;
      if (atyp === 0x01) replyLen = 10;       // IPv4: 4+4+2
      else if (atyp === 0x04) replyLen = 22;   // IPv6: 4+16+2
      else if (atyp === 0x03) {                 // Domain: 4+1+domainLen+2
        if (pending.length < 5) return;
        replyLen = 5 + pending[4] + 2;
      } else {
        replyLen = 10; // 保守回退
      }
      if (pending.length < replyLen) return;
      finish(null);
    }
  };

  const onClose = () => finish(new Error(`Proxy closed during SOCKS5 handshake: ${workerHost}`));

  socket.on('data', onData);
  socket.on('close', onClose);
  // 握手：版本 05，1 种方法，00=无认证
  socket.write(Buffer.from([0x05, 0x01, 0x00]));
}

// ── TLS 升级 + HTTP 请求 ───────────────────────────────────────

function tlsAndRequest(socket, workerHost, path, bodyStr, hasBody, options, timeout, resolve, reject) {
  const tlsSocket = tls.connect({
    socket,
    servername: workerHost,
    // 允许测试时跳过证书验证（生产环境连 CF Workers 用合法证书，默认 true）
    rejectUnauthorized: options.rejectUnauthorized !== false,
  });
  tlsSocket.setTimeout(timeout);

  tlsSocket.on('error', (e) => reject(new Error(`TLS error: ${workerHost} — ${e.message}`)));
  tlsSocket.on('timeout', () => { destroyAll(socket, tlsSocket); reject(new Error(`Proxy request timeout: TLS phase → ${workerHost}${path}`)); });

  tlsSocket.on('secureConnect', () => {
    // 构造 HTTP/1.1 请求
    const method = options.method || (hasBody ? 'POST' : 'GET');
    const hdrs = {
      Host: workerHost,
      Connection: 'close',
      ...(hasBody ? {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(bodyStr)),
      } : {}),
      ...options.headers,
    };

    let raw = `${method} ${path} HTTP/1.1\r\n`;
    for (const [k, v] of Object.entries(hdrs)) raw += `${k}: ${v}\r\n`;
    raw += '\r\n';
    if (bodyStr) raw += bodyStr;

    tlsSocket.write(raw);

    // 读取响应
    readHttpResponse(tlsSocket, (err, body) => {
      destroyAll(socket, tlsSocket);
      if (err) return reject(err);
      if (options.parseJson === false) return resolve(body);
      try { resolve(JSON.parse(body)); }
      catch { reject(new Error(`Invalid JSON from ${workerHost}${path}: ${body.slice(0, 200)}`)); }
    });
  });
}

// ── HTTP 响应读取器（支持 Content-Length 和 chunked） ───────────

function readHttpResponse(socket, cb) {
  let raw = Buffer.alloc(0);
  let headersParsed = false;
  let isChunked = false;
  let contentLength = -1;
  let bodyStart = 0;
  let done = false;

  const finish = (err, body) => {
    if (done) return;
    done = true;
    socket.removeListener('data', onData);
    socket.removeListener('end', onEnd);
    socket.removeListener('error', onError);
    cb(err, body);
  };

  const onData = (chunk) => {
    raw = Buffer.concat([raw, chunk]);

    if (!headersParsed) {
      const sep = raw.indexOf('\r\n\r\n');
      if (sep === -1) return;
      headersParsed = true;
      bodyStart = sep + 4;

      const headStr = raw.slice(0, sep).toString();
      if (/transfer-encoding:\s*chunked/i.test(headStr)) {
        isChunked = true;
      } else {
        const m = headStr.match(/content-length:\s*(\d+)/i);
        contentLength = m ? Number(m[1]) : -1;
      }
    }

    if (isChunked) {
      const decoded = tryDecodeChunked(raw.slice(bodyStart));
      if (decoded !== null) finish(null, decoded);
      return;
    }

    if (contentLength >= 0) {
      const bodyBuf = raw.slice(bodyStart);
      if (bodyBuf.length >= contentLength) {
        finish(null, bodyBuf.slice(0, contentLength).toString());
      }
    }
  };

  const onEnd = () => {
    if (!headersParsed) return finish(new Error('Connection closed before headers'));
    const bodyBuf = raw.slice(bodyStart);
    if (isChunked) {
      const decoded = tryDecodeChunked(bodyBuf);
      finish(null, decoded ?? bodyBuf.toString());
    } else {
      finish(null, bodyBuf.toString());
    }
  };

  const onError = (e) => finish(e);

  socket.on('data', onData);
  socket.on('end', onEnd);
  socket.on('error', onError);
}

/**
 * 尝试解码 chunked body，全部 chunk 解完返回字符串，未完成返回 null
 */
function tryDecodeChunked(buf) {
  const parts = [];
  let pos = 0;

  while (pos < buf.length) {
    const lineEnd = buf.indexOf('\r\n', pos);
    if (lineEnd === -1) return null; // 还没收到完整的 size 行
    const size = parseInt(buf.slice(pos, lineEnd).toString(), 16);
    if (isNaN(size)) return null;
    if (size === 0) return parts.join(''); // 终止 chunk

    const dataStart = lineEnd + 2;
    const dataEnd = dataStart + size;
    if (dataEnd + 2 > buf.length) return null; // 数据不完整
    parts.push(buf.slice(dataStart, dataEnd).toString());
    pos = dataEnd + 2; // 跳过 \r\n
  }

  return null; // 未到终止 chunk
}

// ── 工具函数 ────────────────────────────────────────────────────

function destroyAll(...sockets) {
  for (const s of sockets) {
    if (s && !s.destroyed) s.destroy();
  }
}
