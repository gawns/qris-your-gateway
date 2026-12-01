// Logika bersama Fase 2 - Fase 4: identitas athhj ID (#XXXX), /who, /help, /putusakses,
// kategorisasi /order & /keys, Cross-App OTP 4 huruf, dan /revoke admin.
import { PRODUCTS, rupiah } from './shop-config.js';
import { sha256Hex, randomHex } from './shop-crypto.js';
import { timingEqual } from './convert-crypto.js';
import { sendDm, wibShort, COLOR, notifyAdminRevoke } from './discord.js';
import { sendTelegramMessage, telegramBotUsername } from './telegram.js';
import { buildKeyFiles } from './invoice-msg.js';
import * as D from './checkout-db.js';

export const UNLINKED_MSG = 'Akun belum terhubung dengan athhj.my.id. Silakan lakukan autentikasi di website untuk mendapatkan athhj ID (#XXX).';
export const DUAL_LINK_REQUIRED_MSG = 'Akses ditolak. Fitur ini wajib akun tertaut ganda (Discord dan Telegram secara bersamaan). Silakan tautkan kedua platform di athhj.my.id terlebih dahulu.';
export const OTP_TTL_MS = 3 * 60 * 1000;
export const OTP_MAX_ATTEMPTS = 5;

const OTP_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

export const formatAthhjId = (id) => (id ? '#' + String(id).padStart(4, '0') : '#----');
export const isDualLinked = (account) => Boolean(account && account.discord_id && account.telegram_id);

export function orderDisplayTitle(o) {
  return D.itemsOf(o).map((i) => (PRODUCTS[i.p] ? PRODUCTS[i.p].title : i.p) + (i.qty > 1 ? ` x${i.qty}` : '')).join(' + ');
}

export function formatOrderCompact(order, { markdown = false } = {}) {
  const price = rupiah(order.pay_amount || order.amount);
  return markdown ? `\`${order.invoice_number}\` | **${price}**` : `• ${order.invoice_number} | ${price}`;
}

export function formatOrderPretty(order, { markdown = false } = {}) {
  const header = markdown ? `> **\`${order.invoice_number}\`**` : `> ${order.invoice_number}`;
  const items = D.itemsOf(order);
  const ts = wibShort(order.created_at);
  const canSplit = items.length === 1 || items.every((i) => Number.isFinite(Number(i.unit)) && Number(i.unit) > 0);
  if (canSplit) {
    const lines = items.map((it) => {
      const name = PRODUCTS[it.p] ? PRODUCTS[it.p].title : it.p;
      const lineTotal = items.length === 1 ? order.amount : Number(it.unit) * it.qty;
      return `- ${name} | ${it.qty} key | ${rupiah(lineTotal)} | ${ts}`;
    });
    return [header, ...lines].join('\n');
  }
  return [header, `- ${orderDisplayTitle(order)} | ${order.qty} key | ${rupiah(order.amount)} | ${ts}`].join('\n');
}

export function buildKeysTxtPayloads(order, keysOrEntries) {
  return buildKeyFiles(order, keysOrEntries);
}

export function buildKeysTxtPayload(order, keysOrEntries) {
  const files = buildKeysTxtPayloads(order, keysOrEntries);
  if (files[0]) return files[0];
  return {
    filename: `key-${order.invoice_number}.txt`,
    content: '',
    caption: `Invoice ${order.invoice_number} · ${orderDisplayTitle(order)} (0 key)`,
  };
}

export function formatWhoText(account) {
  if (!account || (!account.discord_id && !account.telegram_id)) {
    return UNLINKED_MSG;
  }
  const hasDc = Boolean(account.discord_id);
  const hasTg = Boolean(account.telegram_id);
  let linkedLine;
  if (hasDc && hasTg) linkedLine = 'Discord & Telegram';
  else if (hasTg) linkedLine = 'Telegram (Discord belum ditautkan)';
  else linkedLine = 'Discord (Telegram belum ditautkan)';

  return [
    `athhj ID: ${formatAthhjId(account.athhj_id)}`,
    `Linked: ${linkedLine}`,
    `Auth since: ${wibShort(account.auth_since || Date.now())}`,
  ].join('\n');
}

export function formatHelpText({ platform = 'telegram', env = null } = {}) {
  const botUser = telegramBotUsername(env);
  const adminLink = platform === 'discord'
    ? `[@${botUser}](<https://t.me/${botUser}>)`
    : `@${botUser} (https://t.me/${botUser})`;
  const lines = [
    'Panduan Perintah athhj.my.id',
    '',
    '• /who — Cek status athhj ID (#XXXX), platform tertaut, dan waktu Auth since',
  ];
  if (platform === 'telegram') {
    lines.push('• /order — Lihat riwayat transaksi & tombol Ambil Keys (OTP 4 huruf ke DM Discord)');
    lines.push('• /keys [invoice] — Daftar invoice 3 kategori & unduh file .txt keys (OTP 4 huruf ke DM Discord, tautan Telegram opsional)');
  } else {
    lines.push('• /order — Lihat riwayat transaksi (Berhasil, Pending, Gagal) & unduh file .txt keys langsung');
    lines.push('• /keys — Khusus di bot Telegram (opsional jika menautkan Telegram)');
  }
  lines.push('• /putusakses — Putuskan tautan sesi Discord & Telegram dari website athhj.my.id');
  lines.push('• /help — Tampilkan panduan ini');
  lines.push('');
  lines.push(`Admin Telegram: ${adminLink}`);
  return lines.join('\n');
}

export async function disconnectUserAccess({ account, triggeredBy, env, ctx }) {
  if (!account || (!account.discord_id && !account.telegram_id)) {
    return { ok: false, reason: 'not_linked' };
  }
  const athhjId = account.athhj_id;
  const discordId = account.discord_id;
  const telegramId = account.telegram_id;
  const now = Date.now();
  const botUser = telegramBotUsername(env);

  await D.unlinkAccountAll(athhjId, now);

  const alertText = [
    '⚠️ SECURITY ALERT: Sambungan akses athhj.my.id telah diputuskan.',
    `athhj ID: ${formatAthhjId(athhjId)}`,
    `Dipicu melalui: ${triggeredBy}`,
    `Waktu: ${wibShort(now)}`,
    '',
    'Sesi Discord & Telegram tidak lagi terhubung dengan akun website. Jika bukan kamu yang melakukan ini, silakan lakukan autentikasi ulang di https://athhj.my.id atau hubungi @' + botUser + '.',
  ].join('\n');

  const tasks = [];
  let notifiedTelegram = false;
  let notifiedDiscord = false;

  if (telegramId) {
    const p = sendTelegramMessage(env, telegramId, alertText).then((r) => { notifiedTelegram = Boolean(r && r.ok); });
    tasks.push(p);
  }
  if (discordId) {
    const p = sendDm(discordId, {
      embed: {
        title: 'Security Alert — Sambungan Akses Diputuskan',
        description: alertText,
        color: COLOR.warn,
      },
    }).then((r) => { notifiedDiscord = Boolean(r && r.ok); });
    tasks.push(p);
  }

  const allP = Promise.all(tasks).catch((e) => console.error('disconnect alert error:', e && e.message));
  if (ctx && ctx.waitUntil) ctx.waitUntil(allP);
  else await allP;

  return { ok: true, athhjId, alertText, notifiedDiscord, notifiedTelegram };
}

export function categorizeOrders(orders, now = Date.now()) {
  const berhasil = [];
  const pending = [];
  const gagal = [];
  for (const o of orders || []) {
    const eff = o.status === 'pending' && o.expires_at <= now ? 'expired' : o.status;
    if (eff === 'paid') berhasil.push(o);
    else if (eff === 'pending' || eff === 'verifying') pending.push(o);
    else gagal.push(o);
  }
  return { berhasil, pending, gagal };
}

export function generateOtpCode() {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < 4; i += 1) {
    out += OTP_ALPHABET[bytes[i] % OTP_ALPHABET.length];
  }
  return out;
}

// Mulai alur OTP 4 huruf lintas aplikasi:
// - channel === 'discord'  -> tombol ditekan di Discord, OTP dikirim ke DM Telegram user
// - channel === 'telegram' -> tombol ditekan di Telegram, OTP dikirim ke DM Discord user
export async function startCrossAppOtp({ account, invoice, channel, targetId, env, now = Date.now() }) {
  if (!account || (!account.discord_id && !account.telegram_id)) {
    return { ok: false, reason: 'not_linked', message: UNLINKED_MSG };
  }
  if (!isDualLinked(account)) {
    return { ok: false, reason: 'dual_required', message: DUAL_LINK_REQUIRED_MSG };
  }
  const inv = String(invoice || '').trim().toUpperCase();
  const order = await D.getOrderByInvoice(inv);
  if (!order || !(await D.isAccountOrderOwner(order, account))) {
    return { ok: false, reason: 'not_found', message: `Invoice ${inv} tidak ditemukan pada athhj ID ${formatAthhjId(account.athhj_id)}.` };
  }
  if (order.status !== 'paid') {
    return { ok: false, reason: 'unpaid', message: `Invoice ${order.invoice_number} belum lunas (status: ${order.status}).` };
  }
  if (order.deleted_at) {
    return { ok: false, reason: 'deleted', message: `Key untuk invoice ${order.invoice_number} sudah dihapus dari server.` };
  }
  const keys = ((await D.keysForOrders([order.id]))[order.id]) || [];
  if (!keys.length || keys.length < order.qty) {
    return { ok: false, reason: 'incomplete', message: `Key untuk ${order.invoice_number} belum lengkap (${keys.length}/${order.qty}).` };
  }

  const code = generateOtpCode();
  const codeHash = await sha256Hex(`${account.athhj_id}:${code}`);
  const challengeId = randomHex(10);
  const expiresAt = now + OTP_TTL_MS;

  await D.insertOtpChallenge({
    id: challengeId,
    athhjId: account.athhj_id,
    invoice: order.invoice_number,
    codeHash,
    channel,
    targetId: String(targetId),
    expiresAt,
    createdAt: now,
  });

  if (channel === 'discord') {
    const msg = [
      '🔐 Verifikasi OTP Ambil Keys (athhj.my.id)',
      `athhj ID: ${formatAthhjId(account.athhj_id)}`,
      `Invoice: ${order.invoice_number}`,
      `Kode OTP: ${code}`,
      '',
      'Masukkan 4 huruf kode OTP di atas ke bot Discord. Berlaku 3 menit.',
    ].join('\n');
    const sent = await sendTelegramMessage(env, account.telegram_id, msg);
    if (!sent.ok) {
      await D.consumeOtpChallenge(challengeId, now);
      return { ok: false, reason: 'dm_failed', message: 'Gagal mengirim OTP ke bot Telegram kamu. Pastikan kamu sudah memulai chat dengan bot Telegram.' };
    }
  } else {
    const sent = await sendDm(account.discord_id, {
      embed: {
        title: 'Verifikasi OTP Ambil Keys',
        description: `athhj ID: **${formatAthhjId(account.athhj_id)}**\nInvoice: \`${order.invoice_number}\`\nKode OTP: **\`${code}\`**\n\nBalas chat bot Telegram dengan 4 huruf kode OTP di atas untuk mengunduh file \`.txt\` keys. Berlaku **3 menit**.`,
        color: COLOR.info,
      },
    });
    if (!sent.ok) {
      await D.consumeOtpChallenge(challengeId, now);
      return { ok: false, reason: 'dm_failed', message: 'Gagal mengirim OTP ke DM Discord kamu. Pastikan DM bot Discord terbuka.' };
    }
  }

  return { ok: true, challengeId, invoice: order.invoice_number, expiresAt };
}

export async function verifyCrossAppOtp({ challengeId = null, channel, targetId, rawCode, now = Date.now() }) {
  const ch = challengeId
    ? await D.getOtpChallengeById(challengeId)
    : await D.getLatestActiveOtp(channel, String(targetId), now);

  if (!ch || ch.channel !== channel || String(ch.target_id) !== String(targetId)) {
    return { ok: false, reason: 'no_challenge', message: 'Tidak ada sesi OTP aktif. Tekan tombol "Ambil Keys" pada /order terlebih dahulu.' };
  }
  if (ch.used_at) {
    return { ok: false, reason: 'used', message: 'Sesi OTP ini sudah digunakan. Tekan tombol "Ambil Keys" lagi jika ingin mengunduh ulang.' };
  }
  if (ch.expires_at <= now) {
    return { ok: false, reason: 'expired', message: 'Kode OTP sudah kedaluwarsa (melebihi 3 menit). Silakan tekan tombol "Ambil Keys" lagi.' };
  }
  if (ch.attempts >= OTP_MAX_ATTEMPTS) {
    return { ok: false, reason: 'locked', message: 'Terlalu banyak percobaan OTP salah. Silakan tekan tombol "Ambil Keys" untuk membuat OTP baru.' };
  }

  const normalized = String(rawCode || '').trim().toUpperCase();
  if (!/^[A-Z]{4}$/.test(normalized)) {
    return { ok: false, reason: 'format', message: 'Format OTP harus 4 huruf (contoh: KMPQ).' };
  }

  const candidateHash = await sha256Hex(`${ch.athhj_id}:${normalized}`);
  if (!timingEqual(candidateHash, ch.code_hash)) {
    await D.incrementOtpAttempt(ch.id);
    const left = Math.max(0, OTP_MAX_ATTEMPTS - (ch.attempts + 1));
    return {
      ok: false,
      reason: left === 0 ? 'locked' : 'wrong',
      remaining: left,
      message: left > 0 ? `Kode OTP salah. Sisa percobaan: ${left}.` : 'Percobaan OTP habis. Silakan tekan "Ambil Keys" lagi.',
    };
  }

  const won = await D.consumeOtpChallenge(ch.id, now);
  if (!won) {
    return { ok: false, reason: 'used', message: 'Kode OTP sudah terpakai.' };
  }

  const order = await D.getOrderByInvoice(ch.invoice);
  if (!order || order.status !== 'paid' || order.deleted_at) {
    return { ok: false, reason: 'unavailable', message: 'Invoice tidak lagi tersedia untuk pengunduhan key.' };
  }
  const keyEntries = await D.keysByProductForOrder(order.id);
  const keys = keyEntries.map((x) => x.key);
  if (!keys.length) {
    return { ok: false, reason: 'empty', message: 'Key belum tersedia untuk invoice ini.' };
  }
  const files = buildKeysTxtPayloads(order, keyEntries);
  return { ok: true, order, keys, keyEntries, files, file: files[0] || buildKeysTxtPayload(order, keyEntries) };
}

export async function executeAdminRevoke({ target, replacementKey = null, platform, adminLabel, ctx }) {
  const cleanTarget = String(target || '').trim();
  const cleanReplace = replacementKey ? String(replacementKey).trim() : null;
  if (!cleanTarget) {
    return { ok: false, message: 'Target invoice atau key wajib diisi.' };
  }
  if (cleanReplace && (/\s/.test(cleanReplace) || cleanReplace.length < 8 || cleanReplace.length > 400)) {
    return { ok: false, message: 'Format key pengganti tidak valid (tanpa spasi, 8-400 karakter).' };
  }

  let order = null;
  let specificStockId = null;

  if (/^ATH-[A-Z0-9-]{4,64}$/i.test(cleanTarget)) {
    order = await D.getOrderByInvoice(cleanTarget.toUpperCase());
    if (!order) return { ok: false, message: `Invoice ${cleanTarget.toUpperCase()} tidak ditemukan.` };
  } else {
    const stockRow = await D.findStockByRawKey(cleanTarget);
    if (!stockRow) {
      return { ok: false, message: 'Target tidak ditemukan sebagai nomor invoice maupun key di database stok.' };
    }
    if (stockRow.status === 'revoked' || stockRow.status === 'purged') {
      return { ok: false, message: `Key ${stockRow.hint} sudah berstatus ${stockRow.status}.` };
    }
    if (stockRow.order_id && stockRow.status === 'sold') {
      order = await D.getOrderById(stockRow.order_id);
      specificStockId = stockRow.id;
    } else {
      const ok = await D.revokeUnassignedStock(stockRow.id);
      if (!ok) return { ok: false, message: `Key ${stockRow.hint} gagal dicabut.` };
      const pName = PRODUCTS[stockRow.product_id] ? PRODUCTS[stockRow.product_id].title : stockRow.product_id;
      const notif = notifyAdminRevoke({
        invoice: '-',
        athhjId: null,
        product: pName,
        revokedCount: 1,
        replacedCount: 0,
        revokedHints: stockRow.hint,
        replacedHints: '-',
        platform,
        adminLabel,
        status: 'Stok Belum Terjual Dicabut',
      });
      if (ctx && ctx.waitUntil) ctx.waitUntil(notif);
      else await notif;
      return { ok: true, message: `Key stok ${stockRow.hint} (${pName}) dicabut dari inventaris.` };
    }
  }

  if (!order) return { ok: false, message: 'Order terkait tidak ditemukan.' };
  const res = await D.revokeOrderKeysAndReplace({ order, specificStockId, replacementKey: cleanReplace });
  if (res.revokedCount === 0) {
    return { ok: false, message: `Tidak ada key aktif (sold) pada invoice ${order.invoice_number} untuk dicabut.` };
  }

  const athhjId = await D.resolveOrderAthhjId(order);
  const pName = D.itemsOf(order).map((i) => (PRODUCTS[i.p] ? PRODUCTS[i.p].title : i.p)).join(' + ');
  const statusLabel = res.duplicateReplacement
    ? 'Dicabut (Pengganti Duplikat)'
    : res.replacedCount >= res.revokedCount
      ? 'Dicabut & Diganti'
      : `Dicabut (${res.replacedCount}/${res.revokedCount} Diganti — Stok Kurang)`;

  const notif = notifyAdminRevoke({
    invoice: order.invoice_number,
    athhjId,
    product: pName,
    revokedCount: res.revokedCount,
    replacedCount: res.replacedCount,
    revokedHints: res.revokedHints.join(', '),
    replacedHints: res.replacedHints.length ? res.replacedHints.join(', ') : '-',
    platform,
    adminLabel,
    status: statusLabel,
  });
  if (ctx && ctx.waitUntil) ctx.waitUntil(notif);
  else await notif;

  const lines = [
    `Revoke selesai untuk invoice ${order.invoice_number} (${formatAthhjId(athhjId)})`,
    `• Produk: ${pName} (${rupiah(order.amount)})`,
    `• Dicabut: ${res.revokedCount} key (${res.revokedHints.join(', ')})`,
    `• Pengganti: ${res.replacedCount} key (${res.replacedHints.length ? res.replacedHints.join(', ') : 'tidak ada stok pengganti'})`,
  ];
  if (res.duplicateReplacement) {
    lines.push('• Catatan: key pengganti manual sudah ada di database (duplikat), key lama tetap dicabut.');
  }
  return { ok: true, message: lines.join('\n'), result: res, order, athhjId };
}

const ADMIN_INV_RE = /^[A-Z0-9-]{8,64}$/;

/**
 * Inspect any order/invoice for admin regardless of ownership or restriction state.
 */
export async function inspectOrderForAdmin(rawInvoice, now = Date.now()) {
  const inv = String(rawInvoice || '').trim().split(/\s+/)[0]?.toUpperCase() || '';
  if (!ADMIN_INV_RE.test(inv)) {
    return {
      ok: false,
      reason: 'invalid_format',
      message: 'Format nomor invoice tidak valid. Contoh: ATH-20261130042230-A1A6AC',
    };
  }
  const order = await D.getOrderByInvoice(inv);
  if (!order) {
    return { ok: false, reason: 'not_found', message: `Invoice ${inv} tidak ditemukan di database.` };
  }

  const athhjId = await D.resolveOrderAthhjId(order);
  const ownerAccount = athhjId ? await D.getAccountByAthhjId(athhjId).catch(() => null) : null;
  const effStatus = order.status === 'pending' && order.expires_at <= now ? 'expired' : order.status;
  const stockRows = await D.adminKeysForOrder(order.id);

  const soldRows = stockRows.filter((r) => r.status === 'sold');
  const reservedRows = stockRows.filter((r) => r.status === 'reserved');
  const revokedRows = stockRows.filter((r) => r.status === 'revoked');
  const purgedRows = stockRows.filter((r) => r.status === 'purged');
  const decryptErrors = stockRows.filter((r) => r.decrypt_error).length;

  const restRows = stockRows.filter((r) => r.status !== 'sold' && r.status !== 'reserved');
  const downloadableEntries = [...soldRows, ...reservedRows, ...restRows]
    .filter((r) => Boolean(r.key))
    .map((r) => ({ product_id: r.product_id, key: r.key }));
  const files = buildKeysTxtPayloads(order, downloadableEntries);

  const soldDownloadable = soldRows.filter((r) => r.key).length;
  const restrictions = [];
  if (!order.discord_id && !athhjId) restrictions.push('Guest (tanpa akun)');
  if (ownerAccount && ownerAccount.unlinked_at) restrictions.push('Akun pemilik sudah putus akses (unlinked)');
  if (order.discord_id && ownerAccount && !ownerAccount.discord_id) restrictions.push('Discord pemilik tidak tertaut');
  if (order.deleted_at) restrictions.push('Key dihapus pembeli (purged)');
  if (effStatus !== 'paid') restrictions.push(`Status order: ${effStatus}`);
  if (effStatus === 'paid' && soldDownloadable < order.qty) restrictions.push(`Key belum lengkap (${soldDownloadable}/${order.qty})`);
  if (revokedRows.length > 0) restrictions.push(`${revokedRows.length} key dicabut (revoked)`);
  if (decryptErrors > 0) restrictions.push(`${decryptErrors} key gagal dekripsi`);

  const hintSet = new Set();
  if (order.keys_note) {
    for (const part of String(order.keys_note).split(',')) {
      const h = part.trim();
      if (h) hintSet.add(h);
    }
  }
  for (const r of [...revokedRows, ...purgedRows]) {
    if (r.hint) hintSet.add(r.hint);
  }
  const hints = Array.from(hintSet);

  return {
    ok: true,
    order,
    effStatus,
    athhjId,
    ownerAccount,
    stockRows,
    downloadableEntries,
    files,
    counts: {
      sold: soldRows.length,
      reserved: reservedRows.length,
      revoked: revokedRows.length,
      purged: purgedRows.length,
      decryptErrors,
      downloadable: downloadableEntries.length,
    },
    restrictions,
    hints,
  };
}

function formatAdminOwnerSummary(info) {
  const { order, athhjId, ownerAccount } = info;
  const dcId = order.discord_id || ownerAccount?.discord_id || null;
  const tgId = ownerAccount?.telegram_id || null;
  const tgUser = ownerAccount?.telegram_username ? `@${ownerAccount.telegram_username.replace(/^@/, '')}` : null;
  return { dcId, tgId, tgUser, athhjLabel: athhjId ? formatAthhjId(athhjId) : 'Guest / Belum tertaut' };
}

function formatAdminItemsSummary(order) {
  const items = D.itemsOf(order);
  if (!items.length) return `${orderDisplayTitle(order)} (${order.qty} key)`;
  return items
    .map((it) => {
      const name = PRODUCTS[it.p] ? PRODUCTS[it.p].title : it.p;
      return `${name} × ${it.qty}`;
    })
    .join('\n');
}

function formatHintPreview(hints, limit = 15) {
  if (!hints.length) return '';
  const shown = hints.slice(0, limit).join(', ');
  return hints.length > limit ? `${shown} ... (+${hints.length - limit})` : shown;
}

/**
 * Plain-text admin order summary for Telegram (kept safely within 4096 chars).
 */
export function formatAdminOrderText(info) {
  const { order, effStatus, counts, restrictions, hints } = info;
  const owner = formatAdminOwnerSummary(info);
  const statusStr = effStatus !== order.status ? `${effStatus} (db: ${order.status})` : effStatus;
  const ownerParts = [owner.athhjLabel];
  if (owner.dcId) ownerParts.push(`Discord: ${owner.dcId}`);
  if (owner.tgId) ownerParts.push(`Telegram: ${owner.tgId}${owner.tgUser ? ` (${owner.tgUser})` : ''}`);

  const itemLines = D.itemsOf(order).map((it) => {
    const name = PRODUCTS[it.p] ? PRODUCTS[it.p].title : it.p;
    return `  • ${name} × ${it.qty}`;
  });

  const lines = [
    '🔎 Detail Order (Admin)',
    `Invoice: ${order.invoice_number}`,
    `Status: ${statusStr}`,
    `Pemilik: ${ownerParts.join(' · ')}`,
    'Produk:',
    ...(itemLines.length ? itemLines : [`  • ${orderDisplayTitle(order)} × ${order.qty}`]),
    `Nominal: ${rupiah(order.pay_amount || order.amount)} (${order.payment_method || 'QRIS'})`,
    `Keys: ${counts.downloadable}/${order.qty} siap unduh · Sold: ${counts.sold} | Reserved: ${counts.reserved} | Revoked: ${counts.revoked} | Purged: ${counts.purged}`,
    `Dibuat: ${wibShort(order.created_at)}`,
  ];
  if (order.paid_at) lines.push(`Dibayar: ${wibShort(order.paid_at)}`);
  if (order.deleted_at) lines.push(`Dihapus pembeli: ${wibShort(order.deleted_at)}`);
  if (restrictions.length) lines.push(`Restriksi: ${restrictions.join(' · ')}`);
  if (hints.length) lines.push(`Jejak Hint: ${formatHintPreview(hints)}`);
  return lines.join('\n').slice(0, 4096);
}

/**
 * Discord embed fields for admin order lookup (each field value capped <= 1000 chars).
 */
export function buildAdminOrderFields(info) {
  const { order, effStatus, counts, restrictions, hints } = info;
  const owner = formatAdminOwnerSummary(info);
  const statusStr = effStatus !== order.status ? `${effStatus} (db: ${order.status})` : effStatus;

  const ownerLines = [`athhj ID: **${owner.athhjLabel}**`];
  if (owner.dcId) ownerLines.push(`Discord: <@${owner.dcId}> (\`${owner.dcId}\`)`);
  if (owner.tgId) ownerLines.push(`Telegram: \`${owner.tgId}\`${owner.tgUser ? ` (${owner.tgUser})` : ''}`);

  const timeLines = [`Dibuat: ${wibShort(order.created_at)}`];
  if (order.paid_at) timeLines.push(`Dibayar: ${wibShort(order.paid_at)}`);
  if (order.deleted_at) timeLines.push(`Dihapus: ${wibShort(order.deleted_at)}`);

  const fields = [
    { name: 'Invoice', value: `\`${order.invoice_number}\``.slice(0, 1000), inline: true },
    { name: 'Status', value: statusStr.slice(0, 1000), inline: true },
    { name: 'Nominal & Metode', value: `${rupiah(order.pay_amount || order.amount)} · ${order.payment_method || 'QRIS'}`.slice(0, 1000), inline: true },
    { name: 'Pemilik', value: ownerLines.join('\n').slice(0, 1000), inline: false },
    { name: 'Isi Pembelian', value: formatAdminItemsSummary(order).slice(0, 1000), inline: false },
    {
      name: 'Inventory Keys',
      value: `Siap unduh: **${counts.downloadable}** / ${order.qty} qty\nSold: ${counts.sold} · Reserved: ${counts.reserved} · Revoked: ${counts.revoked} · Purged: ${counts.purged}`.slice(0, 1000),
      inline: false,
    },
    { name: 'Waktu', value: timeLines.join('\n').slice(0, 1000), inline: false },
  ];

  if (restrictions.length) {
    fields.push({ name: 'Restriksi', value: restrictions.map((r) => `• ${r}`).join('\n').slice(0, 1000), inline: false });
  }
  if (hints.length) {
    fields.push({ name: 'Jejak Hint', value: formatHintPreview(hints).slice(0, 1000), inline: false });
  }
  return fields;
}
