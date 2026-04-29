// nesting-proxy worker v1.0
// 浏览器指纹随机化 + JSON 信封代理协议

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Max-Age': '86400',
};
const J_CORS = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' };
const TIMEOUT = 25000;

// ── 指纹池 ──

const UAS = [
  // Chrome
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4_1) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  // Firefox
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:126.0) Gecko/20100101 Firefox/126.0',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:125.0) Gecko/20100101 Firefox/125.0',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:124.0) Gecko/20100101 Firefox/124.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:126.0) Gecko/20100101 Firefox/126.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:125.0) Gecko/20100101 Firefox/125.0',
  'Mozilla/5.0 (X11; Linux x86_64; rv:126.0) Gecko/20100101 Firefox/126.0',
  'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:125.0) Gecko/20100101 Firefox/125.0',
  // Safari
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.3.1 Safari/605.1.15',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4_1) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
  // Edge / Opera / Brave / Vivaldi
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36 Edg/125.0.0.0',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 Edg/124.0.0.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36 Edg/125.0.0.0',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36 OPR/111.0.0.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36 OPR/111.0.0.0',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36 Brave/125',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36 Vivaldi/6.7.3329.41',
  // Mobile
  'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (iPad; CPU OS 17_4_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
];

const LANGS = [
  'en-US,en;q=0.9',
  'en-GB,en;q=0.9,en-US;q=0.8',
  'en-CA,en;q=0.9,en-US;q=0.8',
  'en-AU,en;q=0.9,en-US;q=0.8',
  'zh-CN,zh;q=0.9,en;q=0.8,en-US;q=0.7',
  'zh-TW,zh;q=0.9,en;q=0.8',
  'zh-HK,zh;q=0.9,en;q=0.8',
  'ja-JP,ja;q=0.9,en;q=0.8,en-US;q=0.7',
  'ko-KR,ko;q=0.9,en;q=0.8,en-US;q=0.7',
  'de-DE,de;q=0.9,en;q=0.8,en-US;q=0.7',
  'fr-FR,fr;q=0.9,en;q=0.8,en-US;q=0.7',
  'es-ES,es;q=0.9,en;q=0.8,en-US;q=0.7',
  'pt-BR,pt;q=0.9,en;q=0.8,en-US;q=0.7',
  'it-IT,it;q=0.9,en;q=0.8,en-US;q=0.7',
  'ru-RU,ru;q=0.9,en;q=0.8,en-US;q=0.7',
  'nl-NL,nl;q=0.9,en;q=0.8',
  'pl-PL,pl;q=0.9,en;q=0.8',
  'tr-TR,tr;q=0.9,en;q=0.8',
  'th-TH,th;q=0.9,en;q=0.8',
  'vi-VN,vi;q=0.9,en;q=0.8',
  'id-ID,id;q=0.9,en;q=0.8',
  'ar-SA,ar;q=0.9,en;q=0.8',
  'hi-IN,hi;q=0.9,en;q=0.8',
];

const REFS = [
  'https://www.google.com/',
  'https://www.google.com/search?q=',
  'https://www.bing.com/',
  'https://www.bing.com/search?q=',
  'https://duckduckgo.com/',
  'https://www.baidu.com/',
  'https://search.yahoo.com/',
  'https://www.facebook.com/',
  'https://twitter.com/',
  'https://www.linkedin.com/',
  'https://www.reddit.com/',
  'https://news.ycombinator.com/',
  '',
];

function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

function fingerprint(targetUrl) {
  const ua = pick(UAS);
  const isChromium = ua.includes('Chrome') || ua.includes('Edg') || ua.includes('OPR') || ua.includes('Brave') || ua.includes('Vivaldi');
  const isFirefox = ua.includes('Firefox');
  const isMobile = ua.includes('Mobile') || ua.includes('Android') || ua.includes('iPhone') || ua.includes('iPad');

  const h = {
    'User-Agent': ua,
    'Accept': isMobile
      ? 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8'
      : 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
    'Accept-Language': pick(LANGS),
    'Connection': 'keep-alive',
    'Upgrade-Insecure-Requests': '1',
  };

  if (isChromium) {
    const ver = ua.match(/Chrome\/(\d+)/)?.[1] || '125';
    const plat = ua.includes('Windows') ? 'Windows' : ua.includes('Mac') ? 'macOS' : ua.includes('Android') ? 'Android' : 'Linux';
    const brand = ua.includes('Edg') ? 'Microsoft Edge'
      : ua.includes('OPR') ? 'Opera'
        : ua.includes('Brave') ? 'Brave'
          : ua.includes('Vivaldi') ? 'Vivaldi'
            : 'Google Chrome';
    h['Sec-CH-UA'] = `"Chromium";v="${ver}", "Not(A:Brand";v="24", "${brand}";v="${ver}"`;
    h['Sec-CH-UA-Mobile'] = isMobile ? '?1' : '?0';
    h['Sec-CH-UA-Platform'] = `"${plat}"`;
  }

  if (isFirefox ? Math.random() > 0.5 : Math.random() > 0.7) h['DNT'] = '1';

  let hasReferer = false;
  if (Math.random() > 0.5) {
    const ref = pick(REFS);
    if (ref) {
      try {
        h['Referer'] = ref.includes('?q=') ? ref + encodeURIComponent(new URL(targetUrl).hostname) : ref;
      } catch { h['Referer'] = ref; }
      hasReferer = true;
    }
  }

  if (isChromium || isFirefox) {
    h['Sec-Fetch-Dest'] = 'document';
    h['Sec-Fetch-Mode'] = 'navigate';
    h['Sec-Fetch-Site'] = hasReferer ? 'cross-site' : 'none';
    h['Sec-Fetch-User'] = '?1';
  }

  if (Math.random() > 0.5) {
    h['Cache-Control'] = pick(['no-cache', 'max-age=0']);
    if (h['Cache-Control'] === 'no-cache') h['Pragma'] = 'no-cache';
  }

  return h;
}

// ── 入口 ──

export default {
  async fetch(request, env = {}) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    if (!authorized(request, env)) return Response.json({ error: 'Unauthorized' }, { status: 401, headers: J_CORS });
    if (url.pathname === '/health') return Response.json({ status: 'ok', version: 'nesting-proxy-2.0', time: new Date().toISOString() }, { headers: J_CORS });
    if (url.pathname === '/ip') return handleIP(request);
    if (url.pathname === '/proxy') return handleProxy(request, url);
    return Response.json({ name: 'Nesting Proxy', endpoints: ['/health', '/ip', '/proxy'] }, { headers: J_CORS });
  },
};

function authorized(request, env) {
  if (!env?.PROXY_TOKEN) return true;
  const auth = request.headers.get('Authorization') || '';
  return auth === `Bearer ${env.PROXY_TOKEN}`;
}

// ── /ip ──

async function handleIP(request) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 10000);
    const res = await fetch('https://httpbin.org/ip', {
      headers: fingerprint('https://httpbin.org/ip'),
      signal: ctrl.signal,
      cf: { cacheTtl: 0, cacheEverything: false },
    });
    clearTimeout(t);
    const data = await res.json();
    return Response.json({
      origin: data.origin || 'unknown',
      cf_colo: request.cf?.colo || 'unknown',
      cf_ray: request.headers.get('cf-ray') || 'unknown',
      cf_country: request.cf?.country || 'unknown',
    }, { headers: J_CORS });
  } catch (e) {
    return Response.json({
      origin: 'error',
      error: e.message,
      cf_colo: request.cf?.colo || 'unknown',
      cf_ray: request.headers.get('cf-ray') || 'unknown',
      cf_country: request.cf?.country || 'unknown',
    }, { headers: J_CORS });
  }
}

// ── /proxy ──

function timedFetch(url, init) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT);
  return fetch(url, { ...init, signal: ctrl.signal, cf: { cacheTtl: 0, cacheEverything: false } }).finally(() => clearTimeout(t));
}

async function handleProxy(request, reqUrl) {
  if (request.method === 'GET') {
    const target = reqUrl.searchParams.get('url');
    if (!target) return Response.json({ error: 'Missing url parameter' }, { status: 400, headers: J_CORS });
    try {
      const h = new Headers(fingerprint(target));
      for (const k of ['accept', 'accept-language', 'user-agent', 'referer']) {
        const v = request.headers.get(k);
        if (v) h.set(k, v);
      }
      return envelope(await timedFetch(target, { method: 'GET', headers: h, redirect: 'follow' }), request);
    } catch (e) {
      return Response.json({ error: e.message, target_url: target }, { status: 502, headers: J_CORS });
    }
  }

  if (request.method === 'POST') {
    let p;
    try { p = await request.json(); } catch { return Response.json({ error: 'Invalid JSON' }, { status: 400, headers: J_CORS }); }
    if (!p.target_url) return Response.json({ error: 'Missing target_url' }, { status: 400, headers: J_CORS });

    const method = (p.method || 'POST').toUpperCase();
    const h = new Headers(fingerprint(p.target_url));
    if (p.headers) for (const [k, v] of Object.entries(p.headers)) h.set(k, v);
    if (p.cookies) h.set('Cookie', p.cookies);

    let body = null;
    if (method !== 'GET' && method !== 'HEAD') {
      if (p.json_body !== undefined) {
        body = JSON.stringify(p.json_body);
        if (!h.has('Content-Type')) h.set('Content-Type', 'application/json');
      } else if (p.body !== undefined) {
        body = typeof p.body === 'string' ? p.body : JSON.stringify(p.body);
      }
    }

    const redir = (p.redirect || 'follow') === 'manual' ? 'manual' : 'follow';
    try {
      return envelope(await timedFetch(p.target_url, { method, headers: h, body, redirect: redir }), request, redir);
    } catch (e) {
      return Response.json({ error: e.message, target_url: p.target_url }, { status: 502, headers: J_CORS });
    }
  }

  return Response.json({ error: `Method ${request.method} not supported` }, { status: 405, headers: J_CORS });
}

async function envelope(resp, request, redir = 'follow') {
  const body = (redir === 'manual' && resp.status >= 300 && resp.status < 400) ? '' : await resp.text();
  const headers = {};
  resp.headers.forEach((v, k) => { if (k !== 'set-cookie') headers[k] = v; });
  const sc = resp.headers.getAll ? resp.headers.getAll('set-cookie') : [];
  if (sc.length) headers['set-cookie'] = sc;
  return Response.json({ status: resp.status, headers, body, cf_colo: request.cf?.colo || 'unknown' }, { headers: J_CORS });
}
