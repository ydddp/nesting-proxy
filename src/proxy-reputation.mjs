// src/proxy-reputation.mjs
// Lightweight proxy quality scoring and optional reputation persistence.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const PROXY_TTL_MS = 2 * 60 * 60 * 1000;
const FEATURE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const FEATURE_DOWNGRADE_MS = 24 * 60 * 60 * 1000;
const PROXY_FAILURE_THRESHOLD = 2;
const FEATURE_MIN_SAMPLES = 5;
const FEATURE_FAILURE_RATE = 0.6;

const DEFAULT_PATTERNS = [
  { subnet16: '156.244', port: 20002, score: 90, label: '156.244:20002' },
  { port: 4145, score: 70, label: 'port:4145' },
  { subnet16: '192.111', score: 65, label: 'subnet16:192.111' },
  { subnet16: '192.252', score: 65, label: 'subnet16:192.252' },
  { subnet16: '68.71', score: 55, label: 'subnet16:68.71' },
  { subnet16: '142.54', score: 55, label: 'subnet16:142.54' },
  { subnet16: '107.152', score: 55, label: 'subnet16:107.152' },
  { subnet16: '206.220', score: 55, label: 'subnet16:206.220' },
  { subnet16: '199.102', score: 55, label: 'subnet16:199.102' },
  { subnet16: '162.253', score: 55, label: 'subnet16:162.253' },
  { subnet16: '184.170', score: 55, label: 'subnet16:184.170' },
  { subnet16: '198.8', score: 55, label: 'subnet16:198.8' },
];

export function parseProxy(proxy) {
  const input = String(proxy || '').trim().toLowerCase();
  const m = input.match(/^(?:(https?|socks5):\/\/)?([^:/]+):(\d{1,5})$/);
  if (!m) return null;
  const port = Number(m[3]);
  if (!port || port > 65535) return null;
  const protocol = m[1] || 'socks5';
  const parts = m[2].split('.');
  const subnet16 = parts.length === 4 ? `${parts[0]}.${parts[1]}` : '';
  return {
    protocol,
    host: m[2],
    port,
    subnet16,
    url: `${protocol}://${m[2]}:${port}`,
  };
}

export function featureKeysForProxy(proxy, colo = null) {
  const info = parseProxy(proxy);
  if (!info) return [];
  const keys = [
    `proxy:${info.url}`,
    `port:${info.port}`,
  ];
  if (info.subnet16) {
    keys.push(`subnet16:${info.subnet16}`);
    keys.push(`subnet16:${info.subnet16}|port:${info.port}`);
  }
  if (colo) keys.push(`colo:${String(colo).toUpperCase()}`);
  return keys;
}

export function createProxyReputationStore({ filePath, data } = {}) {
  let state = normalizeData(data || readStoreFile(filePath));

  function save() {
    if (!filePath) return;
    writeFileSync(filePath, `${JSON.stringify(state, null, 2)}\n`);
  }

  function recordFor(key) {
    const rec = state.records[key] || {
      successes: 0,
      failures: 0,
      consecutiveFailures: 0,
      lastEventAt: 0,
      downgradedUntil: 0,
      lastReason: '',
    };
    state.records[key] = rec;
    return rec;
  }

  function prune(now = Date.now()) {
    let changed = false;
    for (const [key, rec] of Object.entries(state.records)) {
      const last = Number(rec?.lastEventAt || 0);
      const ttl = key.startsWith('proxy:') ? PROXY_TTL_MS : FEATURE_TTL_MS;
      const downgradedUntil = Number(rec?.downgradedUntil || 0);
      if (last && now - last > ttl && (!downgradedUntil || downgradedUntil < now)) {
        delete state.records[key];
        changed = true;
      }
    }
    if (changed) save();
  }

  function report(proxy, ok, { colo = null, reason = ok ? 'success' : 'failure' } = {}) {
    prune();
    const now = Date.now();
    for (const key of featureKeysForProxy(proxy, colo)) {
      const rec = recordFor(key);
      rec.lastEventAt = now;
      rec.lastReason = reason || rec.lastReason || '';
      if (ok) {
        rec.successes = Number(rec.successes || 0) + 1;
        rec.consecutiveFailures = 0;
        if (Number(rec.downgradedUntil || 0) < now) rec.downgradedUntil = 0;
      } else {
        rec.failures = Number(rec.failures || 0) + 1;
        rec.consecutiveFailures = Number(rec.consecutiveFailures || 0) + 1;
        const samples = Number(rec.successes || 0) + Number(rec.failures || 0);
        if (key.startsWith('proxy:') && rec.consecutiveFailures >= PROXY_FAILURE_THRESHOLD) {
          rec.downgradedUntil = now + PROXY_TTL_MS;
        } else if (!key.startsWith('proxy:') && samples >= FEATURE_MIN_SAMPLES) {
          const rate = Number(rec.failures || 0) / samples;
          if (rate >= FEATURE_FAILURE_RATE) rec.downgradedUntil = now + FEATURE_DOWNGRADE_MS;
        }
      }
    }
    save();
  }

  function score(proxy, colo = null) {
    prune();
    const now = Date.now();
    let value = 0;
    let downgraded = false;
    const reasons = [];
    for (const key of featureKeysForProxy(proxy, colo)) {
      const rec = state.records[key];
      if (!rec) continue;
      const until = Number(rec.downgradedUntil || 0);
      if (until > now) {
        value += key.startsWith('proxy:') ? -250 : -80;
        downgraded = true;
        reasons.push(`${key} downgraded`);
        continue;
      }
      const successes = Number(rec.successes || 0);
      const failures = Number(rec.failures || 0);
      if (successes || failures) {
        value += Math.max(-60, Math.min(40, successes * 2 - failures * 8));
      }
    }
    return { score: value, downgraded, reasons };
  }

  function status(limit = 20) {
    prune();
    const now = Date.now();
    const records = Object.entries(state.records).map(([key, rec]) => ({
      key,
      successes: Number(rec.successes || 0),
      failures: Number(rec.failures || 0),
      consecutiveFailures: Number(rec.consecutiveFailures || 0),
      downgraded: Number(rec.downgradedUntil || 0) > now,
      downgradedUntil: Number(rec.downgradedUntil || 0) > now ? new Date(rec.downgradedUntil).toISOString() : null,
      lastReason: rec.lastReason || '',
    }));
    records.sort((a, b) => Number(b.downgraded) - Number(a.downgraded) || b.failures - a.failures || a.key.localeCompare(b.key));
    return {
      total: records.length,
      downgraded: records.filter(r => r.downgraded).length,
      records: records.slice(0, limit),
    };
  }

  return {
    reportSuccess(proxy, opts) { report(proxy, true, opts); },
    reportFailure(proxy, opts) { report(proxy, false, opts); },
    score,
    status,
    data() { return state; },
    reset(nextData = null) {
      state = normalizeData(nextData);
      save();
    },
  };
}

export function scoreProxyCandidate(meta, {
  reputationStore = null,
  preferredPatterns = DEFAULT_PATTERNS,
} = {}) {
  const url = typeof meta === 'string' ? meta : meta?.url;
  const parsed = parseProxy(url);
  const sourceCount = Array.isArray(meta?.sources) ? meta.sources.length : Number(meta?.sourceCount || 0);
  const reasons = [];
  let patternScore = 0;

  for (const pattern of preferredPatterns || []) {
    if (!matchesPattern(parsed, pattern)) continue;
    patternScore += Number(pattern.score ?? defaultPatternScore(pattern));
    reasons.push(pattern.label || patternLabel(pattern));
  }

  const rep = reputationStore?.score
    ? reputationStore.score(url, meta?.colo || null)
    : { score: 0, downgraded: false, reasons: [] };
  const sourceScore = Math.min(12, sourceCount * 2);
  const qualityScore = patternScore + sourceScore + rep.score;

  return {
    ...(typeof meta === 'string' ? { url } : meta),
    url,
    sourceCount,
    reputationScore: rep.score,
    qualityScore,
    qualityReason: [...reasons, ...(rep.reasons || [])].join(', '),
    downgraded: !!rep.downgraded,
    preferred: patternScore > 0 && !rep.downgraded,
  };
}

function matchesPattern(parsed, pattern) {
  if (!parsed || !pattern) return false;
  if (pattern.protocol && pattern.protocol !== parsed.protocol) return false;
  if (pattern.host && pattern.host !== parsed.host) return false;
  if (pattern.port && Number(pattern.port) !== parsed.port) return false;
  if (pattern.subnet16 && pattern.subnet16 !== parsed.subnet16) return false;
  return true;
}

function defaultPatternScore(pattern) {
  if (pattern.subnet16 === '156.244' && Number(pattern.port) === 20002) return 90;
  if (Number(pattern.port) === 4145) return 70;
  if (['192.111', '192.252'].includes(pattern.subnet16)) return 65;
  if (pattern.subnet16) return 55;
  return 0;
}

function patternLabel(pattern) {
  if (pattern.subnet16 && pattern.port) return `${pattern.subnet16}:${pattern.port}`;
  if (pattern.subnet16) return `subnet16:${pattern.subnet16}`;
  if (pattern.port) return `port:${pattern.port}`;
  return 'preferred';
}

function readStoreFile(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function normalizeData(data) {
  const state = data && typeof data === 'object' && !Array.isArray(data)
    ? data
    : { records: {} };
  if (!state.records || typeof state.records !== 'object' || Array.isArray(state.records)) {
    state.records = {};
  }
  return state;
}
