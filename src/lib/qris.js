// Self-hosted QRIS gateway (EMVCo TLV + CRC16-CCITT, parser notifikasi GoPay/DANA, dan verifikasi HMAC-SHA256).
import { env } from 'cloudflare:workers';
import { timingEqual } from './convert-crypto.js';

export const WEBHOOK_PATH = '/api/payment/notify';
export const HEARTBEAT_PATH = '/api/payment/heartbeat';
export const DEFAULT_ALLOWED_PACKAGES = ['id.dana', 'com.gojek.gopaymerchant', 'com.gojek.gobiz'];

const enc = new TextEncoder();

export function crc16Ccitt(str) {
  const bytes = enc.encode(String(str));
  let crc = 0xffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i] << 8;
    for (let b = 0; b < 8; b += 1) {
      crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

export function parseTlv(payload) {
  const s = String(payload || '').trim();
  if (!s) throw new Error('QRIS payload kosong');
  const tags = [];
  let i = 0;
  while (i < s.length) {
    if (i + 4 > s.length) throw new Error('Format TLV QRIS terpotong pada offset ' + i);
    const tag = s.slice(i, i + 2);
    const lenStr = s.slice(i + 2, i + 4);
    if (!/^\d{2}$/.test(lenStr)) throw new Error('Panjang TLV tidak valid pada tag ' + tag);
    const len = parseInt(lenStr, 10);
    const start = i + 4;
    const end = start + len;
    if (end > s.length) throw new Error('Nilai TLV melewati batas pada tag ' + tag);
    tags.push({ tag, value: s.slice(start, end) });
    i = end;
  }
  return tags;
}

export function validateStaticQris(staticPayload) {
  const s = String(staticPayload || '').trim();
  if (!s.startsWith('000201')) throw new Error('QRIS statis harus diawali 000201');
  const tags = parseTlv(s);
  if (!tags.length) throw new Error('Tag QRIS kosong');
  const last = tags[tags.length - 1];
  if (last.tag !== '63' || !/^[0-9A-F]{4}$/.test(last.value)) {
    throw new Error('Tag CRC (63) QRIS tidak valid');
  }
  const expected = crc16Ccitt(s.slice(0, -4));
  if (expected !== last.value) {
    throw new Error('Checksum CRC16 QRIS tidak cocok');
  }
  return tags;
}

export function extractMerchantName(payload) {
  try {
    const tags = parseTlv(payload);
    const t59 = tags.find((t) => t.tag === '59');
    return t59 && t59.value ? t59.value.trim() : null;
  } catch {
    return null;
  }
}

export function buildDynamicQris(staticPayload, amount) {
  if (!Number.isInteger(amount) || amount < 1 || amount > 999999999) {
    throw new Error('Nominal QRIS tidak valid');
  }
  const tags = validateStaticQris(staticPayload);
  const out = [];
  let hasTag01 = false;
  for (const item of tags) {
    if (item.tag === '54' || item.tag === '63') continue;
    if (item.tag === '01') {
      hasTag01 = true;
      out.push({ tag: '01', value: '12' });
    } else {
      out.push(item);
    }
  }
  if (!hasTag01) {
    const idx00 = out.findIndex((t) => t.tag === '00');
    out.splice(idx00 >= 0 ? idx00 + 1 : 0, 0, { tag: '01', value: '12' });
  }

  const amountTag = { tag: '54', value: String(amount) };
  const idx53 = out.findIndex((t) => t.tag === '53');
  if (idx53 >= 0) {
    out.splice(idx53 + 1, 0, amountTag);
  } else {
    const idx58 = out.findIndex((t) => t.tag === '58');
    if (idx58 >= 0) out.splice(idx58, 0, amountTag);
    else out.push(amountTag);
  }

  const body = out
    .map((t) => t.tag + String(t.value.length).padStart(2, '0') + t.value)
    .join('') + '6304';
  const payload = body + crc16Ccitt(body);
  const t59 = out.find((t) => t.tag === '59');
  return {
    payload,
    merchantName: t59 && t59.value ? t59.value.trim() : null,
  };
}

export function allowedPackages(envOverride = env) {
  const extra = String(envOverride?.QRIS_ALLOWED_PACKAGES || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return Array.from(new Set([...DEFAULT_ALLOWED_PACKAGES, ...extra]));
}

export function parsePaymentNotification({ packageName, title, text }, envOverride = env) {
  const pkg = String(packageName || '').trim();
  if (!pkg || !allowedPackages(envOverride).includes(pkg)) {
    return { ok: false, reason: 'disallowed_package' };
  }

  const cleanTitle = String(title || '').trim();
  const cleanText = String(text || '').trim();

  if (pkg === 'com.gojek.gopaymerchant' || pkg === 'com.gojek.gobiz') {
    if (!/pembayaran\s+qris(?:\s+(?:statis|dinamis))?\s+diterima/i.test(cleanTitle)) {
      return { ok: false, reason: 'not_gopay_payment_title' };
    }
    const m = cleanText.match(/\bRp\s*([0-9][0-9.]*)(?:,00)?\s+di\s+(.+?)\.?\s*$/i);
    if (!m) {
      return { ok: false, reason: 'not_gopay_payment_body' };
    }
    const digits = m[1].replace(/\./g, '');
    if (!/^\d+$/.test(digits)) return { ok: false, reason: 'invalid_amount' };
    const amount = Number(digits);
    if (!Number.isSafeInteger(amount) || amount < 1) {
      return { ok: false, reason: 'invalid_amount' };
    }
    const merchant = m[2].trim();
    const filterName = String(envOverride?.QRIS_MERCHANT_NAME || '').trim().toLowerCase();
    if (filterName && !merchant.toLowerCase().includes(filterName)) {
      return { ok: false, reason: 'merchant_mismatch' };
    }
    return { ok: true, amount, merchant, provider: 'QRIS GoPay' };
  }

  if (pkg === 'id.dana' || pkg === 'id.dana.bisnis' || pkg === 'id.dana.merchant') {
    const combined = `${cleanTitle} ${cleanText}`;
    if (/\b(?:mengirim|terkirim|dikirim|membayar|dibayar|bayar\s+ke|top\s*up\s+ke|tarik\s+saldo)\b/i.test(combined)) {
      return { ok: false, reason: 'outgoing_dana_notif' };
    }
    if (!/dana\s+bisnis|qris|dana\s+masuk|saldo\s+masuk/i.test(combined) || !/(?:diterima|menerima|masuk|berhasil)/i.test(combined)) {
      return { ok: false, reason: 'not_dana_payment' };
    }
    const m = combined.match(/\bRp\s*([0-9][0-9.]*)(?:,00)?/i);
    if (!m) return { ok: false, reason: 'invalid_amount' };
    const digits = m[1].replace(/\./g, '');
    if (!/^\d+$/.test(digits)) return { ok: false, reason: 'invalid_amount' };
    const amount = Number(digits);
    if (!Number.isSafeInteger(amount) || amount < 1) return { ok: false, reason: 'invalid_amount' };
    return { ok: true, amount, merchant: null, provider: 'QRIS DANA' };
  }

  return { ok: false, reason: 'unsupported_package' };
}

export async function signGatewayPayload(secret, { deviceId, timestamp, nonce, rawBody }) {
  const canonical = `${deviceId}\n${timestamp}\n${nonce}\n${rawBody}`;
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(String(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(canonical));
  const bytes = new Uint8Array(sigBuf);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export async function verifyGatewayRequest(request, rawBody, envOverride = env) {
  const secret = String(envOverride?.PAYMENT_WEBHOOK_SECRET || '').trim();
  if (!secret) return { ok: false, reason: 'missing_secret' };

  const deviceId = String(request.headers.get('x-device-id') || '').trim();
  const rawTs = String(request.headers.get('x-timestamp') || '').trim();
  const nonce = String(request.headers.get('x-nonce') || '').trim();
  const signature = String(request.headers.get('x-signature') || '').trim();

  if (!deviceId || deviceId.length > 64) return { ok: false, reason: 'invalid_device_id' };
  if (!nonce || nonce.length < 8 || nonce.length > 64) return { ok: false, reason: 'invalid_nonce' };
  if (!/^[0-9a-f]{64}$/i.test(signature)) return { ok: false, reason: 'invalid_signature_format' };
  if (!rawTs) return { ok: false, reason: 'missing_timestamp' };

  let tsMs = NaN;
  if (/^\d{13}$/.test(rawTs)) tsMs = Number(rawTs);
  else if (/^\d{10}$/.test(rawTs)) tsMs = Number(rawTs) * 1000;
  else tsMs = Date.parse(rawTs);

  if (!Number.isFinite(tsMs) || Math.abs(Date.now() - tsMs) > 5 * 60 * 1000) {
    return { ok: false, reason: 'expired_timestamp' };
  }

  const expected = await signGatewayPayload(secret, {
    deviceId,
    timestamp: rawTs,
    nonce,
    rawBody: String(rawBody || ''),
  });
  if (!timingEqual(signature.toLowerCase(), expected)) {
    return { ok: false, reason: 'signature_mismatch' };
  }

  return { ok: true, deviceId, timestamp: tsMs, nonce };
}
