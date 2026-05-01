// test/proxy-reputation.test.mjs
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  createProxyReputationStore,
  featureKeysForProxy,
  parseProxy,
  scoreProxyCandidate,
} from '../src/proxy-reputation.mjs';

describe('proxy reputation', () => {
  it('parses proxy urls and feature keys', () => {
    assert.deepStrictEqual(parseProxy('1.2.3.4:4145'), {
      protocol: 'socks5',
      host: '1.2.3.4',
      port: 4145,
      subnet16: '1.2',
      url: 'socks5://1.2.3.4:4145',
    });

    assert.deepStrictEqual(featureKeysForProxy('socks5://1.2.3.4:4145', 'lax'), [
      'proxy:socks5://1.2.3.4:4145',
      'port:4145',
      'subnet16:1.2',
      'subnet16:1.2|port:4145',
      'colo:LAX',
    ]);
  });

  it('scores preferred ports and subnets above generic proxies', () => {
    const preferred = scoreProxyCandidate({ url: 'socks5://192.111.1.2:4145', sources: ['a', 'b'] });
    const generic = scoreProxyCandidate({ url: 'socks5://8.8.8.8:1080', sources: ['a', 'b', 'c', 'd'] });

    assert.ok(preferred.qualityScore > generic.qualityScore);
    assert.ok(preferred.qualityReason.includes('port:4145'));
    assert.equal(preferred.sourceCount, 2);
  });

  it('downgrades repeatedly failing proxies and persists file state', () => {
    const dir = mkdtempSync(join(tmpdir(), 'np-rep-'));
    const filePath = join(dir, 'proxy-reputation.json');
    try {
      const store = createProxyReputationStore({ filePath });
      store.reportFailure('socks5://1.2.3.4:1080', { reason: 'timeout' });
      store.reportFailure('socks5://1.2.3.4:1080', { reason: 'timeout' });

      const score = scoreProxyCandidate({
        url: 'socks5://1.2.3.4:1080',
      }, { reputationStore: store });
      assert.ok(score.downgraded);
      assert.ok(score.reputationScore < -100);

      const raw = JSON.parse(readFileSync(filePath, 'utf8'));
      assert.ok(raw.records['proxy:socks5://1.2.3.4:1080']);

      const loaded = createProxyReputationStore({ filePath });
      assert.ok(loaded.score('socks5://1.2.3.4:1080').downgraded);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
