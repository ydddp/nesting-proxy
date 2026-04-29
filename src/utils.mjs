// src/utils.mjs
// 共享工具：并发限制执行器 + TCP 连通测试
import { connect } from 'node:net';

/**
 * 并发限制执行器
 * @param {any[]} items - 待处理列表
 * @param {number} limit - 最大并发数
 * @param {Function} fn - 处理函数，返回结果或 null（过滤掉）
 */
export async function withConcurrency(items, limit, fn) {
  let i = 0;
  const results = [];
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      results[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return results.filter(Boolean);
}

/**
 * TCP 连通测试，超时返回 false
 */
/**
 * Fisher-Yates 洗牌（原地修改）
 */
export function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * TCP 连通测试，超时返回 false
 */
export function tcpProbe(host, port, timeout) {
  return new Promise(resolve => {
    const sock = connect({ host, port, timeout }, () => {
      sock.destroy();
      resolve(true);
    });
    sock.on('error', () => resolve(false));
    sock.on('timeout', () => { sock.destroy(); resolve(false); });
  });
}
