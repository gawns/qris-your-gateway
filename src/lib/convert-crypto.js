// Crypto helpers for Convert Key system.
// All ops use Web Crypto (Workers built-in); no external deps.
import { env } from 'cloudflare:workers';

const enc = new TextEncoder();

// ── Encoding helpers ────────────────────────────────────────────────────────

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
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function sha256Hex(value) {
  const buf = await crypto.subtle.digest('SHA-256', enc.encode(String(value)));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function timingEqual(a, b) {
  const x = enc.encode(String(a));
  const y = enc.encode(String(b));
  const len = Math.max(x.length, y.length);
  let diff = x.length ^ y.length;
  for (let i = 0; i < len; i += 1) {
    diff |= (x[i] || 0) ^ (y[i] || 0);
  }
  return diff === 0;
}

// ── PBKDF2 password hashing ─────────────────────────────────────────────────

export async function hashPassword(password, salt) {
  const keyMaterial = await crypto.subtle.importKey(
    'raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: enc.encode(salt), iterations: 100000, hash: 'SHA-256' },
    keyMaterial, 256
  );
  return b64u(bits);
}

export function randomSalt() {
  return b64u(crypto.getRandomValues(new Uint8Array(16)));
}

// ── AES-GCM upstream key encryption ────────────────────────────────────────
// Secret: UPSTREAM_KEY_SECRET (32+ chars) in Worker secrets.

let _encKey = null;
let _encFor = null;
async function getEncKey() {
  const s = env.UPSTREAM_KEY_SECRET;
  if (!s || s.length < 32) throw new Error('UPSTREAM_KEY_SECRET minimal 32 karakter');
  if (_encKey && _encFor === s) return _encKey;
  const hash = await crypto.subtle.digest('SHA-256', enc.encode(s));
  _encKey = await crypto.subtle.importKey('raw', hash, 'AES-GCM', false, ['encrypt', 'decrypt']);
  _encFor = s;
  return _encKey;
}

export async function encryptKey(plaintext) {
  const key = await getEncKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const out = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(plaintext))
  );
  const ct = out.slice(0, out.length - 16);
  const tag = out.slice(out.length - 16);
  return [iv, tag, ct].map(b64u).join('.');
}

export async function decryptKey(token) {
  const [iv, tag, ct] = String(token).split('.').map(unb64u);
  if (!iv || !tag || !ct) throw new Error('invalid token');
  const key = await getEncKey();
  const joined = new Uint8Array(ct.length + tag.length);
  joined.set(ct);
  joined.set(tag, ct.length);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, joined);
  return new TextDecoder().decode(plain);
}

// ── sk-thj- key generation ──────────────────────────────────────────────────

export function generateConvertKey() {
  // sk-thj-<32 bytes base64url> = 44 chars payload
  return 'sk-thj-' + b64u(crypto.getRandomValues(new Uint8Array(32)));
}

export function randomId() {
  return b64u(crypto.getRandomValues(new Uint8Array(16)));
}

// ── Provider detection ──────────────────────────────────────────────────────

export function detectProvider(key) {
  if (/^sk-ant-/.test(key)) return 'anthropic';
  if (/^sk-/.test(key)) return 'openai';
  return null;
}

// ── Upstream base URL per provider ──────────────────────────────────────────

export function providerBase(provider) {
  if (provider === 'anthropic') return 'https://api.anthropic.com';
  if (provider === 'openai') return 'https://api.openai.com';
  return null;
}

const PROBE_TIMEOUT = 6000;
export async function probeUpstream(rawKey, provider) {
  const gw = String(env.CONVERT_UPSTREAM_BASE || '').trim().replace(/\/+$/, '').replace(/\/v1$/i, '');
  const base = gw || providerBase(provider);
  if (!base) return 'invalid';
  const anthropic = provider === 'anthropic' && !gw;
  const headers = { Authorization: 'Bearer ' + rawKey };
  if (anthropic) { headers['x-api-key'] = rawKey; headers['anthropic-version'] = '2023-06-01'; }
  try {
    const r = await fetch(base + '/v1/models', { headers, signal: AbortSignal.timeout(PROBE_TIMEOUT) });
    if (r.body) r.body.cancel().catch(() => {});
    if (r.ok || r.status === 429) return 'ok';
    if (r.status === 402) return 'empty';
    if (r.status === 401 || r.status === 403 || r.status === 404) return 'invalid';
    return 'error';
  } catch {
    return 'error';
  }
}

// ── Mask key for logs/notifications ─────────────────────────────────────────

export function maskKey(key) {
  const k = String(key);
  if (k.length <= 8) return '••••';
  const prefix = (k.match(/^[A-Za-z0-9]+-/) || [k.slice(0, 6)])[0];
  return prefix + '…' + k.slice(-4);
}

// ── Mask IP for notifications ────────────────────────────────────────────────

export function maskIp(ip) {
  if (!ip) return '?.?.?.?';
  if (ip.includes(':')) {
    // IPv6: keep first 4 groups, mask rest
    const parts = ip.split(':');
    return parts.slice(0, 4).join(':') + ':…';
  }
  // IPv4: mask last octet
  const parts = ip.split('.');
  return parts.slice(0, 3).join('.') + '.•';
}

// ── IPv6 /64 prefix & CIDR helpers ──────────────────────────────────────────

export function expandIpv6(raw) {
  let s = String(raw || '').trim().toLowerCase();
  if (!s || !s.includes(':')) return null;
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  // Handle IPv4-mapped suffix (e.g. ::ffff:1.2.3.4)
  const lastColon = s.lastIndexOf(':');
  const tail = s.slice(lastColon + 1);
  if (tail.includes('.')) {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(tail);
    if (!m) return null;
    const oct = m.slice(1).map(Number);
    if (oct.some((n) => n > 255)) return null;
    const hi = ((oct[0] << 8) | oct[1]).toString(16);
    const lo = ((oct[2] << 8) | oct[3]).toString(16);
    s = s.slice(0, lastColon + 1) + hi + ':' + lo;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  let groups;
  if (halves.length === 2) {
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = left.concat(Array(missing).fill('0'), right);
  } else {
    if (left.length !== 8) return null;
    groups = left;
  }
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => g.padStart(4, '0'));
}

export function ipPrefix(ip) {
  const s = String(ip || '').trim();
  if (!s || !s.includes(':')) return s; // IPv4: use as-is
  const groups = expandIpv6(s);
  return groups ? groups.slice(0, 4).join(':') : s;
}

export function ipv6Cidr64(ip) {
  const s = String(ip || '').trim();
  if (!s) return null;
  if (!s.includes(':')) return s;
  const groups = expandIpv6(s);
  if (!groups) return null;
  const net = groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16));
  return `${net.join(':')}::/64`;
}
