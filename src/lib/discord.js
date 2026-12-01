// Discord: kirim embed lewat webhook dan verifikasi tanda tangan interaksi bot (Ed25519).
import { env } from 'cloudflare:workers';

export const COLOR = { ok: 0x5dac81, warn: 0xee7b45, bad: 0xd5391f, info: 0xc9a24a };

export function wib(ts = Date.now()) {
  try {
    return new Intl.DateTimeFormat('id-ID', { timeZone: 'Asia/Jakarta', dateStyle: 'medium', timeStyle: 'medium', hourCycle: 'h23' }).format(new Date(ts)) + ' WIB';
  } catch { return new Date(ts).toISOString(); }
}

// Format ringkas sesuai spesifikasi Fase 3: "27 Nov 2026, 01:30 WIB"
export function wibShort(ts = Date.now()) {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Jakarta',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(ts));
    const map = {};
    for (const p of parts) map[p.type] = p.value;
    if (map.day && map.month && map.year && map.hour && map.minute) {
      return `${map.day} ${map.month} ${map.year}, ${map.hour}:${map.minute} WIB`;
    }
  } catch { /* fallback */ }
  return wib(ts);
}

export const adminIds = () => String(env.ADMIN_DISCORD_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
export const ownerIds = () => String(env.OWNER_DISCORD_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
export const adminRoleIds = () => String(env.ADMIN_DISCORD_ROLE_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);

export function isDiscordAdmin(interaction) {
  const uid = String((interaction?.member?.user?.id) || (interaction?.user?.id) || '').trim();
  return Boolean(uid) && adminIds().includes(uid);
}

export function isDiscordOwner(interaction) {
  const uid = String((interaction?.member?.user?.id) || (interaction?.user?.id) || '').trim();
  const owners = ownerIds();
  const list = owners.length ? owners : adminIds();
  return Boolean(uid) && list.includes(uid);
}

const fmtAthhj = (id) => (id ? '#' + String(id).padStart(4, '0') : 'Belum tertaut');
const fmtRupiah = (n) => 'Rp' + Number(n || 0).toLocaleString('id-ID');

// Notifikasi eksklusif Discord Admin: pembayaran masuk/lunas, penambahan stok (/input), pencabutan/penggantian (/revoke), dan konfigurasi grosir (/grosir).
export async function notifyAdminPayment({ invoice, athhjId, product, qty, amount, status, grosir = null, timestamp = Date.now() }) {
  const fields = [
    ['Nomor Invoice', '`' + (invoice || '-') + '`', true],
    ['athhj ID', fmtAthhj(athhjId), true],
    ['Status Transaksi', status || 'Berhasil (Paid)', true],
    ['Nama Produk', (product || '-') + (qty ? ` (${qty} key)` : ''), true],
    ['Nominal Pembayaran', fmtRupiah(amount), true],
  ];
  if (grosir) fields.push(['Mode Harga', '🏷️ Grosir (' + grosir + ')', true]);
  fields.push(['Timestamp WIB', wibShort(timestamp), true]);
  return sendEmbed({
    title: 'Pembayaran Masuk / Lunas',
    color: COLOR.ok,
    fields,
  });
}

export async function notifyAdminGrosirConfig({ action = 'set', product, productId, minQty = null, price = null, previousPrice = null, tiers = [], platform, adminLabel, timestamp = Date.now() }) {
  const tiersText = Array.isArray(tiers) && tiers.length
    ? tiers.map((t) => `≥${t.min_qty} key: ${fmtRupiah(t.price)}`).join(' · ')
    : 'Nonaktif';
  const fields = [
    ['Nama Produk', product ? `${product} (\`${productId}\`)` : (productId || 'Semua Produk'), true],
  ];
  if (minQty != null) fields.push(['Min. Beli', `${minQty} key`, true]);
  if (price != null) {
    fields.push(['Harga Grosir', previousPrice ? `${fmtRupiah(previousPrice)} → ${fmtRupiah(price)} / key` : `${fmtRupiah(price)} / key`, true]);
  }
  fields.push(
    ['Tier Aktif', tiersText, false],
    ['Sumber / Admin', `${platform || '-'} · ${adminLabel || '-'}`, true],
    ['Timestamp WIB', wibShort(timestamp), true],
  );
  return sendEmbed({
    title: action === 'off' ? 'Mode Grosir Dinonaktifkan (/grosir)' : 'Mode Grosir Diperbarui (/grosir)',
    color: action === 'off' ? COLOR.warn : COLOR.info,
    fields,
  });
}

export async function notifyAdminStockInput({ product, batch, inserted, duplicates, remaining, filled, platform, adminLabel, timestamp = Date.now() }) {
  return sendEmbed({
    title: 'Penambahan Stok Keys (/input)',
    color: COLOR.info,
    fields: [
      ['Nama Produk', product || '-', true],
      ['Batch', batch ? '`' + batch + '`' : '-', true],
      ['Keys Masuk', String(inserted ?? 0), true],
      ['Duplikat Dilewati', String(duplicates ?? 0), true],
      ['Sisa Stok', String(remaining ?? 0), true],
      ['Order Dilengkapi', String(filled ?? 0) + ' key', true],
      ['Sumber / Admin', `${platform || '-'} · ${adminLabel || '-'}`, true],
      ['Timestamp WIB', wibShort(timestamp), true],
    ],
  });
}

export async function notifyAdminRevoke({ invoice, athhjId, product, revokedCount, replacedCount, revokedHints, replacedHints, platform, adminLabel, status, timestamp = Date.now() }) {
  return sendEmbed({
    title: 'Pencabutan / Penggantian Keys (/revoke)',
    color: COLOR.warn,
    fields: [
      ['Nomor Invoice', invoice ? '`' + invoice + '`' : '-', true],
      ['athhj ID', fmtAthhj(athhjId), true],
      ['Status Transaksi', status || 'Dicabut & Diganti', true],
      ['Nama Produk', product || '-', true],
      ['Key Dicabut', `${revokedCount ?? 0} (${revokedHints || '-'})`, true],
      ['Key Pengganti', `${replacedCount ?? 0} (${replacedHints || '-'})`, true],
      ['Sumber / Admin', `${platform || '-'} · ${adminLabel || '-'}`, true],
      ['Timestamp WIB', wibShort(timestamp), true],
    ],
  });
}

// fields: [[nama, nilai, inline?]]. mention: true = tag semua admin. Tidak pernah melempar error.
export async function sendEmbed({ title, description, color, fields, mention }) {
  const url = env.DISCORD_WEBHOOK_URL;
  if (!url) return false;
  const ids = adminIds();
  const body = {
    username: 'router.thhj',
    allowed_mentions: mention ? { users: ids } : { parse: [] },
    embeds: [{
      title: String(title).slice(0, 250),
      description: description ? String(description).slice(0, 1800) : undefined,
      color: color == null ? COLOR.info : color,
      fields: (fields || []).map((f) => ({ name: String(f[0]).slice(0, 250), value: String(f[1]).slice(0, 1000) || '-', inline: f[2] !== false })),
      timestamp: new Date().toISOString(),
    }],
  };
  if (mention && ids.length) body.content = ids.map((i) => '<@' + i + '>').join(' ');
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
    if (!r.ok) console.error('discord webhook HTTP', r.status);
    return r.ok;
  } catch (e) {
    console.error('discord webhook error:', e && e.message);
    return false;
  }
}

const hexToBytes = (hex) => {
  const m = String(hex).match(/.{1,2}/g) || [];
  return Uint8Array.from(m.map((h) => parseInt(h, 16)));
};

// Verifikasi permintaan interaksi dari Discord (header X-Signature-Ed25519 dan X-Signature-Timestamp).
export async function verifyInteraction(request, rawBody) {
  const sig = request.headers.get('x-signature-ed25519');
  const ts = request.headers.get('x-signature-timestamp');
  const pub = String(env.DISCORD_PUBLIC_KEY || '').trim();
  if (!sig || !ts || !pub) return false;
  const msg = new TextEncoder().encode(ts + rawBody);
  const sigBytes = hexToBytes(sig);
  const pubBytes = hexToBytes(pub);
  try {
    const key = await crypto.subtle.importKey('raw', pubBytes, { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify('Ed25519', key, sigBytes, msg);
  } catch {
    try { // nama algoritma lama di runtime Workers
      const key = await crypto.subtle.importKey('raw', pubBytes, { name: 'NODE-ED25519', namedCurve: 'NODE-ED25519' }, false, ['verify']);
      return await crypto.subtle.verify('NODE-ED25519', key, sigBytes, msg);
    } catch { return false; }
  }
}

// ── DM lewat bot + OAuth (Authorize Discord) ───────────────────────────────────
export const DISCORD_API = 'https://discord.com/api/v10';
export const discordEnabled = () => !!(env.DISCORD_APP_ID && env.DISCORD_CLIENT_SECRET && env.DISCORD_BOT_TOKEN);
// Discord mewajibkan User-Agent berformat DiscordBot (url, versi); tanpa itu request dari Workers bisa ditolak.
export const discordUA = () => 'DiscordBot (https://' + (String(env.BASE_DOMAIN || '').trim() || 'router.thhj') + ', 1.0)';
const botAuth = () => ({ Authorization: 'Bot ' + String(env.DISCORD_BOT_TOKEN || '').trim(), 'User-Agent': discordUA() });

// Kirim DM dari bot. file: { name, text } atau files: [{ name, text }, ...] dilampirkan sebagai .txt. Tidak pernah melempar error.
// Return { ok, status, code, retryAfter }. code 50007 = pembeli menutup DM / tidak ada server bersama.
export async function sendDm(userId, { content, embed, components, file, files }) {
  try {
    const ch = await fetch(DISCORD_API + '/users/@me/channels', {
      method: 'POST', headers: { ...botAuth(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient_id: String(userId) }), signal: AbortSignal.timeout(8000),
    });
    const chj = await ch.json().catch(() => ({}));
    if (!ch.ok || !chj.id) {
      console.error('discord open dm gagal: HTTP', ch.status, chj.code || 0, chj.message || '');
      return { ok: false, status: ch.status, code: chj.code || 0, retryAfter: Number(chj.retry_after) || 0 };
    }

    const msgPayload = { content: content ? String(content).slice(0, 1900) : undefined, allowed_mentions: { parse: [] } };
    if (embed) msgPayload.embeds = [{ ...embed, color: embed.color == null ? COLOR.ok : embed.color, timestamp: new Date().toISOString() }];
    if (Array.isArray(components) && components.length) msgPayload.components = components;

    const fileList = Array.isArray(files) && files.length ? files.filter(Boolean) : (file ? [file] : []);
    const msgUrl = DISCORD_API + '/channels/' + chj.id + '/messages';
    const sendFileOnly = async () => {
      const form = new FormData();
      form.append('payload_json', JSON.stringify({
        attachments: fileList.map((f, idx) => ({ id: idx, filename: f.name })),
        allowed_mentions: { parse: [] },
      }));
      fileList.forEach((f, idx) => {
        form.append(`files[${idx}]`, new Blob([f.text], { type: 'text/plain' }), f.name);
      });
      return fetch(msgUrl, { method: 'POST', headers: botAuth(), body: form, signal: AbortSignal.timeout(15000) });
    };

    let r;
    if (fileList.length && (embed || content)) {
      r = await fetch(msgUrl, {
        method: 'POST',
        headers: { ...botAuth(), 'Content-Type': 'application/json' },
        body: JSON.stringify(msgPayload),
        signal: AbortSignal.timeout(8000),
      });
      if (r.ok) {
        r = await sendFileOnly();
      }
    } else if (fileList.length) {
      r = await sendFileOnly();
    } else {
      r = await fetch(msgUrl, {
        method: 'POST',
        headers: { ...botAuth(), 'Content-Type': 'application/json' },
        body: JSON.stringify(msgPayload),
        signal: AbortSignal.timeout(8000),
      });
    }
    if (r.ok) return { ok: true, status: r.status, code: 0, retryAfter: 0 };
    const j = await r.json().catch(() => ({}));
    console.error('discord send dm gagal: HTTP', r.status, j.code || 0, j.message || '');
    return { ok: false, status: r.status, code: j.code || 0, retryAfter: Number(j.retry_after) || 0 };
  } catch (e) {
    console.error('discord dm error:', e && e.message);
    return { ok: false, status: 0, code: 0, retryAfter: 0 };
  }
}

// Masukkan pembeli ke server (scope guilds.join) supaya bot punya server bersama dan DM tidak ditolak.
// Status 201 = berhasil masuk server, 204 = sudah ada di server.
export async function addToGuild(userId, accessToken) {
  const gid = String(env.DISCORD_GUILD_ID || '').trim();
  if (!gid) return { ok: false, skipped: true, status: 0, code: 0, message: 'DISCORD_GUILD_ID kosong' };
  try {
    const r = await fetch(DISCORD_API + '/guilds/' + encodeURIComponent(gid) + '/members/' + encodeURIComponent(userId), {
      method: 'PUT',
      headers: { ...botAuth(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ access_token: accessToken }),
      signal: AbortSignal.timeout(8000),
    });
    if (r.ok) return { ok: true, status: r.status, code: 0, message: r.status === 201 ? 'joined' : 'already_member' };
    const j = await r.json().catch(() => ({}));
    console.error('discord guild join gagal: HTTP', r.status, j.code || 0, j.message || '');
    return { ok: false, status: r.status, code: j.code || 0, message: j.message || '' };
  } catch (e) {
    console.error('discord guild join error:', e && e.message);
    return { ok: false, status: 0, code: 0, message: (e && e.message) || 'network_error' };
  }
}