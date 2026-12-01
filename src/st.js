// POST /api/st/redeem    tukar kupon -> key sk-st-... baru (atau recharge target_key), sekaligus membuat sesi
// POST /api/st/recharge  isi ulang kupon ke key sk-st-... yang sedang aktif / diberikan
// GET  /api/st/status    status token + statistik request/input/output/cached + series milik sesi
// POST /api/st/login     masuk dengan key sk-st-... (kalau cookie hilang)
// POST /api/st/coupon    cek kupon yang SUDAH ditukar. Tidak pernah mengembalikan key, tidak membuat sesi
// POST /api/st/logout
// Pola sama dengan account.js: sesi stateless, key dienkripsi AES-GCM di cookie httpOnly. Tanpa database di sisi athhj.
import { env } from 'cloudflare:workers';
import { send, readJson, clientIp, sameOrigin, limit } from './lib/http.js';
import { seal, unseal } from './lib/session.js';
import { stCall } from './lib/st-client.js';
import { edgeCached } from './lib/cache.js';
import { buyerFromRequest, buyerView } from './discord-link.js';
import { formatAthhjId } from './lib/athhj-sync.js';
import {
  MAX_ACCOUNT_ST_KEYS,
  listAccountStKeySlots,
  bindAccountStKey,
  createAccountStKeySlot,
  switchAccountStKeySlot,
  renameAccountStKeySlot,
  replaceAccountStKeySlot,
} from './lib/checkout-db.js';

const COOKIE = 'st_session';
const SESSION_TTL_S = 30 * 86400; // 30 hari: API key bersifat persisten & dapat di-recharge kapan saja
const KEY_SHAPE = /^sk-st-[A-Za-z0-9]{24,64}$/;

const M = {
  invalid: 'Kupon tidak valid.',
  limited: 'Terlalu banyak percobaan. Coba lagi beberapa menit lagi.',
  unreachable: 'Server kupon sedang tidak bisa dihubungi. Coba lagi sebentar.',
  broken: 'Layanan kupon sedang bermasalah. Coba lagi nanti.',
};

function cookie(request, value, maxAge) {
  const local = /^(localhost|127\.0\.0\.1)/.test(new URL(request.url).host);
  return `${COOKIE}=${value}; Path=/api/st; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${local ? '' : '; Secure'}`;
}
function readCookie(request) {
  const m = String(request.headers.get('cookie') || '').match(new RegExp('(?:^|;\\s*)' + COOKIE + '=([^;]+)'));
  return m ? m[1] : null;
}

// Terjemahkan jawaban st-gateway menjadi {status, body} yang aman diteruskan ke browser.
function relay(r) {
  if (r.status === 0) return { status: 502, body: { ok: false, reason: 'unreachable', message: M.unreachable } };
  const j = r.json;
  if (!j || typeof j !== 'object') return { status: 502, body: { ok: false, reason: 'bad_gateway', message: M.broken } };
  if (r.status === 401 && j.reason === 'unauthorized') {
    console.error('st: tanda tangan ditolak, cek ST_SHARED_SECRET di kedua Worker'); // detail tidak ke browser
    return { status: 502, body: { ok: false, reason: 'misconfigured', message: M.broken } };
  }
  if (r.status === 413 || r.status === 405 || r.status >= 500) return { status: 502, body: { ok: false, reason: 'bad_gateway', message: M.broken } };
  return { status: r.status, body: j };
}

// Pasang cookie sesi untuk key yang masih berguna ditampilkan (active/exhausted). Revoked tidak dapat sesi.
async function sessionHeaders(request, key, body) {
  if (body.state !== 'active' && body.state !== 'exhausted') return {};
  const token = await seal({ k: key, exp: Math.floor(Date.now() / 1000) + SESSION_TTL_S }, 'st');
  return { 'Set-Cookie': cookie(request, token, SESSION_TTL_S) };
}

const cleanRange = (raw) => (raw === '24h' || raw === '7d' ? raw : '1h');
const publicKeyMeta = (slots = []) => slots.map((s) => ({
  slot: s.slot,
  label: s.label,
  hint: s.hint,
  active: Boolean(s.active),
}));

async function authBuyerIdentity(request) {
  if (!env.CONVERT_DB) return null;
  let buyer = null;
  try { buyer = await buyerFromRequest(request); } catch { return null; }
  const athhjId = buyer && buyer.row ? (buyer.row.acc_athhj_id || buyer.row.athhj_id || null) : null;
  if (!athhjId) return null;
  return { athhjId, accountName: buyerView(buyer).name || null };
}

// Ambil atau buat 1 API key permanen yang terikat ke athhj_id user yang sudah terautentikasi (maks 2 key per akun).
// Jika key pada slot aktif berstatus revoked/hilang, otomatis hapus key lama dan terbitkan key baru di slot tersebut.
export async function ensureAuthAccountStKey(request, ip = '?', range = '1h') {
  const id = await authBuyerIdentity(request);
  if (!id) return null;
  const { athhjId, accountName: acctName } = id;
  const safeRange = cleanRange(range);

  try {
    let slots = await listAccountStKeySlots(athhjId);
    let existing = slots.find((s) => s.active) || slots[0] || null;
    if (existing && existing.key) {
      const chk = relay(await stCall('/internal/status', { key: existing.key, ip, range: safeRange }));
      if (chk.status === 200 && chk.body.ok && chk.body.state !== 'revoked') {
        return {
          athhjId,
          accountName: acctName,
          key: existing.key,
          activeSlot: existing.slot,
          activeLabel: existing.label,
          keys: publicKeyMeta(slots),
          maxKeys: MAX_ACCOUNT_ST_KEYS,
          statusRes: chk,
        };
      }
      const isDead = (chk.status === 200 && chk.body.ok && chk.body.state === 'revoked') || chk.status === 401 || chk.status === 404;
      if (isDead) {
        const prov = relay(await stCall('/internal/provision', { account_ref: athhjId, ip, replace_revoked_key: existing.key }));
        if (prov.status === 200 && prov.body.ok && typeof prov.body.key === 'string') {
          const bound = await replaceAccountStKeySlot(athhjId, existing.slot, prov.body.key);
          const nextKey = (bound && bound.key) || prov.body.key;
          slots = await listAccountStKeySlots(athhjId);
          return {
            athhjId,
            accountName: acctName,
            key: nextKey,
            activeSlot: existing.slot,
            activeLabel: (bound && bound.label) || existing.label,
            keys: publicKeyMeta(slots),
            maxKeys: MAX_ACCOUNT_ST_KEYS,
            rotated: true,
            statusRes: prov,
          };
        }
        return {
          athhjId,
          accountName: acctName,
          key: existing.key,
          activeSlot: existing.slot,
          activeLabel: existing.label,
          keys: publicKeyMeta(slots),
          maxKeys: MAX_ACCOUNT_ST_KEYS,
          statusRes: chk,
        };
      }
      return {
        athhjId,
        accountName: acctName,
        key: existing.key,
        activeSlot: existing.slot,
        activeLabel: existing.label,
        keys: publicKeyMeta(slots),
        maxKeys: MAX_ACCOUNT_ST_KEYS,
        statusRes: chk,
      };
    }

    // Jika cookie st_session sudah punya key valid, ikatkan ke akun auth agar tidak hilang.
    const s = await unseal(readCookie(request), 'st');
    if (s && typeof s.k === 'string' && KEY_SHAPE.test(s.k)) {
      const chk = relay(await stCall('/internal/status', { key: s.k, ip, range: safeRange }));
      if (chk.status === 200 && chk.body.ok && chk.body.state !== 'revoked') {
        const bound = await bindAccountStKey(athhjId, s.k);
        slots = await listAccountStKeySlots(athhjId);
        if (bound && bound.key) {
          return {
            athhjId,
            accountName: acctName,
            key: bound.key,
            activeSlot: bound.slot || 1,
            activeLabel: bound.label || 'Key Utama',
            keys: publicKeyMeta(slots),
            maxKeys: MAX_ACCOUNT_ST_KEYS,
            statusRes: chk,
          };
        }
      }
    }

    // Buat 1 key permanen baru di st-gateway dan simpan terenkripsi untuk athhj_id ini.
    const prov = relay(await stCall('/internal/provision', { account_ref: athhjId, ip }));
    if (prov.status === 200 && prov.body.ok && typeof prov.body.key === 'string') {
      const bound = await bindAccountStKey(athhjId, prov.body.key);
      slots = await listAccountStKeySlots(athhjId);
      const active = (bound && bound.key) ? bound : { key: prov.body.key, slot: 1, label: 'Key Utama' };
      return {
        athhjId,
        accountName: acctName,
        key: active.key,
        activeSlot: active.slot || 1,
        activeLabel: active.label || 'Key Utama',
        keys: publicKeyMeta(slots),
        maxKeys: MAX_ACCOUNT_ST_KEYS,
        statusRes: prov,
      };
    }
  } catch (e) {
    console.error('ensureAuthAccountStKey error:', e && e.message);
  }
  return null;
}

function decorateAuthBody(body, authAcct) {
  if (!authAcct) return body;
  return {
    ...body,
    auth_bound: true,
    athhj_id: formatAthhjId(authAcct.athhjId),
    account_name: authAcct.accountName,
    active_slot: authAcct.activeSlot || 1,
    active_label: authAcct.activeLabel || 'Key Utama',
    keys: authAcct.keys || [],
    max_keys: authAcct.maxKeys || MAX_ACCOUNT_ST_KEYS,
  };
}

export async function stRedeem(request) {
  if (request.method !== 'POST') return send(405, { ok: false }, { Allow: 'POST' });
  if (!sameOrigin(request)) return send(403, { ok: false });
  const ip = clientIp(request);
  const wait = limit('st-redeem', ip, 10); // best effort per isolate; batas yang sebenarnya ada di st-gateway
  if (wait) return send(429, { ok: false, reason: 'limited', message: M.limited, retry_after: wait }, { 'Retry-After': String(wait) });
  const b = (await readJson(request)) || {};
  const coupon = typeof b.coupon === 'string' ? b.coupon.trim() : '';
  if (coupon.length < 8 || coupon.length > 100) return send(400, { ok: false, reason: 'invalid', message: M.invalid });
  let targetKey = typeof b.target_key === 'string' ? b.target_key.trim() : '';
  if (targetKey && !KEY_SHAPE.test(targetKey)) {
    return send(400, { ok: false, reason: 'key_invalid', message: 'API key target tidak valid.' });
  }
  const authAcct = !targetKey ? await ensureAuthAccountStKey(request, ip) : null;
  if (!targetKey && authAcct && authAcct.key) targetKey = authAcct.key;

  const payload = targetKey ? { coupon, target_key: targetKey, ip } : { coupon, ip };
  const out = relay(await stCall('/internal/redeem', payload));
  if (out.status !== 200 || !out.body.ok || typeof out.body.key !== 'string') return send(out.status === 200 ? 502 : out.status, out.body);
  const body = authAcct
    ? decorateAuthBody(out.body, authAcct)
    : out.body;
  return send(200, body, await sessionHeaders(request, body.key, body)); // jangan pernah log out.body.key
}

export async function stRecharge(request) {
  if (request.method !== 'POST') return send(405, { ok: false }, { Allow: 'POST' });
  if (!sameOrigin(request)) return send(403, { ok: false });
  const ip = clientIp(request);
  const wait = limit('st-recharge', ip, 10);
  if (wait) return send(429, { ok: false, reason: 'limited', message: M.limited, retry_after: wait }, { 'Retry-After': String(wait) });
  const b = (await readJson(request)) || {};
  const coupon = typeof b.coupon === 'string' ? b.coupon.trim() : '';
  if (coupon.length < 8 || coupon.length > 100) return send(400, { ok: false, reason: 'invalid', message: M.invalid });

  const authAcct = await ensureAuthAccountStKey(request, ip);
  let key = (authAcct && authAcct.key) ? authAcct.key : (typeof b.key === 'string' ? b.key.trim() : '');
  if (!key) {
    const s = await unseal(readCookie(request), 'st');
    if (s && typeof s.k === 'string') key = s.k;
  }
  if (!KEY_SHAPE.test(key)) {
    return send(400, { ok: false, reason: 'key_invalid', message: 'API key target tidak valid atau sesi belum masuk.' });
  }
  const out = relay(await stCall('/internal/redeem', { coupon, target_key: key, ip }));
  if (out.status !== 200 || !out.body.ok) return send(out.status === 200 ? 502 : out.status, out.body);
  const finalKey = typeof out.body.key === 'string' ? out.body.key : key;
  const body = authAcct && authAcct.key === finalKey
    ? decorateAuthBody({ ...out.body, key: finalKey }, authAcct)
    : { ...out.body, key: finalKey };
  return send(200, body, await sessionHeaders(request, finalKey, body));
}

export async function stStatus(request) {
  if (request.method !== 'GET') return send(405, { ok: false }, { Allow: 'GET' });
  const ip = clientIp(request);
  if (limit('st-status', ip, 120)) return send(429, { ok: false, reason: 'limited', message: M.limited }, { 'Retry-After': '30' });
  const range = cleanRange(new URL(request.url).searchParams.get('range'));
  const authAcct = await ensureAuthAccountStKey(request, ip, range);
  if (authAcct && authAcct.key) {
    const out = authAcct.statusRes || relay(await stCall('/internal/status', { key: authAcct.key, ip, range }));
    if (out.status === 200 && out.body.ok) {
      const body = decorateAuthBody({
        ...out.body,
        key: authAcct.key,
        ...(authAcct.rotated ? { rotated: true } : {}),
      }, authAcct);
      return send(200, body, await sessionHeaders(request, authAcct.key, body));
    }
    if (out.status !== 401 && out.status !== 404) return send(out.status, out.body);
  }
  const clear = { 'Set-Cookie': cookie(request, '', 0) };
  const s = await unseal(readCookie(request), 'st');
  if (!s || typeof s.k !== 'string') return send(401, { ok: false, reason: 'no_session' }, clear);
  const out = relay(await stCall('/internal/status', { key: s.k, ip, range }));
  if (out.status === 200 && out.body.ok) return send(200, { ...out.body, key: s.k }); // key milik sesi ini sendiri, untuk tombol salin
  if (out.status === 401 || out.status === 404) return send(401, out.body, clear); // st tidak mengenali key ini lagi
  return send(out.status, out.body);
}

export async function stCreateKey(request) {
  if (request.method !== 'POST') return send(405, { ok: false }, { Allow: 'POST' });
  if (!sameOrigin(request)) return send(403, { ok: false });
  const ip = clientIp(request);
  if (limit('st-create', ip, 15)) return send(429, { ok: false, reason: 'limited', message: M.limited }, { 'Retry-After': '30' });
  const id = await authBuyerIdentity(request);
  if (!id) return send(401, { ok: false, reason: 'auth_required', message: 'Masuk dengan Discord terlebih dahulu untuk membuat API key kedua.' });
  const b = (await readJson(request)) || {};
  const range = cleanRange(b.range);
  const label = typeof b.label === 'string' ? b.label.trim() : '';

  const cur = await listAccountStKeySlots(id.athhjId);
  if (cur.length >= MAX_ACCOUNT_ST_KEYS) {
    return send(400, { ok: false, reason: 'max_keys_reached', message: 'Maksimal 2 API key per akun.' });
  }
  const prov = relay(await stCall('/internal/provision', { account_ref: id.athhjId, ip }));
  if (prov.status !== 200 || !prov.body.ok || typeof prov.body.key !== 'string') {
    return send(prov.status === 200 ? 502 : prov.status, prov.body);
  }
  const res = await createAccountStKeySlot(id.athhjId, prov.body.key, label);
  if (!res.ok) {
    return send(400, { ok: false, reason: res.reason || 'max_keys_reached', message: 'Maksimal 2 API key per akun.' });
  }
  const activeSlotObj = res.slots.find((s) => s.slot === res.slot) || res.slots[0];
  const stRes = relay(await stCall('/internal/status', { key: activeSlotObj.key, ip, range }));
  const baseBody = (stRes.status === 200 && stRes.body.ok) ? stRes.body : prov.body;
  const body = {
    ...baseBody,
    ok: true,
    key: activeSlotObj.key,
    auth_bound: true,
    athhj_id: formatAthhjId(id.athhjId),
    account_name: id.accountName,
    active_slot: activeSlotObj.slot,
    active_label: activeSlotObj.label,
    keys: publicKeyMeta(res.slots),
    max_keys: MAX_ACCOUNT_ST_KEYS,
  };
  return send(200, body, await sessionHeaders(request, activeSlotObj.key, body));
}

export async function stSwitchKey(request) {
  if (request.method !== 'POST') return send(405, { ok: false }, { Allow: 'POST' });
  if (!sameOrigin(request)) return send(403, { ok: false });
  const ip = clientIp(request);
  if (limit('st-switch', ip, 60)) return send(429, { ok: false, reason: 'limited', message: M.limited }, { 'Retry-After': '30' });
  const id = await authBuyerIdentity(request);
  if (!id) return send(401, { ok: false, reason: 'auth_required', message: 'Masuk dengan Discord terlebih dahulu.' });
  const b = (await readJson(request)) || {};
  const slot = Number(b.slot);
  const range = cleanRange(b.range);
  const sw = await switchAccountStKeySlot(id.athhjId, slot);
  if (!sw.ok) {
    return send(sw.reason === 'not_found' ? 404 : 400, { ok: false, reason: sw.reason, message: 'Slot API key tidak ditemukan.' });
  }
  const authAcct = await ensureAuthAccountStKey(request, ip, range);
  if (!authAcct || !authAcct.key) {
    return send(502, { ok: false, reason: 'bad_gateway', message: M.broken });
  }
  const out = authAcct.statusRes || relay(await stCall('/internal/status', { key: authAcct.key, ip, range }));
  if (out.status !== 200 || !out.body.ok) return send(out.status === 200 ? 502 : out.status, out.body);
  const body = decorateAuthBody({
    ...out.body,
    key: authAcct.key,
    ...(authAcct.rotated ? { rotated: true } : {}),
  }, authAcct);
  return send(200, body, await sessionHeaders(request, authAcct.key, body));
}

export async function stRenameKey(request) {
  if (request.method !== 'POST') return send(405, { ok: false }, { Allow: 'POST' });
  if (!sameOrigin(request)) return send(403, { ok: false });
  const ip = clientIp(request);
  if (limit('st-rename', ip, 30)) return send(429, { ok: false, reason: 'limited', message: M.limited }, { 'Retry-After': '30' });
  const id = await authBuyerIdentity(request);
  if (!id) return send(401, { ok: false, reason: 'auth_required', message: 'Masuk dengan Discord terlebih dahulu.' });
  const b = (await readJson(request)) || {};
  const slot = Number(b.slot);
  const label = typeof b.label === 'string' ? b.label : '';
  const rn = await renameAccountStKeySlot(id.athhjId, slot, label);
  if (!rn.ok) {
    const msg = rn.reason === 'invalid_label' ? 'Nama key harus 1 sampai 28 karakter.' : 'Slot API key tidak ditemukan.';
    return send(rn.reason === 'not_found' ? 404 : 400, { ok: false, reason: rn.reason, message: msg });
  }
  const active = rn.slots.find((s) => s.active) || rn.slots[0];
  return send(200, {
    ok: true,
    slot: rn.slot,
    label: rn.label,
    active_slot: active ? active.slot : 1,
    active_label: active ? active.label : rn.label,
    keys: publicKeyMeta(rn.slots),
    max_keys: MAX_ACCOUNT_ST_KEYS,
  });
}

export async function stLogin(request) {
  if (request.method !== 'POST') return send(405, { ok: false }, { Allow: 'POST' });
  if (!sameOrigin(request)) return send(403, { ok: false });
  const ip = clientIp(request);
  const wait = limit('st-login', ip, 10);
  if (wait) return send(429, { ok: false, reason: 'limited', message: M.limited, retry_after: wait }, { 'Retry-After': String(wait) });
  const b = (await readJson(request)) || {};
  const key = typeof b.key === 'string' ? b.key.trim() : '';
  if (!KEY_SHAPE.test(key)) return send(400, { ok: false, reason: 'key_invalid', message: 'API key tidak valid.' });
  const out = relay(await stCall('/internal/status', { key, ip }));
  if (out.status !== 200 || !out.body.ok) return send(out.status === 200 ? 502 : out.status, out.body);
  return send(200, { ...out.body, key }, await sessionHeaders(request, key, out.body));
}

export async function stCoupon(request) {
  if (request.method !== 'POST') return send(405, { ok: false }, { Allow: 'POST' });
  if (!sameOrigin(request)) return send(403, { ok: false });
  const ip = clientIp(request);
  const wait = limit('st-coupon', ip, 30);
  if (wait) return send(429, { ok: false, reason: 'limited', message: M.limited, retry_after: wait }, { 'Retry-After': String(wait) });
  const b = (await readJson(request)) || {};
  const coupon = typeof b.coupon === 'string' ? b.coupon.trim() : '';
  if (coupon.length < 8 || coupon.length > 100) return send(400, { ok: false, reason: 'invalid', message: M.invalid });
  const out = relay(await stCall('/internal/coupon-status', { coupon, ip }));
  if (out.status === 200 && out.body && 'key' in out.body) { console.error('st: coupon-status mengembalikan key, ditolak'); return send(502, { ok: false, reason: 'bad_gateway', message: M.broken }); } // jaring pengaman
  return send(out.status, out.body);
}

export function stLogout(request) {
  if (request.method !== 'POST') return send(405, { ok: false }, { Allow: 'POST' });
  if (!sameOrigin(request)) return send(403, { ok: false });
  return send(200, { ok: true }, { 'Set-Cookie': cookie(request, '', 0) });
}

export async function handleStModels(request, ctx) {
  if (request.method !== 'GET') return send(405, { ok: false }, { Allow: 'GET' });
  if (limit('st-models', clientIp(request), 60)) return send(429, { ok: false, reason: 'limited' }, { 'Retry-After': '30' });
  const base = String(env.ST_BASE_URL || 'https://st.gsoto.my.id').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) return send(502, { ok: false, reason: 'misconfigured' });
  return edgeCached(request, ctx, async () => {
    try {
      const r = await globalThis.fetch(base + '/public/models', {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(6000),
      });
      if (!r.ok) return send(502, { ok: false, reason: 'bad_gateway' });
      const j = await r.json().catch(() => null);
      if (!j || !Array.isArray(j.groups)) return send(502, { ok: false, reason: 'bad_gateway' });
      return send(200, { groups: j.groups }, { 'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600' });
    } catch {
      return send(502, { ok: false, reason: 'unreachable' });
    }
  });
}
