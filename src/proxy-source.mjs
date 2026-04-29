// src/proxy-source.mjs
// 代理列表源管理器：从数组/文件加载代理，TCP 连通验证，生成 RoutePool 路由配置
import { readFile } from 'node:fs/promises';
import { withConcurrency, shuffle } from './utils.mjs';
import { validateProxy } from './proxy-validation.mjs';
import { workerBaseUrl } from './worker-url.mjs';

const SUPPORTED_PROTOCOLS = ['http:', 'https:', 'socks5:'];
const VALIDATE_CONCURRENCY = 20;
const VALIDATE_TIMEOUT = 5000;

export class ProxySource {
  /**
   * @param {Object} opts
   * @param {string[]} [opts.proxies] - 代理 URL 数组
   * @param {string} [opts.filePath] - 代理列表文件路径（每行一个）
   * @param {string} opts.workerUrl - CF Worker URL
   * @param {number} [opts.maxRoutes=20] - 最大路由数
   * @param {number} [opts.refreshMs=300000] - 刷新间隔（毫秒）
   * @param {string} [opts.token] - Worker 鉴权 token
   * @param {'tcp'|'connect'|'health'} [opts.validation='connect'] - 代理验证模式
   */
  constructor({ proxies, filePath, workerUrl, maxRoutes, refreshMs, token, validation } = {}) {
    if (!proxies && !filePath) throw new Error('需要提供 proxies 或 filePath');
    if (!workerUrl) throw new Error('需要提供 workerUrl');

    this._proxies = proxies || null;
    this._filePath = filePath || null;
    this._workerUrl = workerBaseUrl(workerUrl);
    this._workerHost = new URL(this._workerUrl).hostname;
    this._maxRoutes = maxRoutes || 20;
    this._refreshMs = refreshMs || 300000;
    this._token = token || null;
    this._validation = validation || 'connect';
    this._refreshTimer = null;
  }

  /**
   * 完整流程：加载 → 验证 → 生成路由
   */
  async init() {
    const raw = await this.load();
    const valid = await this.validate(raw);
    return this.toRoutes(valid);
  }

  /**
   * 从数组或文件加载代理列表
   * @returns {{ protocol: string, host: string, port: number, url: string }[]}
   */
  async load() {
    let lines;
    if (this._proxies) {
      lines = this._proxies;
    } else {
      const content = await readFile(this._filePath, 'utf8');
      lines = content.split(/\r?\n/);
    }

    const seen = new Set();
    const result = [];

    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;

      // 只接受已知协议
      if (!line.startsWith('http://') && !line.startsWith('https://') && !line.startsWith('socks5://')) continue;

      let parsed;
      try {
        parsed = new URL(line);
      } catch {
        continue; // URL 解析失败跳过
      }

      if (!SUPPORTED_PROTOCOLS.includes(parsed.protocol)) continue;

      const host = parsed.hostname;
      const defaultPort = parsed.protocol === 'socks5:' ? 1080 : parsed.protocol === 'https:' ? 443 : 80;
      const port = parseInt(parsed.port, 10) || defaultPort;
      const key = `${parsed.protocol}//${host}:${port}`;

      if (seen.has(key)) continue;
      seen.add(key);

      result.push({
        protocol: parsed.protocol.replace(':', ''),
        host,
        port,
        url: line,
      });
    }

    return result;
  }

  /**
   * TCP 连通验证，并发 20，超时 5s
   * @param {{ host: string, port: number }[]} list
   * @returns {Promise<Object[]>} 可达的代理子集
   */
  async validate(list) {
    return withConcurrency(list, VALIDATE_CONCURRENCY, async (proxy) => {
      const ok = await validateProxy(proxy, {
        workerHost: this._workerHost,
        validation: this._validation,
        timeout: VALIDATE_TIMEOUT,
        token: this._token,
      });
      return ok ? proxy : null;
    });
  }

  /**
   * 生成 RoutePool 路由配置
   * @param {Object[]} validProxies - 验证通过的代理
   * @returns {{ name: string, worker: string, proxy: string, volatile: true }[]}
   */
  toRoutes(validProxies) {
    let list = [...validProxies];
    if (list.length > this._maxRoutes) {
      shuffle(list);
      list = list.slice(0, this._maxRoutes);
    }
    return list.map(p => ({
      name: `proxy-${p.host}-${p.port}`,
      worker: this._workerUrl,
      proxy: p.url,
      volatile: true,
    }));
  }

  /**
   * 定期刷新：重新读取文件 → 验证 → 回调新路由
   * 主要用于 filePath 模式（外部爬虫持续更新文件）
   * @param {Function} onRefresh - 回调函数，参数为新路由数组
   */
  startRefresh(onRefresh) {
    this.stopRefresh();
    this._refreshTimer = setInterval(async () => {
      try {
        const routes = await this.init();
        onRefresh(routes);
      } catch {
        // 刷新失败静默忽略，下次再试
      }
    }, this._refreshMs);
  }

  /**
   * 停止定期刷新
   */
  stopRefresh() {
    if (this._refreshTimer) {
      clearInterval(this._refreshTimer);
      this._refreshTimer = null;
    }
  }
}
