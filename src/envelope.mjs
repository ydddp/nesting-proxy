// src/envelope.mjs
// Pure functions: serialize client fetch options → worker JSON protocol,
// deserialize worker response → normalized object.

/**
 * Serialize fetch-like options into the CF Worker JSON envelope protocol.
 * @param {string} targetUrl  — the URL the worker should fetch
 * @param {object} [init]     — fetch-like options (method, headers, body, cookies, redirect)
 * @returns {object} JSON-serializable request envelope
 */
export function buildRequest(targetUrl, init = {}) {
  const method = (init.method || 'GET').toUpperCase();
  const req = {
    target_url: targetUrl,
    method,
    redirect: init.redirect || 'follow',
  };

  if (init.headers) {
    req.headers = init.headers instanceof Headers
      ? Object.fromEntries(init.headers.entries())
      : { ...init.headers };
  }

  if (init.cookies) req.cookies = init.cookies;

  if (method !== 'GET' && method !== 'HEAD' && init.body != null) {
    if (typeof init.body === 'object') {
      req.json_body = init.body;
    } else {
      req.body = init.body;
    }
  }

  return req;
}

/**
 * Deserialize the CF Worker JSON response envelope into a normalized object.
 * @param {object} json — raw JSON from the worker
 * @returns {object} normalized response with { status, ok, headers, body, colo, setCookies }
 */
export function parseResponse(json) {
  const headers = json.headers || {};
  const sc = headers['set-cookie'];
  return {
    status: json.status,
    ok: json.status >= 200 && json.status < 300,
    headers,
    body: json.body || '',
    colo: json.cf_colo || 'unknown',
    setCookies: Array.isArray(sc) ? sc : [],
  };
}
