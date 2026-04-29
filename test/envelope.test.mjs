// test/envelope.test.mjs
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildRequest, parseResponse } from '../src/envelope.mjs';

describe('buildRequest', () => {
  it('builds GET with defaults', () => {
    const req = buildRequest('https://api.example.com/data');
    assert.deepStrictEqual(req, {
      target_url: 'https://api.example.com/data',
      method: 'GET',
      redirect: 'follow',
    });
  });

  it('builds POST with JSON body', () => {
    const req = buildRequest('https://api.example.com/data', {
      method: 'POST',
      body: { key: 'value' },
      headers: { 'Authorization': 'Bearer xxx' },
    });
    assert.equal(req.target_url, 'https://api.example.com/data');
    assert.equal(req.method, 'POST');
    assert.deepStrictEqual(req.json_body, { key: 'value' });
    assert.equal(req.headers.Authorization, 'Bearer xxx');
    assert.equal(req.body, undefined);
  });

  it('builds POST with string body', () => {
    const req = buildRequest('https://x.com', { method: 'POST', body: 'raw-string' });
    assert.equal(req.body, 'raw-string');
    assert.equal(req.json_body, undefined);
  });

  it('forwards cookies', () => {
    const req = buildRequest('https://x.com', { cookies: 'sid=abc; token=xyz' });
    assert.equal(req.cookies, 'sid=abc; token=xyz');
  });

  it('supports manual redirect', () => {
    const req = buildRequest('https://x.com', { redirect: 'manual' });
    assert.equal(req.redirect, 'manual');
  });

  it('ignores body for GET', () => {
    const req = buildRequest('https://x.com', { method: 'GET', body: { nope: true } });
    assert.equal(req.json_body, undefined);
    assert.equal(req.body, undefined);
  });
});

describe('parseResponse', () => {
  it('parses success response', () => {
    const res = parseResponse({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: '{"ok":true}',
      cf_colo: 'NRT',
    });
    assert.equal(res.status, 200);
    assert.equal(res.ok, true);
    assert.equal(res.body, '{"ok":true}');
    assert.equal(res.colo, 'NRT');
  });

  it('parses error response', () => {
    const res = parseResponse({ status: 429, headers: {}, body: 'rate limited', cf_colo: 'LAX' });
    assert.equal(res.ok, false);
    assert.equal(res.status, 429);
  });

  it('extracts set-cookie array', () => {
    const res = parseResponse({
      status: 200,
      headers: { 'set-cookie': ['a=1', 'b=2'], 'content-type': 'text/html' },
      body: '',
      cf_colo: 'IAD',
    });
    assert.deepStrictEqual(res.setCookies, ['a=1', 'b=2']);
  });

  it('handles missing fields gracefully', () => {
    const res = parseResponse({ status: 204 });
    assert.equal(res.ok, true);
    assert.equal(res.body, '');
    assert.equal(res.colo, 'unknown');
    assert.deepStrictEqual(res.setCookies, []);
  });
});
