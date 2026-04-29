# nesting-proxy

[English](./README.en.md) | 中文

通过 SNI 中继 / SOCKS5 代理将请求路由到不同 CF 机房，获取互不重叠的出口 IP 池。零依赖，Node.js 18+。

```
直连            → Colo A → IP 池 A
经 SOCKS5 代理  → Colo B → IP 池 B
经 SNI 中继     → Colo C → IP 池 C
```

## 安装

```bash
npm install nesting-proxy
```

## 使用

```javascript
import { createPool } from 'nesting-proxy';

const pool = await createPool({
  worker: 'https://your-worker.workers.dev',
  token: process.env.PROXY_TOKEN,
  sni: ['203.0.113.10'],
  crawl: true,
});

const res = await pool.fetch('https://api.example.com/data');
console.log(res.status, res.body, res.route, res.colo);
pool.destroy();
```

## API

- **`createPool(opts)`** — 一行创建路线池（SNI / 代理爬取 / 自动刷新）
- **`pool.fetch(url, opts?)`** — 代理请求，自动轮询 + 重试
- **`pool.status()`** — 路线状态概览
- **`deployCfWorkers(config)`** — 通过 API 部署 Worker

子路径导入：`nesting-proxy/auth`、`nesting-proxy/validation`、`nesting-proxy/deploy`、`nesting-proxy/worker`

## License

MIT
