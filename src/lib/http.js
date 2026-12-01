// Helper HTTP kecil untuk handler Worker (standar Web: Request / Response).
import { env } from 'cloudflare:workers';

export function send(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
      ...headers,
    },
  });
}

const enc = new TextEncoder();

export async function readJson(request, maxBytes = 4096) {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  let raw = '';
  try { raw = await request.text(); } catch { return null; }
  if (enc.encode(raw).byteLength > maxBytes) return null;
  try { return JSON.parse(raw || '{}'); } catch { return null; }
}

export const clientIp = (request) =>
  String(
    request.headers.get('cf-connecting-ip') ||
    request.headers.get('x-real-ip') ||
    request.headers.get('x-forwarded-for') ||
    '?'
  ).split(',')[0].trim();

// Tolak POST lintas-origin dan request browser tanpa Origin/Referer (lapisan tambahan di atas SameSite=Strict).
export function sameOrigin(request, { allowEmpty = false } = {}) {
  const sfs = String(request.headers.get('sec-fetch-site') || '').toLowerCase();
  if (sfs && sfs !== 'same-origin' && sfs !== 'none') return false;
  const allowDevLocal = String(env?.ALLOW_LOCAL_DEV_ORIGIN || '') === '1';
  const isLocalHttp = (u) => u.protocol === 'http:' && /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(u.host);
  const reqUrl = new URL(request.url);
  const o = request.headers.get('origin');
  if (o) {
    try {
      const u = new URL(o);
      if (allowDevLocal && isLocalHttp(u)) return true;
      if (u.host !== reqUrl.host) return false;
      return u.protocol === 'https:' || /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(u.host);
    } catch { return false; }
  }
  const ref = request.headers.get('referer');
  if (ref) {
    try {
      const u = new URL(ref);
      if (allowDevLocal && isLocalHttp(u)) return true;
      if (u.host !== reqUrl.host) return false;
      return u.protocol === 'https:' || /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(u.host);
    } catch { return false; }
  }
  return allowEmpty;
}

// Rate limit in-memory per isolate (best effort). Return 0 = lolos, selain itu detik tunggu.
const hits = new Map();
export function limit(name, ip, max, windowMs = 60000, now = Date.now()) {
  const k = name + ':' + ip;
  let h = hits.get(k);
  if (!h || h.reset <= now) {
    h = { n: 0, reset: now + windowMs }; hits.set(k, h);
    if (hits.size > 5000) for (const [kk, v] of hits) if (v.reset <= now) hits.delete(kk);
  }
  return ++h.n <= max ? 0 : Math.ceil((h.reset - now) / 1000);
}
