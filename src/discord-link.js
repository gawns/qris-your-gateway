// Authorize Discord (OAuth2) untuk pembeli. Dipakai order lebih dari 50 key: key + invoice dikirim bot lewat DM.
//
//   GET  /api/discord/link?return=/bayar?p=..   mulai Authorize (redirect ke layar izin Discord)
//   GET  /api/discord/callback                  Discord kembali ke sini (code + state)
//   POST /api/discord/status                    {linked, dm_ok, name} untuk browser ini
//   POST /api/discord/test                      kirim ulang DM tes (setelah pembeli membuka DM / masuk server)
//   POST /api/discord/unlink                    putuskan Discord dari browser ini
//
// Identitas browser = cookie rt_buyer (acak 128-bit, HttpOnly). Di database hanya hash-nya. Authorize cukup sekali per browser.
// Scope: identify (username) dan, kalau DISCORD_GUILD_ID diisi, guilds.join (pembeli otomatis masuk server supaya DM dari bot tidak ditolak).
// Token OAuth dipakai sekali lalu dicabut; tidak disimpan.
import { env } from 'cloudflare:workers';
import { send, clientIp, sameOrigin, limit } from './lib/http.js';
import { siteUrl } from './config.js';
import { DISCORD_API, discordEnabled, discordUA, sendDm, addToGuild, COLOR } from './lib/discord.js';
import { telegramBotUsername } from './lib/telegram.js';
import { formatAthhjId } from './lib/athhj-sync.js';
import { sha256Hex, randomToken } from './lib/shop-crypto.js';
import { timingEqual } from './lib/convert-crypto.js';
import * as D from './lib/checkout-db.js';

const BUYER = 'rt_buyer';
const STATE = 'rt_dstate';
const YEAR = 365 * 24 * 3600;

function readCookie(request, name) {
  const m = String(request.headers.get('cookie') || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? m[1] : '';
}
function cookieStr(request, name, value, maxAge) {
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(new URL(request.url).host);
  return name + '=' + value + '; Path=/; Max-Age=' + maxAge + '; HttpOnly; SameSite=Lax' + (local ? '' : '; Secure');
}
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;
const cfg = (k) => String(env[k] || '').trim();   // secret yang ditempel sering membawa spasi/baris baru di ujung
const buyerHashOf = (tok) => sha256Hex('buyer:' + tok);

// Pembeli dari Telegram Mini App (header X-Telegram-Init-Data) atau cookie rt_buyer: { hash, row } atau null.
export async function buyerFromRequest(request) {
  const tgInit = request.headers.get('x-telegram-init-data') || '';
  if (tgInit) {
    const check = await verifyTelegramWebAppInitData(tgInit, cfg('TELEGRAM_BOT_TOKEN'));
    if (check.ok) {
      const tgRow = await D.getBuyerByTelegramId(check.user.id);
      if (tgRow) {
        return {
          hash: tgRow.id_hash || (await sha256Hex('tg-buyer:' + check.user.id)),
          row: tgRow,
          via: 'telegram_webapp',
          tgUser: check.user,
        };
      }
    }
  }
  const tok = readCookie(request, BUYER);
  if (!TOKEN_RE.test(tok)) return null;
  const hash = await buyerHashOf(tok);
  const row = await D.getBuyer(hash);
  if (!row) console.warn('buyerFromRequest: cookie ada tapi baris buyers tidak ditemukan, buyer=' + hash.slice(0, 8));
  return { hash, row };
}

export const buyerView = (b) => {
  const row = b && b.row ? b.row : null;
  const dcId = row && (row.acc_discord_id || row.discord_id);
  const dcName = row && (row.acc_discord_name || row.discord_name);
  const tgId = row && (row.acc_telegram_id || row.telegram_id);
  const tgUser = row && (row.acc_telegram_username || row.telegram_username);
  const tgName = row && (row.acc_telegram_name || row.telegram_name);
  const athhjRaw = row && (row.acc_athhj_id || row.athhj_id);
  const authSince = row && (row.acc_auth_since || row.linked_at || row.telegram_linked_at);
  return {
    enabled: discordEnabled(),
    joins: !!String(env.DISCORD_GUILD_ID || '').trim(),
    linked: !!dcId,
    dm_ok: !!(dcId && row.dm_ok_at),
    name: dcName || null,
    invite: String(env.DISCORD_INVITE_URL || '').trim() || null,
    app_id: String(env.DISCORD_APP_ID || '').trim() || null,   // publik (Application ID = ID profil bot); dipakai tombol Buka Bot Discord
    athhj_id: athhjRaw ? formatAthhjId(athhjRaw) : null,
    auth_since: authSince || null,
    telegram: {
      enabled: !!String(env.TELEGRAM_BOT_TOKEN || '').trim(),
      linked: !!tgId,
      username: tgUser || null,
      name: tgName || null,
      bot_username: telegramBotUsername(env),
      widget: String(env.TELEGRAM_LOGIN_WIDGET || '') === '1',
    },
  };
};

// Hanya path di situs ini yang boleh jadi tujuan kembali.
function safeReturn(raw, site) {
  const fallback = '/bayar';
  const s = String(raw || '');
  if (!s.startsWith('/') || s.startsWith('//') || s.includes('\\') || s.length > 300) return fallback;
  try { return new URL(s, site).origin === site ? s : fallback; } catch { return fallback; }
}
function withParam(path, site, key, val) {
  const u = new URL(path, site);
  u.searchParams.set(key, val);
  return u.pathname + u.search + u.hash;
}

function redirect(to, cookies = []) {
  const h = new Headers({ Location: to, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  for (const c of cookies) h.append('Set-Cookie', c);
  return new Response(null, { status: 302, headers: h });
}
const page = (status, text) => new Response(text, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });

export async function discordLink(request) {
  if (request.method !== 'GET') return page(405, 'Method Not Allowed');
  if (!discordEnabled()) return page(503, 'Discord belum dikonfigurasi di server ini.');
  const site = siteUrl();
  const u = new URL(request.url);
  // Cookie hanya berlaku di host yang membuatnya, dan callback selalu ke SITE_URL: mulai dari host yang sama.
  if (u.origin !== site) return redirect(site + u.pathname + u.search);
  const wait = limit('discord-link', clientIp(request), 20);
  if (wait) return page(429, 'Terlalu banyak permintaan. Coba lagi sebentar.');

  const ret = safeReturn(u.searchParams.get('return'), site);
  const state = randomToken();
  const cookies = [cookieStr(request, STATE, state + '.' + encodeURIComponent(ret), 600)];
  if (!TOKEN_RE.test(readCookie(request, BUYER))) cookies.push(cookieStr(request, BUYER, randomToken(), YEAR));

  const q = new URLSearchParams({
    client_id: cfg('DISCORD_APP_ID'),
    response_type: 'code',
    redirect_uri: site + '/api/discord/callback',
    scope: String(env.DISCORD_GUILD_ID || '').trim() ? 'identify guilds.join' : 'identify',
    state,
  });
  return redirect('https://discord.com/oauth2/authorize?' + q.toString(), cookies);
}

async function exchange(code, redirectUri) {
  const r = await fetch(DISCORD_API + '/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': discordUA() },
    body: new URLSearchParams({
      client_id: cfg('DISCORD_APP_ID'), client_secret: cfg('DISCORD_CLIENT_SECRET'),
      grant_type: 'authorization_code', code, redirect_uri: redirectUri,
    }).toString(),
    signal: AbortSignal.timeout(8000),
  });
  const j = await r.json().catch(() => ({}));
  if (r.ok && j.access_token) return j.access_token;
  // 401 invalid_client = Client ID / Secret salah; 400 invalid_grant = code kedaluwarsa; 400 redirect_uri = beda dengan Developer Portal.
  console.error('discord token exchange gagal: HTTP', r.status, j.error || '', j.error_description || j.message || '', 'redirect_uri=' + redirectUri);
  return '';
}
async function revoke(token) {
  try {
    await fetch(DISCORD_API + '/oauth2/token/revoke', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': discordUA() },
      body: new URLSearchParams({ client_id: cfg('DISCORD_APP_ID'), client_secret: cfg('DISCORD_CLIENT_SECRET'), token }).toString(),
      signal: AbortSignal.timeout(5000),
    });
  } catch { /* tidak penting */ }
}

const testDm = (id) => sendDm(id, {
  embed: {
    title: 'Discord terhubung ke router.thhj',
    description: 'Mulai sekarang invoice dan file key untuk order **di atas 50 key** dikirim ke DM ini. Tidak perlu membalas pesan ini.',
    color: COLOR.ok,
  },
});

export async function discordCallback(request) {
  if (request.method !== 'GET') return page(405, 'Method Not Allowed');
  if (!discordEnabled()) return page(503, 'Discord belum dikonfigurasi di server ini.');
  const site = siteUrl();
  const u = new URL(request.url);
  const wait = limit('discord-cb', clientIp(request), 20);
  if (wait) return page(429, 'Terlalu banyak permintaan. Coba lagi sebentar.');

  const raw = readCookie(request, STATE);
  const dot = raw.indexOf('.');
  const state = dot > 0 ? raw.slice(0, dot) : '';
  let ret = '/bayar';
  try { ret = safeReturn(decodeURIComponent(dot > 0 ? raw.slice(dot + 1) : ''), site); } catch { /* pakai default */ }
  const clear = cookieStr(request, STATE, '', 0);
  // why = tahap yang gagal (state, code, token, me, db, net); ikut ke halaman bayar supaya mudah dilacak.
  const back = (result, why) => {
    let to = withParam(ret, site, 'discord', result);
    if (why) to = withParam(to, site, 'why', why);
    return redirect(to, [clear]);
  };

  if (u.searchParams.get('error')) return back('denied');   // pembeli menekan Cancel di layar Authorize
  if (!state || !timingEqual(u.searchParams.get('state') || '', state)) {
    console.error('discord callback: state tidak cocok, cookie rt_dstate ' + (raw ? 'ada' : 'tidak terkirim') + '. Host callback harus sama dengan SITE_URL (' + site + ').');
    return back('err', 'state');
  }
  const code = u.searchParams.get('code') || '';
  if (!code) return back('err', 'code');

  let stage = 'token';
  let accessToken = '';
  try {
    accessToken = await exchange(code, site + '/api/discord/callback');
    if (!accessToken) return back('err', 'token');

    stage = 'me';
    const me = await fetch(DISCORD_API + '/users/@me', { headers: { Authorization: 'Bearer ' + accessToken, 'User-Agent': discordUA() }, signal: AbortSignal.timeout(8000) });
    const mj = await me.json().catch(() => ({}));
    if (!me.ok || !mj.id) { console.error('discord users/@me gagal: HTTP', me.status, mj.message || ''); return back('err', 'me'); }
    const name = String(mj.global_name || mj.username || 'pengguna').slice(0, 80);

    // Identitas browser: pertahankan cookie jika belum terikat Discord lain (termasuk bila baru menautkan Telegram lebih dulu).
    const cookies = [clear];
    let tok = readCookie(request, BUYER);
    let hadCookie = TOKEN_RE.test(tok);
    if (hadCookie) {
      const prev = await D.getBuyer(await buyerHashOf(tok));
      const prevDc = prev && (prev.acc_discord_id || prev.discord_id);
      if (prev && prevDc && prevDc !== String(mj.id)) hadCookie = false;
    }
    if (!hadCookie) tok = randomToken();
    cookies.push(cookieStr(request, BUYER, tok, YEAR));   // selalu terbitkan ulang: umur cookie diperpanjang dan atribut lama tertimpa
    const hash = await buyerHashOf(tok);
    console.log('discord callback: buyer=' + hash.slice(0, 8) + (hadCookie ? ' (cookie lama)' : ' (cookie BARU: rt_buyer tidak terkirim)'));

    stage = 'join';
    const joined = await addToGuild(String(mj.id), accessToken);
    if (!joined.ok && !joined.skipped) {
      console.warn('auto-join server gagal untuk user', mj.id, joined.status, joined.code, joined.message);
    }

    stage = 'db';
    const linked = await D.linkDiscordAccount(hash, String(mj.id), name);   // mewarisi athhj_id jika Telegram sudah tertaut
    if (!linked.ok) return back('err', linked.reason || 'db');

    stage = 'dm';
    const dm = await testDm(String(mj.id));
    if (dm.ok) await D.setBuyerDm(hash, true);

    const h = new Headers({ Location: withParam(ret, site, 'discord', dm.ok ? 'ok' : 'dm'), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    for (const c of cookies) h.append('Set-Cookie', c);
    return new Response(null, { status: 302, headers: h });
  } catch (e) {
    console.error('discord callback error (tahap ' + stage + '):', e && e.message);
    return back('err', stage === 'db' || stage === 'dm' ? stage : 'net');
  } finally {
    if (accessToken) await revoke(accessToken);
  }
}

function postGuard(request, name, max) {
  if (request.method !== 'POST') return send(405, { ok: false }, { Allow: 'POST' });
  if (!sameOrigin(request)) return send(403, { ok: false });
  const wait = limit(name, clientIp(request), max);
  if (wait) return send(429, { ok: false, reason: 'rate', message: 'Terlalu banyak permintaan. Coba lagi sebentar.' }, { 'Retry-After': String(wait) });
  return null;
}

export async function discordStatus(request) {
  const g = postGuard(request, 'discord-status', 60);
  if (g) return g;
  try {
    const b = await buyerFromRequest(request);
    const hasCookie = TOKEN_RE.test(readCookie(request, BUYER));
    const dcId = b && b.row ? (b.row.acc_discord_id || b.row.discord_id) : null;
    console.log('discord status: cookie=' + hasCookie + ' buyer=' + (b ? b.hash.slice(0, 8) : '-') + ' row=' + !!(b && b.row) + ' linked=' + !!dcId);
    return send(200, { ok: true, discord: buyerView(b), diag: { cookie: hasCookie, row: !!(b && b.row), webapp: !!(b && b.via === 'telegram_webapp') } });
  }
  catch (e) { console.error('discord status error:', e && e.message); return send(500, { ok: false }); }
}

export async function discordTest(request) {
  const g = postGuard(request, 'discord-test', 6);
  if (g) return g;
  try {
    const b = await buyerFromRequest(request);
    const dcId = b && b.row ? (b.row.acc_discord_id || b.row.discord_id) : null;
    if (!b || !b.row || !dcId) return send(409, { ok: false, reason: 'not_linked', message: 'Discord belum di-authorize di browser ini.' });
    const dm = await testDm(dcId);
    if (b.row.id_hash) await D.setBuyerDm(b.row.id_hash, dm.ok);
    b.row.dm_ok_at = dm.ok ? Date.now() : null;
    return send(200, { ok: true, sent: dm.ok, dm_code: dm.code || 0, discord: buyerView(b) });
  } catch (e) { console.error('discord test error:', e && e.message); return send(500, { ok: false }); }
}

export async function discordUnlink(request) {
  const g = postGuard(request, 'discord-unlink', 10);
  if (g) return g;
  try {
    const b = await buyerFromRequest(request);
    if (b) await D.unlinkBuyer(b.hash, b.row && (b.row.acc_athhj_id || b.row.athhj_id));
    return send(200, { ok: true, discord: buyerView(b ? { hash: b.hash, row: null } : null) }, {
      'Set-Cookie': cookieStr(request, BUYER, '', 0),
    });
  } catch (e) { console.error('discord unlink error:', e && e.message); return send(500, { ok: false }); }
}

// POST /api/telegram/link: buat token sekali pakai untuk menautkan akun Telegram lewat /start link_<token>
// Wajib sudah Authorize Discord terlebih dahulu.
export async function telegramLink(request) {
  const g = postGuard(request, 'telegram-link', 15);
  if (g) return g;
  try {
    const b = await buyerFromRequest(request);
    const dcId = b && b.row ? (b.row.acc_discord_id || b.row.discord_id) : null;
    if (!b || !b.row || !dcId) {
      return send(403, {
        ok: false,
        reason: 'discord_required',
        message: 'Hubungkan Discord terlebih dahulu sebelum menautkan Telegram.',
      });
    }
    const linkToken = await D.createTelegramLinkToken(b.hash);
    const bot = telegramBotUsername(env);
    return send(200, {
      ok: true,
      token: linkToken,
      bot_username: bot,
      deep_link: `https://t.me/${bot}?start=link_${linkToken}`,
      command: `/start link_${linkToken}`,
      expires_in: 600,
    });
  } catch (e) {
    console.error('telegram link error:', e && e.message);
    return send(500, { ok: false });
  }
}

export async function telegramUnlink(request) {
  const g = postGuard(request, 'telegram-unlink', 10);
  if (g) return g;
  try {
    const b = await buyerFromRequest(request);
    if (b) await D.unlinkTelegramOnly(b.hash, b.row && (b.row.acc_athhj_id || b.row.athhj_id));
    const fresh = b ? await buyerFromRequest(request) : null;
    return send(200, { ok: true, discord: buyerView(fresh) });
  } catch (e) {
    console.error('telegram unlink error:', e && e.message);
    return send(500, { ok: false });
  }
}

// Verifikasi initData Telegram Mini App (HMAC-SHA256 dengan kunci HMAC("WebAppData", bot_token)).
export async function verifyTelegramWebAppInitData(initData, botToken, nowSec = Math.floor(Date.now() / 1000)) {
  const token = String(botToken || '').trim();
  if (!token) return { ok: false, reason: 'disabled' };
  if (typeof initData !== 'string' || !initData || initData.length > 4096) return { ok: false, reason: 'init_data' };

  const params = new URLSearchParams(initData);
  const hash = String(params.get('hash') || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(hash)) return { ok: false, reason: 'hash' };

  const authDate = Number(params.get('auth_date'));
  if (!Number.isInteger(authDate) || nowSec - authDate > 86400 || authDate - nowSec > 300) {
    return { ok: false, reason: 'expired' };
  }

  const pairs = [];
  for (const [k, v] of params.entries()) {
    if (k !== 'hash') pairs.push([k, v]);
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join('\n');

  const enc = new TextEncoder();
  const webAppKey = await crypto.subtle.importKey('raw', enc.encode('WebAppData'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const secretRaw = await crypto.subtle.sign('HMAC', webAppKey, enc.encode(token));
  const hmacKey = await crypto.subtle.importKey('raw', secretRaw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, enc.encode(dataCheckString)));
  let expectedHex = '';
  for (let i = 0; i < sig.length; i += 1) expectedHex += sig[i].toString(16).padStart(2, '0');

  if (!timingEqual(expectedHex, hash)) return { ok: false, reason: 'sig' };

  let u = null;
  try { u = JSON.parse(params.get('user') || 'null'); } catch { return { ok: false, reason: 'user' }; }
  const uid = u && u.id != null ? String(u.id).trim() : '';
  if (!/^\d{1,20}$/.test(uid)) return { ok: false, reason: 'id' };

  const username = String(u.username || '').trim().replace(/^@/, '').slice(0, 80) || null;
  const name = [u.first_name, u.last_name].filter(Boolean).join(' ').trim().slice(0, 80) || username || 'Telegram User';
  return { ok: true, user: { id: uid, username, name }, authDate };
}

const TG_WIDGET_FIELDS = ['auth_date', 'first_name', 'id', 'last_name', 'photo_url', 'username'];

// Verifikasi payload Telegram Login Widget (HMAC-SHA256 dengan kunci SHA256(bot_token)).
export async function verifyTelegramLoginPayload(searchParams, botToken, nowSec = Math.floor(Date.now() / 1000)) {
  const token = String(botToken || '').trim();
  if (!token) return { ok: false, reason: 'disabled' };
  const params = searchParams instanceof URLSearchParams ? searchParams : new URLSearchParams(searchParams);
  const hash = String(params.get('hash') || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(hash)) return { ok: false, reason: 'hash' };

  const id = String(params.get('id') || '').trim();
  if (!/^\d{1,20}$/.test(id)) return { ok: false, reason: 'id' };

  const authDate = Number(params.get('auth_date'));
  if (!Number.isInteger(authDate) || Math.abs(nowSec - authDate) > 600) {
    return { ok: false, reason: 'expired' };
  }

  const pairs = [];
  for (const k of TG_WIDGET_FIELDS) {
    const v = params.get(k);
    if (v !== null && v !== '') pairs.push([k, v]);
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join('\n');

  const enc = new TextEncoder();
  const secretRaw = await crypto.subtle.digest('SHA-256', enc.encode(token));
  const hmacKey = await crypto.subtle.importKey('raw', secretRaw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, enc.encode(dataCheckString)));
  let expectedHex = '';
  for (let i = 0; i < sig.length; i += 1) expectedHex += sig[i].toString(16).padStart(2, '0');

  if (!timingEqual(expectedHex, hash)) return { ok: false, reason: 'sig' };

  const username = String(params.get('username') || '').trim().replace(/^@/, '') || null;
  const name = [params.get('first_name'), params.get('last_name')].filter(Boolean).join(' ').trim() || username || 'Telegram User';
  return { ok: true, user: { id, username, name } };
}

// GET /api/telegram/callback: callback resmi Telegram Login Widget (HMAC-SHA256)
export async function telegramCallback(request) {
  if (request.method !== 'GET') return page(405, 'Method Not Allowed');
  const token = cfg('TELEGRAM_BOT_TOKEN');
  if (!token) return page(503, 'Telegram belum dikonfigurasi di server ini.');
  const wait = limit('telegram-cb', clientIp(request), 20);
  if (wait) return page(429, 'Terlalu banyak permintaan. Coba lagi sebentar.');

  const site = siteUrl();
  const u = new URL(request.url);
  const ret = safeReturn(u.searchParams.get('return') || '/?akun=invoice', site);
  const back = (result, why) => {
    let to = withParam(ret, site, 'telegram', result);
    if (why) to = withParam(to, site, 'why', why);
    return redirect(to);
  };

  try {
    const check = await verifyTelegramLoginPayload(u.searchParams, token);
    if (!check.ok) return back('err', check.reason);

    const tok = readCookie(request, BUYER);
    if (!TOKEN_RE.test(tok)) return back('err', 'discord_required');
    const hash = await buyerHashOf(tok);
    const prev = await D.getBuyer(hash);
    const prevDc = prev && (prev.acc_discord_id || prev.discord_id);
    if (!prev || !prevDc) return back('err', 'discord_required');
    const prevTg = prev && (prev.acc_telegram_id || prev.telegram_id);
    if (prevTg && prevTg !== check.user.id) return back('err', 'conflict');

    const linked = await D.linkTelegramAccount(hash, check.user.id, check.user.username, check.user.name);
    if (!linked.ok) return back('err', linked.reason || 'conflict');

    return redirect(withParam(ret, site, 'telegram', 'ok'));
  } catch (e) {
    console.error('telegram callback error:', e && e.message);
    return back('err', 'net');
  }
}