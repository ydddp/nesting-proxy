import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  authHeaders,
  mergeHeaders,
  parseProxy,
  parseTraceColo,
  scoreProxyCandidate,
  createProxyReputationStore,
  validateCloudflareTrace,
  validateProxy,
} from '../src/index.mjs';
import { authHeaders as authHeadersFromSubpath } from 'nesting-proxy/auth';
import { validateProxy as validateProxyFromSubpath } from 'nesting-proxy/validation';

describe('public exports', () => {
  it('exports auth and validation helpers from the main entry', () => {
    assert.equal(typeof authHeaders, 'function');
    assert.equal(typeof mergeHeaders, 'function');
    assert.equal(typeof validateProxy, 'function');
    assert.equal(typeof validateCloudflareTrace, 'function');
    assert.equal(typeof parseTraceColo, 'function');
    assert.equal(typeof parseProxy, 'function');
    assert.equal(typeof scoreProxyCandidate, 'function');
    assert.equal(typeof createProxyReputationStore, 'function');
  });

  it('supports stable auth and validation subpath exports', () => {
    assert.equal(authHeadersFromSubpath, authHeaders);
    assert.equal(validateProxyFromSubpath, validateProxy);
  });
});
