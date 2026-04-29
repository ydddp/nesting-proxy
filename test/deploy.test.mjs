import { describe, it, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { deployCfWorkers } from '../src/deploy.mjs';

afterEach(() => mock.restoreAll());

describe('deployCfWorkers', () => {
  it('sets PROXY_TOKEN secret when token is provided', async () => {
    const calls = [];
    mock.method(globalThis, 'fetch', async (url, init = {}) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith('/workers/subdomain')) {
        return Response.json({ result: { subdomain: 'acct' } });
      }
      return Response.json({ result: {} });
    });

    const result = await deployCfWorkers({
      accounts: [{ accountId: 'acc1', apiToken: 'cf-token' }],
      names: ['np-proxy'],
      token: 'secret',
    });

    assert.deepStrictEqual(result, [{ name: 'np-proxy', url: 'https://np-proxy.acct.workers.dev', accountIdx: 0 }]);
    const secretCall = calls.find(c => c.url.endsWith('/workers/scripts/np-proxy/secrets'));
    assert.ok(secretCall, 'expected secret API call');
    assert.equal(secretCall.init.method, 'PUT');
    assert.equal(secretCall.init.headers.Authorization, 'Bearer cf-token');
    assert.equal(secretCall.init.headers['Content-Type'], 'application/json');
    assert.deepStrictEqual(JSON.parse(secretCall.init.body), {
      name: 'PROXY_TOKEN',
      text: 'secret',
      type: 'secret_text',
    });
  });
});
