// src/deploy.mjs
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CF_API = 'https://api.cloudflare.com/client/v4';

function readWorkerScript(customPath) {
  const p = customPath || resolve(__dirname, 'worker.js');
  return readFileSync(p, 'utf8');
}

async function cfApi(path, account, options = {}) {
  const res = await fetch(`${CF_API}${path}`, {
    method: options.method || 'GET',
    headers: {
      Authorization: `Bearer ${account.apiToken}`,
      ...options.headers,
    },
    body: options.body,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`CF API ${res.status}: ${text.slice(0, 300)}`);
  }
  return res.json();
}

async function getSubdomain(account) {
  if (account.subdomain) return account.subdomain;
  const data = await cfApi(`/accounts/${account.accountId}/workers/subdomain`, account);
  return data.result?.subdomain || '';
}

async function deployOne(name, script, account) {
  const form = new FormData();
  form.append('metadata', JSON.stringify({
    main_module: 'worker.js',
    compatibility_date: '2024-01-01',
  }));
  form.append('worker.js', new Blob([script], { type: 'application/javascript+module' }), 'worker.js');

  await cfApi(
    `/accounts/${account.accountId}/workers/scripts/${name}`,
    account,
    { method: 'PUT', body: form },
  );
}

async function putSecret(name, secretName, secretText, account) {
  await cfApi(
    `/accounts/${account.accountId}/workers/scripts/${name}/secrets`,
    account,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: secretName, text: secretText, type: 'secret_text' }),
    },
  );
}

async function enableSubdomain(name, account) {
  await cfApi(
    `/accounts/${account.accountId}/workers/scripts/${name}/subdomain`,
    account,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    },
  );
}

async function deleteWorker(name, account) {
  await cfApi(
    `/accounts/${account.accountId}/workers/scripts/${name}`,
    account,
    { method: 'DELETE' },
  );
}

/**
 * 部署 Worker 到 CF 账号。
 *
 * @param {Object} config
 * @param {Array<{accountId, apiToken, subdomain?}>} config.accounts — CF 账号列表
 * @param {string[]} config.names — Worker 名称列表（如 ['np-direct', 'np-west', 'np-east']）
 * @param {string} [config.scriptPath] — 自定义 worker.js 路径
 * @param {string} [config.token] — 可选 PROXY_TOKEN secret
 * @param {Function} [config.onProgress] — (index, name, url) => void
 * @returns {Array<{name, url, accountIdx}>}
 */
export async function deployCfWorkers(config) {
  const script = readWorkerScript(config.scriptPath);
  const results = [];

  for (let i = 0; i < config.names.length; i++) {
    const name = config.names[i];
    const acctIdx = i % config.accounts.length;
    const account = config.accounts[acctIdx];

    const subdomain = await getSubdomain(account);
    await deployOne(name, script, account);
    if (config.token) await putSecret(name, 'PROXY_TOKEN', config.token, account);
    await enableSubdomain(name, account);

    const url = `https://${name}.${subdomain}.workers.dev`;
    results.push({ name, url, accountIdx: acctIdx });
    if (config.onProgress) config.onProgress(i, name, url);
  }

  return results;
}

/**
 * 删除已部署的 Workers。
 */
export async function deleteCfWorkers(names, accounts) {
  for (let i = 0; i < names.length; i++) {
    const account = accounts[i % accounts.length];
    await deleteWorker(names[i], account).catch(() => {});
  }
}
