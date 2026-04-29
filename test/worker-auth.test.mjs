import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';

describe('worker auth', () => {
  it('allows requests when PROXY_TOKEN is not configured', async () => {
    const res = await worker.fetch(new Request('https://w.workers.dev/health'), {});
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.status, 'ok');
  });

  it('rejects missing or wrong token when PROXY_TOKEN is configured', async () => {
    const missing = await worker.fetch(new Request('https://w.workers.dev/health'), { PROXY_TOKEN: 'secret' });
    assert.equal(missing.status, 401);
    assert.deepStrictEqual(await missing.json(), { error: 'Unauthorized' });

    const wrong = await worker.fetch(new Request('https://w.workers.dev/proxy?url=https://target.test'), { PROXY_TOKEN: 'secret' });
    assert.equal(wrong.status, 401);
    assert.deepStrictEqual(await wrong.json(), { error: 'Unauthorized' });
  });

  it('allows correct bearer token', async () => {
    const req = new Request('https://w.workers.dev/health', {
      headers: { Authorization: 'Bearer secret' },
    });
    const res = await worker.fetch(req, { PROXY_TOKEN: 'secret' });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.status, 'ok');
  });
});
