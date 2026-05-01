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
  perColo: 3,
  reputationFile: './proxy-reputation.json',
  requireProxyRoutes: true,
});

const res = await pool.fetch('https://api.example.com/data');
console.log(res.status, res.body, res.route, res.worker, res.colo);
pool.destroy();
```

## API

- **`createPool(opts)`** — Create a route pool (SNI / proxy crawl / auto-refresh)
- **`pool.fetch(url, opts?)`** — Proxied request with round-robin + retry; `opts.route` pins a route
- **`pool.status()`** — Route status overview
- **`crawlProxies(opts)`** — Crawl and validate SOCKS5 proxies locally
- **`parseProxy(url)`** — Parse a proxy URL into protocol, host, port, and `/16` subnet
- **`scoreProxyCandidate(meta, opts?)`** — Score proxy candidates by port, subnet, source count, and reputation
- **`createProxyReputationStore(opts?)`** — Create an in-memory reputation store with optional `filePath` persistence
- **`validateCloudflareTrace(proxy, opts?)`** — Request Cloudflare trace through a proxy and return colo
- **`deployCfWorkers(config)`** — Deploy Workers via API

Subpath imports: `nesting-proxy/auth`, `nesting-proxy/validation`, `nesting-proxy/deploy`, `nesting-proxy/worker`

### `createPool` health selection options

Since 0.2.2, proxy routes run Cloudflare trace before Worker `/health`, reducing Worker requests spent on invalid proxies. The default refresh interval is 15 minutes. If a refresh fails, or all new proxy routes are unhealthy, the pool keeps the existing healthy proxy routes.

Common options:

- `refreshInterval` — Proxy refresh interval, default `15 * 60 * 1000`; pass `0` to disable auto-refresh
- `perColo` — Healthy proxy routes to keep per CF colo, default `3`; pass `0` to disable colo limiting
- `candidateLimit` — Maximum proxy candidates sent to Worker health checks, default `Math.max(maxProxyRoutes * 10, 300)`
- `reputationFile` — Optional JSON file for persisted proxy success/failure reputation
- `reputationStore` — Custom reputation store for application-managed persistence
- `preferredPatterns` — Custom preference rules; defaults favor stable pool traits such as `:4145`, `156.244:20002`, `192.111/192.252`, and `68.71/142.54`

### Multi-Worker distribution

Since 0.3.0, `createPool()` can use multiple Workers. The existing `worker: string` API remains compatible; new deployments can pass `workers` so Worker becomes the first routing dimension, then direct / SNI / SOCKS5 proxy are layered underneath it.

```javascript
const pool = await createPool({
  workers: [
    { name: 'jp', url: 'https://jp.example.workers.dev', weight: 2 },
    { name: 'us', url: 'https://us.example.workers.dev' },
  ],
  direct: true,
  sni: ['203.0.113.10', '203.0.113.11'],
  crawl: true,
  proxyWorkerMode: 'assign',
  sniWorkerMode: 'cross-product',
  crawlViaWorker: true,
  crawlWorkerStrategy: 'round-robin',
});
```

Multi-Worker options:

- `workers` — `string[]` or `{ name?, url, weight? }[]`; do not pass it together with `worker`
- `direct` — Default `false`; set `true` to create one direct route per Worker
- `proxyWorkerMode` — Default `'assign'`; proxy routes are assigned by round-robin/weight and do not multiply by Worker count. Use `'cross-product'` for `workers x proxies`
- `sniWorkerMode` — Default `'cross-product'`; SNI lists are usually small, so this gives cheap Worker/colo diversity
- `workerStrategy` — Worker assignment strategy for route generation: `'round-robin'` or `'weighted'`
- `crawlWorkerStrategy` — With `crawlViaWorker`, use `'primary'` or `'round-robin'` when fetching proxy sources

`pool.status().routes[]` includes `worker`, `workerUrl`, `workerHost`, and `type`. `pool.fetch()` responses include `route`, `worker`, and `workerUrl`.

## License

MIT
