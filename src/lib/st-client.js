// Client ke Worker st-gateway (st.gsoto.my.id, akun Cloudflare lain).
// Setiap panggilan ditandatangani HMAC-SHA256 dengan ST_SHARED_SECRET (nilai sama di kedua Worker).
// Canonical string: `${ts}\nPOST\n${path}\n${sha256hex(body)}`  (lihat README stgsoto).
import { env } from 'cloudflare:workers';

const enc = new TextEncoder();
const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
const sha256Hex = async (s) => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
async function hmacHex(secret, msg) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(msg)));
}

// -> { status, json, ok, data, reason }. status 0 = tidak terhubung / belum dikonfigurasi (json null).
export async function stCall(path, payload) {
  const base = String(env.ST_BASE_URL || '').trim().replace(/\/+$/, '');
  const secret = env.ST_SHARED_SECRET;
  if (!/^https?:\/\//i.test(base) || !secret || String(secret).length < 32) {
    console.error('st: ST_BASE_URL / ST_SHARED_SECRET belum diisi dengan benar');
    return { status: 0, json: null, ok: false, data: null, reason: 'misconfigured' };
  }
  const body = JSON.stringify(payload);
  const ts = Math.floor(Date.now() / 1000);
  const sig = await hmacHex(secret, `${ts}\nPOST\n${path}\n${await sha256Hex(body)}`);
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), +env.ST_TIMEOUT_MS || 8000);
  try {
    const r = await globalThis.fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-ST-Timestamp': String(ts), 'X-ST-Signature': sig },
      body,
      signal: c.signal,
    });
    let json = null;
    try { json = await r.json(); } catch {}
    return {
      status: r.status,
      json,
      ok: r.ok,
      data: json,
      reason: (json && json.reason) || (r.ok ? '' : 'http_' + r.status),
    };
  } catch (e) {
    console.error('st: gagal menghubungi st-gateway', e && e.name); // jangan log body (ada kupon/key)
    return { status: 0, json: null, ok: false, data: null, reason: 'unreachable' };
  } finally {
    clearTimeout(t);
  }
}
