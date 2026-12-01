// Sesi stateless: API key dienkripsi AES-256-GCM di dalam cookie httpOnly. Tidak ada database.
// Memakai Web Crypto (bawaan Workers). Format token sama dengan versi Vercel (iv.tag.ciphertext,
// base64url), jadi kalau SESSION_SECRET sama, sesi login lama tetap valid.
import { env } from 'cloudflare:workers';

export const COOKIE = 'rt_session';
export const MAX_AGE = 60 * 60 * 24 * 7;

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64u(buf) {
  let s = '';
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64u(str) {
  let s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

let cachedKey = null;
let cachedFor = null;
async function getKey() {
  const s = env.SESSION_SECRET;
  if (!s || s.length < 32) throw new Error('SESSION_SECRET minimal 32 karakter');
  if (cachedKey && cachedFor === s) return cachedKey;
  const hash = await crypto.subtle.digest('SHA-256', enc.encode(s));
  cachedKey = await crypto.subtle.importKey('raw', hash, 'AES-GCM', false, ['encrypt', 'decrypt']);
  cachedFor = s;
  return cachedKey;
}

export async function seal(payload, purpose = '') {
  const key = await getKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = purpose ? { ...payload, typ: purpose } : payload;
  const alg = purpose
    ? { name: 'AES-GCM', iv, additionalData: enc.encode(purpose) }
    : { name: 'AES-GCM', iv };
  const out = new Uint8Array(await crypto.subtle.encrypt(alg, key, enc.encode(JSON.stringify(data))));
  const ct = out.slice(0, out.length - 16);
  const tag = out.slice(out.length - 16);
  return [iv, tag, ct].map(b64u).join('.');
}

export async function unseal(token, expectedPurpose = '') {
  try {
    const [iv, tag, ct] = String(token).split('.').map(unb64u);
    if (!iv || !tag || !ct || iv.length !== 12 || tag.length !== 16) return null;
    const key = await getKey();
    const joined = new Uint8Array(ct.length + tag.length);
    joined.set(ct);
    joined.set(tag, ct.length);
    const alg = expectedPurpose
      ? { name: 'AES-GCM', iv, additionalData: enc.encode(expectedPurpose) }
      : { name: 'AES-GCM', iv };
    const plain = await crypto.subtle.decrypt(alg, key, joined);
    const p = JSON.parse(dec.decode(plain));
    if (expectedPurpose && p.typ !== expectedPurpose) return null;
    return p.exp > Date.now() / 1000 ? p : null;
  } catch { return null; }
}

export function maskKey(k) {
  const p = (String(k).match(/^[A-Za-z]{1,8}-/) || [String(k).slice(0, 2)])[0];
  return k.length <= 8 ? '••••' : p + '…' + k.slice(-4);
}

export function cookie(request, value, maxAge) {
  const local = /^(localhost|127\.0\.0\.1)/.test(new URL(request.url).host);
  return `${COOKIE}=${value}; Path=/api/account; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${local ? '' : '; Secure'}`;
}

export function readCookie(request) {
  const m = String(request.headers.get('cookie') || '').match(new RegExp('(?:^|;\\s*)' + COOKIE + '=([^;]+)'));
  return m ? m[1] : null;
}
