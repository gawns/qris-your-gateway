// Enkripsi stok key (AES-256-GCM, Web Crypto) dan helper hash/acak untuk checkout.
// Kunci diturunkan dari STOCK_SECRET (opsional); kalau tidak ada, dari SESSION_SECRET dengan label terpisah.
import { env } from 'cloudflare:workers';

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64u(buf) {
  let s = '';
  const u = new Uint8Array(buf);
  for (let i = 0; i < u.length; i += 1) s += String.fromCharCode(u[i]);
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

const keyCache = new Map();
async function aesKeyFor(secret) {
  const s = String(secret || '');
  if (s.length < 32) throw new Error('STOCK_SECRET / SESSION_SECRET minimal 32 karakter');
  if (keyCache.has(s)) return keyCache.get(s);
  const base = await crypto.subtle.importKey('raw', enc.encode(s), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const raw = await crypto.subtle.sign('HMAC', base, enc.encode('shop-stock-v1'));
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
  if (keyCache.size > 8) keyCache.clear();
  keyCache.set(s, key);
  return key;
}
async function aesKey() {
  return aesKeyFor(env.STOCK_SECRET || env.SESSION_SECRET || '');
}

export async function encryptStock(plain) {
  const key = await aesKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(plain));
  return 'v1.' + b64u(iv) + '.' + b64u(ct);
}

export async function decryptStock(token) {
  const [v, iv, ct] = String(token).split('.');
  if (v !== 'v1' || !iv || !ct) throw new Error('format stok tidak dikenal');
  const ivBytes = unb64u(iv);
  const ctBytes = unb64u(ct);
  const primary = String(env.STOCK_SECRET || '');
  const secondary = String(env.SESSION_SECRET || '');
  const secrets = [];
  if (primary.length >= 32) secrets.push(primary);
  if (secondary.length >= 32 && secondary !== primary) secrets.push(secondary);
  if (!secrets.length) throw new Error('STOCK_SECRET / SESSION_SECRET minimal 32 karakter');
  let lastErr;
  for (const s of secrets) {
    try {
      const key = await aesKeyFor(s);
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ivBytes }, key, ctBytes);
      return dec.decode(plain);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('gagal dekripsi stok');
}

export async function sha256Hex(text) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text)));
  let s = '';
  for (let i = 0; i < h.length; i += 1) s += h[i].toString(16).padStart(2, '0');
  return s;
}

export function randomHex(bytes = 16) {
  const u = crypto.getRandomValues(new Uint8Array(bytes));
  let s = '';
  for (let i = 0; i < u.length; i += 1) s += u[i].toString(16).padStart(2, '0');
  return s;
}

// Token order 128-bit untuk browser pembeli (22 karakter base64url).
export function randomToken() {
  return b64u(crypto.getRandomValues(new Uint8Array(16)));
}
