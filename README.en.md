# nesting-proxy

English | [中文](./README.md)

Worker-first IP diversity route pool. Crawl SOCKS5 sources locally, optionally use SNI relays, and route requests through CF Workers for non-overlapping exit IP pools. Zero dependencies, Node.js 18+.

```
Direct          -> Colo A -> IP pool A
Via SOCKS5      -> Colo B -> IP pool B
Via SNI relay   -> Colo C -> IP pool C
```

## Install

```bash
npm install nesting-proxy
```

## Usage

```javascript
import { createPool } from 'nesting-proxy';

const pool = await createPool({
  worker: 'https://your-worker.workers.dev',
  token: process.env.PROXY_TOKEN,
  sni: ['203.0.113.10'],
  crawl: true,
  prefilter: 'cloudflare-trace',
  requireProxyRoutes: true,
});

const res = await pool.fetch('https://api.example.com/data');
console.log(res.status, res.body, res.route, res.colo);
pool.destroy();
```

## API

- **`createPool(opts)`** — Create a route pool (SNI / proxy crawl / auto-refresh)
- **`pool.fetch(url, opts?)`** — Proxied request with round-robin + retry; `opts.route` pins a route
- **`pool.status()`** — Route status overview
- **`crawlProxies(opts)`** — Crawl and validate SOCKS5 proxies locally
- **`validateCloudflareTrace(proxy, opts?)`** — Request Cloudflare trace through a proxy and return colo
- **`deployCfWorkers(config)`** — Deploy Workers via API

Subpath imports: `nesting-proxy/auth`, `nesting-proxy/validation`, `nesting-proxy/deploy`, `nesting-proxy/worker`

## License

MIT
