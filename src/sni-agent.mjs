// src/sni-agent.mjs
import https from 'node:https';

export function sniRequest(sniProxyIp, workerHost, path, options = {}) {
  return new Promise((resolve, reject) => {
    const hasBody = options.body != null;
    const bodyStr = hasBody
      ? (typeof options.body === 'string' ? options.body : JSON.stringify(options.body))
      : null;

    const req = https.request({
      hostname: sniProxyIp,
      port: 443,
      path,
      method: options.method || (hasBody ? 'POST' : 'GET'),
      headers: {
        Host: workerHost,
        ...(hasBody ? {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(bodyStr),
        } : {}),
        ...options.headers,
      },
      servername: workerHost,
      timeout: options.timeout || 25000,
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch { reject(new Error(`Invalid JSON from ${workerHost}${path}: ${data.slice(0, 200)}`)); }
      });
    });

    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error(`SNI request timeout: ${sniProxyIp} → ${workerHost}${path}`)); });

    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}
