// Client tipis untuk MasTumbas Seller API v1 (https://mastumbas.id/api/seller-api/v1).
// Autentikasi memakai Authorization: Bearer <MASTUMBAS_API_KEY> (Cloudflare Workers compatible).
import { env } from 'cloudflare:workers';
import { timingEqual } from './convert-crypto.js';

const DEFAULT_BASE_URL = 'https://mastumbas.id/api/seller-api/v1';
const DEFAULT_TIMEOUT_MS = 8000;
const WEBHOOK_TOLERANCE_SEC = 300;
const enc = new TextEncoder();

export function mtApiKey() {
  return String(env?.MASTUMBAS_API_KEY || '').trim();
}

export function isMtConfigured() {
  return mtApiKey().length > 0;
}

export function mtBaseUrl() {
  const raw = String(env?.MASTUMBAS_API_BASE || DEFAULT_BASE_URL).trim();
  return raw.replace(/\/+$/, '');
}

export function mtWebhookSecret() {
  return String(env?.MASTUMBAS_WEBHOOK_SECRET || '').trim();
}

export function extractPreviewSuffix4(preview) {
  const s = String(preview || '').trim();
  if (!s) return '';
  const m = s.match(/([^•*·…\s]{4})$/);
  return m ? m[1] : '';
}

export function keySuffix4(rawKey) {
  const s = String(rawKey || '').trim();
  return s.length >= 4 ? s.slice(-4) : '';
}

export async function mtFetch(path, { method = 'GET', query = null, body = undefined, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const apiKey = mtApiKey();
  if (!apiKey) {
    return { ok: false, status: 0, data: null, error: { code: 'unconfigured', message: 'MASTUMBAS_API_KEY belum diisi.' } };
  }

  let url = mtBaseUrl() + (path.startsWith('/') ? path : '/' + path);
  if (query && typeof query === 'object') {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') sp.set(k, String(v));
    }
    const qs = sp.toString();
    if (qs) url += (url.includes('?') ? '&' : '?') + qs;
  }

  const headers = {
    Authorization: `Bearer ${apiKey}`,
    Accept: 'application/json',
    'User-Agent': 'router-thhj-seller-sync/1.0',
  };
  const init = {
    method,
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  try {
    const res = await fetch(url, init);
    const mode = res.headers.get('X-MasTumbas-Mode') || null;
    const retryAfterRaw = res.headers.get('Retry-After');
    const retryAfter = retryAfterRaw != null ? Number(retryAfterRaw) : null;

    if (res.status === 204) {
      return { ok: true, status: 204, data: null, error: null, retryAfter, mode };
    }

    const text = await res.text();
    let parsed = null;
    if (text) {
      try { parsed = JSON.parse(text); } catch { parsed = null; }
    }

    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        data: parsed,
        error: (parsed && parsed.error) || { code: `http_${res.status}`, message: text.slice(0, 200) || `HTTP ${res.status}` },
        retryAfter: Number.isFinite(retryAfter) ? retryAfter : null,
        mode,
      };
    }

    return { ok: true, status: res.status, data: parsed, error: null, retryAfter: null, mode };
  } catch (e) {
    const msg = e && e.name === 'TimeoutError' ? 'timeout' : String((e && e.message) || e);
    return { ok: false, status: 0, data: null, error: { code: 'network_error', message: msg }, retryAfter: null, mode: null };
  }
}

export const mtGetMe = () => mtFetch('/me');

export const mtGetProducts = ({ limit = 50, offset = 0 } = {}) =>
  mtFetch('/products', { query: { limit, offset } });

export const mtGetProductDetail = (mtProductId) =>
  mtFetch(`/products/${encodeURIComponent(mtProductId)}`);

export const mtGetStock = (mtProductId, { limit = 500 } = {}) =>
  mtFetch(`/products/${encodeURIComponent(mtProductId)}/stock`, { query: { limit } });

export const mtAddStock = (mtProductId, { credentials, label = 'api', variantId = null } = {}) => {
  const payload = { credentials, label };
  if (variantId) payload.variantId = variantId;
  return mtFetch(`/products/${encodeURIComponent(mtProductId)}/stock`, {
    method: 'POST',
    body: payload,
    timeoutMs: 12000,
  });
};

export const mtDeleteStockSingle = (mtProductId, stockId) =>
  mtFetch(`/products/${encodeURIComponent(mtProductId)}/stock/${encodeURIComponent(stockId)}`, {
    method: 'DELETE',
  });

export const mtDeleteStockBatch = (mtProductId, ids) =>
  mtFetch(`/products/${encodeURIComponent(mtProductId)}/stock/delete`, {
    method: 'POST',
    body: { ids },
    timeoutMs: 12000,
  });

export const mtGetSales = ({ limit = 100, offset = 0, from = null, to = null, product = null } = {}) =>
  mtFetch('/sales', { query: { limit, offset, from, to, product } });

export const mtGetOrders = ({ status = null, limit = 50, offset = 0 } = {}) =>
  mtFetch('/orders', { query: { status, limit, offset } });

// Verifikasi X-MasTumbas-Signature: t=<unix>,v1=<hex> (HMAC-SHA256 atas "<t>.<rawBody>", toleransi 5 menit).
export async function verifyMastumbasSignature(sigHeader, rawBody, secret, nowSec = Math.floor(Date.now() / 1000)) {
  const sec = String(secret || '').trim();
  if (!sec) return { ok: false, reason: 'secret_missing' };
  const raw = String(sigHeader || '').trim();
  if (!raw) return { ok: false, reason: 'signature_missing' };

  let tStr = '';
  let v1 = '';
  for (const part of raw.split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === 't') tStr = v;
    else if (k === 'v1') v1 = v.toLowerCase();
  }

  if (!/^\d+$/.test(tStr) || !/^[a-f0-9]{64}$/.test(v1)) {
    return { ok: false, reason: 'signature_format' };
  }

  const ts = Number(tStr);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) >= WEBHOOK_TOLERANCE_SEC) {
    return { ok: false, reason: 'timestamp_expired' };
  }

  const key = await crypto.subtle.importKey('raw', enc.encode(sec), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(`${tStr}.${rawBody}`));
  const bytes = new Uint8Array(sigBuf);
  let mac = '';
  for (let i = 0; i < bytes.length; i += 1) mac += bytes[i].toString(16).padStart(2, '0');

  if (!timingEqual(mac, v1)) return { ok: false, reason: 'signature_mismatch' };
  return { ok: true, timestamp: ts };
}
