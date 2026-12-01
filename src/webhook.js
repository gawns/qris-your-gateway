// Webhook Telegram Bot (/webhook):
//   User:  /start [link_<token>], /who, /putusakses, /help, /order, /keys [invoice]
//          (Transaksi Berhasil pada /order dan /keys di Telegram memicu OTP 4 huruf ke DM Discord; setelah valid, .txt dikirim ke Telegram & Discord DM)
//   Admin: /input (teks atau file .txt) dan /revoke <invoice/key> [pengganti] — proteksi ketat String(chatId) === String(env.TELEGRAM_ADMIN_ID)
// Seluruh notifikasi sistem (bayar, /input, /revoke) dikirim eksklusif ke Discord Admin; bot Telegram fokus sebagai terminal perintah.
import { PRODUCT_IDS, MT_PRODUCT_IDS, PRODUCTS, MAX_QTY, LN_MARKUP_PCT, rupiah, lnPriceIdr, idrToUsd, formatUsd, MIN_USD_IDR_RATE, MAX_USD_IDR_RATE } from './lib/shop-config.js';
import { getPrice } from './lib/pricing.js';
import { timingEqual } from './lib/convert-crypto.js';
import { stCall } from './lib/st-client.js';
import { notifyAdminStockInput, notifyAdminGrosirConfig, sendDm } from './lib/discord.js';
import { buildInvoiceDm } from './lib/invoice-msg.js';
import {
  sendTelegramMessage,
  editTelegramMessage,
  sendTelegramDocument,
  answerTelegramCallback,
  downloadTelegramFile,
  isTelegramOwner,
  isTelegramAdmin,
  isTelegramStaff,
  syncTelegramCommands,
  miniAppUrl,
  telegramBotUsername,
} from './lib/telegram.js';
import {
  UNLINKED_MSG,
  DUAL_LINK_REQUIRED_MSG,
  formatAthhjId,
  isDualLinked,
  formatWhoText,
  formatHelpText,
  formatOrderPretty,
  formatOrderCompact,
  disconnectUserAccess,
  categorizeOrders,
  startCrossAppOtp,
  verifyCrossAppOtp,
  executeAdminRevoke,
  inspectOrderForAdmin,
  formatAdminOrderText,
} from './lib/athhj-sync.js';
import { confirmOrderManual } from './checkout.js';
import { isMtConfigured } from './lib/mastumbas-api.js';
import { syncMtProducts, syncMtSales, pushStockToMastumbas } from './lib/mastumbas-sync.js';
import * as D from './lib/checkout-db.js';

export { sendTelegramDocument, sendTelegramMessage };

const MAX_KEYS = 5000;
const INV_RE = /^[A-Z0-9-]{8,64}$/;
let commandsSynced = false;

const bg = (ctx, p) => {
  const q = Promise.resolve(p).catch((e) => console.error('tg bg error:', e && e.message));
  if (ctx && ctx.waitUntil) ctx.waitUntil(q);
  return q;
};

function parseCommand(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed.startsWith('/')) return null;
  const m = trimmed.match(/^\/([a-z0-9_]+)(?:@[a-z0-9_]+)?(?:\s+([\s\S]*))?$/i);
  if (!m) return null;
  return { cmd: m[1].toLowerCase(), rest: (m[2] || '').trim() };
}

function formatOrderBlock(o) {
  return formatOrderPretty(o, { markdown: false });
}

function isTelegramGroup(chat) {
  if (!chat) return false;
  if (chat.type === 'group' || chat.type === 'supergroup') return true;
  if (chat.type === 'private') return false;
  return Number(chat.id) < 0 || String(chat.id || '').startsWith('-');
}

const tgUserId = (obj, fallbackChatId) => (obj && obj.from && obj.from.id != null ? String(obj.from.id) : String(fallbackChatId));

function dmButtonMarkup(env, startParam = 'keys') {
  const bot = telegramBotUsername(env);
  return {
    reply_markup: {
      inline_keyboard: [[{ text: '📩 Buka DM Bot', url: `https://t.me/${bot}?start=${startParam}` }]],
    },
  };
}

const shopMiniAppMarkup = (env) => ({
  reply_markup: {
    inline_keyboard: [[{ text: '🛒 Buka Toko', web_app: { url: miniAppUrl(env) } }]],
  },
});

async function handleStart(env, ctx, chatId, from, rest, isGroup = false) {
  if (!commandsSynced) {
    commandsSynced = true;
    bg(ctx, syncTelegramCommands(env));
  }
  const userId = from && from.id != null ? String(from.id) : String(chatId);
  if (isGroup) {
    if (/^link_/i.test(String(rest || ''))) {
      await sendTelegramMessage(env, chatId, '🔒 Demi keamanan, lakukan penautan akun lewat DM bot, bukan di grup.', dmButtonMarkup(env, rest));
      return;
    }
    const acc = await D.getAccountByTelegram(userId);
    const intro = acc
      ? `Halo! Bot athhj.my.id siap digunakan di grup.\n\n${formatWhoText(acc)}\n\nUntuk mengambil keys, silakan lanjutkan lewat DM bot.`
      : `Halo! Bot athhj.my.id siap digunakan.\n\nKetik /help untuk panduan atau buka DM bot.`;
    await sendTelegramMessage(env, chatId, intro, dmButtonMarkup(env, 'start'));
    return;
  }
  const linkMatch = String(rest || '').match(/^link_([a-f0-9]{16,64})$/i);
  if (linkMatch) {
    const tokRow = await D.consumeTelegramLinkToken(linkMatch[1]);
    if (!tokRow) {
      await sendTelegramMessage(env, chatId, 'Token tautan tidak valid atau sudah kedaluwarsa. Silakan buat tautan baru dari website athhj.my.id.');
      return;
    }
    const buyer = await D.getBuyer(tokRow.buyer_hash);
    const dcId = buyer && (buyer.acc_discord_id || buyer.discord_id);
    if (!buyer || !dcId) {
      await sendTelegramMessage(env, chatId, 'Hubungkan Discord terlebih dahulu di athhj.my.id sebelum menautkan Telegram.');
      return;
    }
    const displayName = [from?.first_name, from?.last_name].filter(Boolean).join(' ').trim() || from?.username || 'Telegram User';
    const res = await D.linkTelegramAccount(tokRow.buyer_hash, userId, from?.username || null, displayName);
    if (!res.ok) {
      await sendTelegramMessage(env, chatId, 'Gagal menautkan Telegram: akun Telegram ini sudah terhubung dengan akun Discord lain. Putuskan tautan lama dengan /putusakses terlebih dahulu.');
      return;
    }
    await sendTelegramMessage(env, chatId, `✅ Telegram berhasil ditautkan ke athhj.my.id!\n\n${formatWhoText(res.account)}`, shopMiniAppMarkup(env));
    return;
  }

  const acc = await D.getAccountByTelegram(userId);
  if (acc) {
    await sendTelegramMessage(env, chatId, `Halo! Bot athhj.my.id siap digunakan.\n\n${formatWhoText(acc)}\n\nKetik /help untuk melihat daftar perintah.`, shopMiniAppMarkup(env));
  } else {
    await sendTelegramMessage(env, chatId, `Halo! Bot athhj.my.id siap digunakan.\n\n${UNLINKED_MSG}\n\nKetik /help untuk panduan.`, shopMiniAppMarkup(env));
  }
}

function buildTelegramOrderView(acc, orders, tab = 'paid') {
  const { berhasil, pending, gagal } = categorizeOrders(orders);
  const active = tab === 'pending' || tab === 'cancel' ? tab : 'paid';
  const meta = active === 'pending'
    ? { label: 'Pending', icon: '⏳', list: pending }
    : active === 'cancel'
      ? { label: 'Cancel', icon: '❌', list: gagal }
      : { label: 'Selesai', icon: '✅', list: berhasil };

  const lines = [
    `📦 Riwayat Transaksi (${formatAthhjId(acc.athhj_id)}) · ${meta.icon} ${meta.label} (${meta.list.length})`,
    '',
  ];
  if (meta.list.length) {
    lines.push(...meta.list.slice(0, 10).map((o) => formatOrderCompact(o, { markdown: false })));
  } else {
    lines.push('Belum ada transaksi pada kategori ini.');
  }

  const keyboard = [[
    { text: `${active === 'paid' ? '• ' : ''}✅ Selesai (${berhasil.length})`, callback_data: 'oh:paid' },
    { text: `${active === 'pending' ? '• ' : ''}⏳ Pending (${pending.length})`, callback_data: 'oh:pending' },
    { text: `${active === 'cancel' ? '• ' : ''}❌ Cancel (${gagal.length})`, callback_data: 'oh:cancel' },
  ]];

  if (active === 'paid') {
    for (const o of berhasil.filter((x) => !x.deleted_at).slice(0, 5)) {
      keyboard.push([{ text: `🔑 ${o.invoice_number}`, callback_data: `ak:${o.invoice_number}` }]);
    }
  }

  return { text: lines.join('\n'), extra: { reply_markup: { inline_keyboard: keyboard } } };
}

function isStrictTelegramOwner(env, chatId, fromId = null) {
  if (!isTelegramOwner(env, chatId)) return false;
  if (fromId != null && !isTelegramOwner(env, fromId)) return false;
  return true;
}

function isStrictTelegramStaff(env, chatId, fromId = null) {
  if (!isTelegramStaff(env, chatId)) return false;
  if (fromId != null && !isTelegramStaff(env, fromId)) return false;
  return true;
}

const isStrictTelegramAdmin = isStrictTelegramOwner;

async function sendAdminOrderFiles(env, chatId, info) {
  if (!info.files.length) {
    const parts = [`Tidak ada key mentah tersisa di database untuk invoice ${info.order.invoice_number}.`];
    if (info.counts.decryptErrors > 0) parts.push(`Catatan: ${info.counts.decryptErrors} key gagal didekripsi.`);
    if (info.hints.length) parts.push(`Jejak Hint: ${info.hints.slice(0, 15).join(', ')}`);
    await sendTelegramMessage(env, chatId, parts.join('\n'));
    return;
  }
  for (const f of info.files) {
    await sendTelegramDocument(env, chatId, f.filename || f.name, f.content || f.text, f.caption);
  }
}

async function handleAdminOrderInspect(env, chatId, rawInv, { autoDownload = false } = {}) {
  const info = await inspectOrderForAdmin(rawInv);
  if (!info.ok) {
    await sendTelegramMessage(env, chatId, info.message);
    return;
  }
  const extra = info.counts.downloadable > 0
    ? {
        reply_markup: {
          inline_keyboard: [[{
            text: `📥 Download All Keys (${info.counts.downloadable} key)`,
            callback_data: `adm_dl:${info.order.invoice_number}`,
          }]],
        },
      }
    : {};
  await sendTelegramMessage(env, chatId, formatAdminOrderText(info), extra);
  if (autoDownload) {
    await sendAdminOrderFiles(env, chatId, info);
  }
}

async function handleOrderCommand(env, chatId, rest = '', fromId = null, isGroup = false) {
  if (rest && isStrictTelegramOwner(env, chatId, fromId)) {
    await handleAdminOrderInspect(env, chatId, rest, { autoDownload: false });
    return;
  }
  const userId = fromId != null ? String(fromId) : String(chatId);
  const acc = await D.getAccountByTelegram(userId);
  if (!acc) {
    await sendTelegramMessage(env, chatId, UNLINKED_MSG);
    return;
  }
  const orders = await D.getOrdersByAthhjId(acc.athhj_id, acc.discord_id || null, null, 30);
  if (!orders.length) {
    await sendTelegramMessage(env, chatId, `athhj ID: ${formatAthhjId(acc.athhj_id)}\nBelum ada riwayat transaksi.`);
    return;
  }

  const view = buildTelegramOrderView(acc, orders, 'paid');
  if (isGroup) {
    const dmRes = await sendTelegramMessage(env, userId, view.text, view.extra);
    if (dmRes && dmRes.ok) {
      await sendTelegramMessage(env, chatId, '🔒 Demi privasi, riwayat order & tombol Ambil Keys telah dikirim ke DM bot. Cek DM kamu untuk melanjutkan (verifikasi OTP tetap dikirim ke DM Discord).');
    } else {
      await sendTelegramMessage(env, chatId, '🔒 Demi privasi, riwayat order & pengambilan keys hanya lewat DM bot. Mulai chat dengan bot terlebih dahulu lewat tombol di bawah.', dmButtonMarkup(env, 'order'));
    }
    return;
  }
  await sendTelegramMessage(env, chatId, view.text, view.extra);
}

// Mulai alur OTP 4 huruf ke DM Discord untuk invoice Berhasil yang diminta lewat /order maupun /keys di Telegram.
async function startTelegramOtpForInvoice(env, dmTargetChatId, acc, rawInv) {
  const inv = String(rawInv || '').trim().toUpperCase();
  if (!INV_RE.test(inv)) {
    const r = await sendTelegramMessage(env, dmTargetChatId, 'Format nomor invoice tidak valid. Contoh: /keys ATH-20261124053012-A1B2C3');
    return { ok: false, dmOk: Boolean(r && r.ok) };
  }
  const order = await D.getOrderByInvoice(inv);
  if (!order || !(await D.isAccountOrderOwner(order, acc))) {
    const r = await sendTelegramMessage(env, dmTargetChatId, `Invoice ${inv} tidak ditemukan pada athhj ID ${formatAthhjId(acc.athhj_id)}.`);
    return { ok: false, dmOk: Boolean(r && r.ok) };
  }
  const eff = order.status === 'pending' && order.expires_at <= Date.now() ? 'expired' : order.status;
  if (eff === 'pending' || eff === 'verifying') {
    const r = await sendTelegramMessage(env, dmTargetChatId, `Invoice ${order.invoice_number} masih berstatus Pending (menunggu pembayaran). Keys belum tersedia.`);
    return { ok: false, dmOk: Boolean(r && r.ok) };
  }
  if (eff !== 'paid') {
    const r = await sendTelegramMessage(env, dmTargetChatId, `Invoice ${order.invoice_number} berstatus Gagal (${eff}). Keys tidak tersedia.`);
    return { ok: false, dmOk: Boolean(r && r.ok) };
  }

  const res = await startCrossAppOtp({
    account: acc,
    invoice: order.invoice_number,
    channel: 'telegram',
    targetId: String(dmTargetChatId),
    env,
  });
  if (!res.ok) {
    const r = await sendTelegramMessage(env, dmTargetChatId, res.message);
    return { ok: false, dmOk: Boolean(r && r.ok) };
  }
  const r = await sendTelegramMessage(
    env,
    dmTargetChatId,
    `🔐 Kode OTP 4 huruf untuk invoice ${res.invoice} telah dikirim ke DM Discord kamu.\nBalas chat ini dengan 4 huruf kode OTP tersebut dalam 3 menit untuk menerima file .txt keys.`
  );
  return { ok: true, dmOk: Boolean(r && r.ok) };
}

function buildTelegramKeysListView(acc, orders) {
  const { berhasil, pending, gagal } = categorizeOrders(orders);
  const lines = [`🗝️ Daftar Invoice Keys (${formatAthhjId(acc.athhj_id)})`];

  lines.push('');
  lines.push(`✅ Berhasil — pilih invoice untuk verifikasi OTP & unduh .txt (${berhasil.length}):`);
  lines.push(...(berhasil.length ? berhasil.slice(0, 10).map(formatOrderBlock) : ['- Tidak ada']));

  lines.push('');
  lines.push(`⏳ Pending — keys belum tersedia (${pending.length}):`);
  lines.push(...(pending.length ? pending.slice(0, 5).map(formatOrderBlock) : ['- Tidak ada']));

  lines.push('');
  lines.push(`❌ Gagal — keys tidak tersedia (${gagal.length}):`);
  lines.push(...(gagal.length ? gagal.slice(0, 5).map(formatOrderBlock) : ['- Tidak ada']));

  lines.push('');
  lines.push('Klik tombol invoice Berhasil di bawah atau ketik /keys <kode_invoice> untuk menerima OTP 4 huruf di DM Discord.');

  const buttons = berhasil
    .filter((o) => !o.deleted_at)
    .slice(0, 10)
    .map((o) => ([{ text: `🔑 ${o.invoice_number} (${o.qty} key)`, callback_data: `dlk:${o.invoice_number}` }]));

  const extra = buttons.length ? { reply_markup: { inline_keyboard: buttons } } : {};
  return { text: lines.join('\n'), extra };
}

async function handleKeysCommand(env, chatId, rest, fromId = null, isGroup = false) {
  if (rest && isStrictTelegramOwner(env, chatId, fromId)) {
    await handleAdminOrderInspect(env, chatId, rest, { autoDownload: true });
    return;
  }
  const userId = fromId != null ? String(fromId) : String(chatId);
  const acc = await D.getAccountByTelegram(userId);
  if (!acc) {
    await sendTelegramMessage(env, chatId, UNLINKED_MSG);
    return;
  }
  if (!isDualLinked(acc)) {
    await sendTelegramMessage(env, chatId, DUAL_LINK_REQUIRED_MSG);
    return;
  }
  if (rest) {
    const res = await startTelegramOtpForInvoice(env, isGroup ? userId : chatId, acc, rest);
    if (isGroup) {
      if (res.dmOk) {
        await sendTelegramMessage(env, chatId, '🔒 Demi privasi, permintaan keys & verifikasi OTP 4 huruf dilanjutkan di DM bot kamu. Cek DM Discord untuk kode OTP lalu balas di DM bot Telegram.');
      } else {
        await sendTelegramMessage(env, chatId, '🔒 Demi privasi, pengambilan keys hanya lewat DM bot. Mulai chat dengan bot terlebih dahulu lewat tombol di bawah.', dmButtonMarkup(env, 'keys'));
      }
    }
    return;
  }

  const orders = await D.getOrdersByAthhjId(acc.athhj_id, acc.discord_id || null, null, 30);
  if (!orders.length) {
    await sendTelegramMessage(env, chatId, `athhj ID: ${formatAthhjId(acc.athhj_id)}\nBelum ada riwayat invoice.`);
    return;
  }
  const view = buildTelegramKeysListView(acc, orders);
  if (isGroup) {
    const dmRes = await sendTelegramMessage(env, userId, view.text, view.extra);
    if (dmRes && dmRes.ok) {
      await sendTelegramMessage(env, chatId, '🔒 Demi privasi, daftar invoice & tombol ambil keys telah dikirim ke DM bot. Cek DM kamu untuk melanjutkan verifikasi OTP lintas aplikasi.');
    } else {
      await sendTelegramMessage(env, chatId, '🔒 Demi privasi, pengambilan keys hanya lewat DM bot. Mulai chat dengan bot terlebih dahulu lewat tombol di bawah.', dmButtonMarkup(env, 'keys'));
    }
    return;
  }
  await sendTelegramMessage(env, chatId, view.text, view.extra);
}

async function handleAdminInput(env, ctx, chatId, message, rest, fromId = null) {
  if (!isStrictTelegramStaff(env, chatId, fromId)) {
    await sendTelegramMessage(env, chatId, 'Akses ditolak. Perintah /input hanya untuk Staff/Admin.');
    return;
  }

  let productId = '';
  let batchName = `tg-${new Date().toISOString().slice(0, 10)}`;
  let syncToMt = false;
  let rawLines = [];

  if (message.document && message.document.file_id) {
    const tokens = String(rest || '').trim().split(/\s+/).filter(Boolean);
    productId = String(tokens[0] || '').trim();
    const restToks = [];
    for (const tok of tokens.slice(1)) {
      if (/^sync:mt$/i.test(tok)) syncToMt = true;
      else restToks.push(tok);
    }
    if (restToks.length) batchName = restToks.join(' ').slice(0, 60);
    const dl = await downloadTelegramFile(env, message.document.file_id);
    if (!dl.ok) {
      await sendTelegramMessage(env, chatId, `Gagal mengunduh file lampiran (${dl.reason}).`);
      return;
    }
    rawLines = dl.text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } else {
    const tokens = String(rest || '').trim().split(/\s+/).filter(Boolean);
    productId = String(tokens[0] || '').trim();
    let idx = 1;
    while (tokens[idx]) {
      if (/^batch:/i.test(tokens[idx])) {
        const b = tokens[idx].slice(6).trim();
        if (b) batchName = b.slice(0, 60);
        idx += 1;
      } else if (/^sync:mt$/i.test(tokens[idx])) {
        syncToMt = true;
        idx += 1;
      } else {
        break;
      }
    }
    rawLines = tokens.slice(idx);
  }

  if (!MT_PRODUCT_IDS.includes(productId)) {
    await sendTelegramMessage(
      env,
      chatId,
      `Produk tidak dikenal atau bukan stok manual. Gunakan salah satu ID: ${MT_PRODUCT_IDS.join(', ')}\nContoh:\n/input chatgpt batch:b1 sk-xxxx sk-yyyy\n/input chatgpt sync:mt batch:b1 sk-xxxx (dorong ke MasTumbas + Vault D1)\natau kirim file .txt dengan caption: /input chatgpt b1`
    );
    return;
  }
  if (!rawLines.length) {
    await sendTelegramMessage(env, chatId, 'Sertakan minimal 1 key (via teks atau lampiran file .txt).');
    return;
  }
  if (rawLines.length > MAX_KEYS) {
    await sendTelegramMessage(env, chatId, `Maksimal ${MAX_KEYS} key per /input.`);
    return;
  }
  const badIdx = rawLines.findIndex((k) => /\s/.test(k) || k.length < 8 || k.length > 400);
  if (badIdx >= 0) {
    await sendTelegramMessage(env, chatId, `Baris/key ke-${badIdx + 1} tidak valid (tanpa spasi, 8-400 karakter). Tidak ada yang dimasukkan.`);
    return;
  }

  const unique = Array.from(new Set(rawLines));
  const dupInInput = rawLines.length - unique.length;
  const prodTitle = PRODUCTS[productId].title;

  if (syncToMt) {
    if (unique.length > 1000) {
      await sendTelegramMessage(env, chatId, 'Mode sync:mt dibatasi maks 1000 key per perintah agar aman untuk rate limit & Free plan.');
      return;
    }
    const pushRes = await pushStockToMastumbas({ productId, batchLabel: batchName, keys: unique });
    if (!pushRes.ok) {
      await sendTelegramMessage(env, chatId, `❌ Gagal push ke MasTumbas: ${pushRes.message || pushRes.reason}`);
      return;
    }
    const cMap = await D.combinedStockCounts();
    const cur = cMap[productId] || { web: 0, mtLive: 0, mtVault: 0, totalBuyable: 0 };
    const duplicates = (pushRes.duplicates || 0) + dupInInput;
    await sendTelegramMessage(
      env,
      chatId,
      [
        `✅ Stok MasTumbas + Vault D1 (${prodTitle}) · batch ${batchName}`,
        `• Masuk MasTumbas: ${pushRes.addedMt} (${pushRes.chunks} chunk)`,
        `• Tersimpan Vault D1: ${pushRes.insertedVault}`,
        `• Duplikat dilewati: ${duplicates}`,
        `• Stok gabungan siap beli: ${cur.totalBuyable} (Web: ${cur.web} · MT: ${cur.mtLive} · Vault: ${cur.mtVault})`,
      ].join('\n')
    );
    return;
  }

  const r = await D.addStock({ productId, batch: batchName, keys: unique });
  const filled = await D.fillShortOrders(productId);
  const left = (await D.stockCounts())[productId] || 0;
  const duplicates = r.duplicates + dupInInput;

  bg(ctx, notifyAdminStockInput({
    product: prodTitle,
    batch: batchName,
    inserted: r.inserted,
    duplicates,
    remaining: left,
    filled,
    platform: 'Telegram',
    adminLabel: `Telegram (${chatId})`,
  }));

  const summary = [
    `✅ Stok ${prodTitle} · batch ${batchName}`,
    `• Masuk: ${r.inserted}`,
    `• Duplikat dilewati: ${duplicates}`,
    `• Sisa stok: ${left}`,
  ];
  if (filled) summary.push(`• Order kurang key dilengkapi: ${filled} key`);
  await sendTelegramMessage(env, chatId, summary.join('\n'));
}

async function handleAdminCekOrder(env, chatId, rest, fromId = null) {
  if (!isStrictTelegramOwner(env, chatId, fromId)) {
    await sendTelegramMessage(env, chatId, 'Akses ditolak. Perintah /cekorder hanya untuk Owner.');
    return;
  }
  if (!rest) {
    await sendTelegramMessage(env, chatId, 'Format: /cekorder <kode_invoice>\nContoh: /cekorder ATH-20261130042230-A1A6AC');
    return;
  }
  await handleAdminOrderInspect(env, chatId, rest, { autoDownload: false });
}

async function handleAdminRevoke(env, ctx, chatId, rest, fromId = null) {
  if (!isStrictTelegramOwner(env, chatId, fromId)) {
    await sendTelegramMessage(env, chatId, 'Akses ditolak. Perintah /revoke hanya untuk Owner.');
    return;
  }
  const parts = String(rest || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) {
    await sendTelegramMessage(env, chatId, 'Format: /revoke <nomor_invoice / kupon SOTO / key sk-st-> [key_pengganti_opsional]');
    return;
  }
  const target = parts[0];
  const replacementKey = parts[1] || null;
  if (/^(?:SOTO[A-Z0-9-]{4,}|sk-st-[A-Za-z0-9]{10,})$/i.test(target)) {
    const r = await stCall('/internal/admin', {
      action: 'revoke',
      role: 'owner',
      actor: 'tg:' + chatId,
      target,
    });
    if (!r.ok) {
      await sendTelegramMessage(env, chatId, (r.data && r.data.message) || `Gagal memanggil ST Gateway (${r.reason || 'error'}).`);
      return;
    }
    await sendTelegramMessage(env, chatId, (r.data && (r.data.content || r.data.message)) || 'Revoke ST selesai.');
    return;
  }

  let stKeysToRevoke = [];
  if (/^ATH-[A-Z0-9-]{4,64}$/i.test(target)) {
    const ord = await D.getOrderByInvoice(target.toUpperCase()).catch(() => null);
    if (ord && D.itemsOf(ord).some((i) => PRODUCTS[i.p]?.isStToken && !i.recharge)) {
      const entries = await D.keysByProductForOrder(ord.id).catch(() => []);
      stKeysToRevoke = entries
        .filter((e) => PRODUCTS[e.product_id]?.isStToken && /^sk-st-/i.test(e.key || ''))
        .map((e) => e.key);
    }
  }

  const res = await executeAdminRevoke({
    target,
    replacementKey,
    platform: 'Telegram',
    adminLabel: `Telegram Owner (${chatId})`,
    ctx,
  });
  let outMsg = res.message;
  if (stKeysToRevoke.length) {
    const results = [];
    for (const sk of stKeysToRevoke) {
      const r = await stCall('/internal/admin', { action: 'revoke', role: 'owner', actor: 'tg:' + chatId, target: sk });
      results.push(r.ok ? `${sk.slice(0, 12)}... dicabut di gateway` : `${sk.slice(0, 12)}... gagal di gateway`);
    }
    outMsg += '\n' + results.join('\n');
  }
  await sendTelegramMessage(env, chatId, outMsg);
}

function buildConfirmStep2(order) {
  const amt = rupiah(order.pay_amount || order.amount);
  const eff = order.status === 'pending' && order.expires_at <= Date.now() ? 'expired' : order.status;
  const text = [
    '⚠️ Konfirmasi Pelunasan (Confirm 2x)',
    '',
    `Nominal: ${amt}`,
    `Invoice: ${order.invoice_number}`,
    `Produk: ${formatOrderBlock(order).split('\n').slice(1).join(' / ') || `${order.qty} key`}`,
    `Status: ${eff}`,
    '',
    'Klik tombol Confirm lagi untuk melunaskan & mengirim key sekarang:',
  ].join('\n');
  return {
    text,
    extra: {
      reply_markup: {
        inline_keyboard: [
          [{ text: `✅ Confirm Lagi · ${amt} (${order.invoice_number})`, callback_data: `cf2:${order.invoice_number}` }],
          [{ text: '❌ Batal', callback_data: `cfx:${order.invoice_number}` }],
        ],
      },
    },
  };
}

async function handleAdminConfirm(env, ctx, chatId, rest, fromId = null) {
  if (!isStrictTelegramOwner(env, chatId, fromId)) {
    await sendTelegramMessage(env, chatId, 'Akses ditolak. Perintah /confirm hanya untuk Owner.');
    return;
  }
  if (!commandsSynced) {
    commandsSynced = true;
    bg(ctx, syncTelegramCommands(env));
  }
  const inv = String(rest || '').trim().split(/\s+/)[0]?.toUpperCase() || '';
  if (inv) {
    if (!INV_RE.test(inv)) {
      await sendTelegramMessage(env, chatId, 'Format nomor invoice tidak valid. Ketik /confirm tanpa parameter untuk memilih dari daftar.');
      return;
    }
    const order = await D.getOrderByInvoice(inv);
    if (!order) {
      await sendTelegramMessage(env, chatId, `Invoice ${inv} tidak ditemukan.`);
      return;
    }
    if (order.status === 'paid') {
      await sendTelegramMessage(env, chatId, `Invoice ${order.invoice_number} sudah berstatus Lunas (paid).`);
      return;
    }
    const step2 = buildConfirmStep2(order);
    await sendTelegramMessage(env, chatId, step2.text, step2.extra);
    return;
  }

  await D.releaseExpired().catch(() => {});
  const rows = await D.listConfirmableOrders(10);
  if (!rows.length) {
    await sendTelegramMessage(env, chatId, 'Tidak ada pembayaran pending saat ini.');
    return;
  }

  const lines = [
    '🧾 Daftar Pembayaran Pending',
    'Pilih pembayaran di bawah untuk masuk ke konfirmasi ke-2:',
    '',
  ];
  const buttons = [];
  for (const o of rows) {
    const amt = rupiah(o.pay_amount || o.amount);
    lines.push(`• ${amt} | ${o.invoice_number}`);
    buttons.push([{
      text: `⏳ ${amt} · ${o.invoice_number}`,
      callback_data: `cf1:${o.invoice_number}`,
    }]);
  }
  await sendTelegramMessage(env, chatId, lines.join('\n'), {
    reply_markup: { inline_keyboard: buttons },
  });
}

function parseRateInput(raw) {
  let s = String(raw || '').trim().toLowerCase().replace(/^rp\s*/i, '').replace(/\s+/g, '');
  if (!s) return NaN;
  if (s.endsWith('k')) {
    const numPart = s.slice(0, -1).replace(',', '.');
    if (!/^\d+(?:\.\d+)?$/.test(numPart)) return NaN;
    return Math.round(Number(numPart) * 1000);
  }
  if (/^\d{1,3}(?:\.\d{3})+$/.test(s) || /^\d{1,3}(?:,\d{3})+$/.test(s)) {
    s = s.replace(/[.,]/g, '');
  }
  if (!/^\d+$/.test(s)) return NaN;
  return Number(s);
}

async function formatLnPriceLines(rate) {
  const prices = await Promise.all(PRODUCT_IDS.map((pid) => getPrice(pid)));
  return PRODUCT_IDS.map((pid, idx) => {
    const p = PRODUCTS[pid];
    const pr = prices[idx];
    if (!pr || !pr.ok) return `• ${p.title}: harga Indo belum tersedia`;
    const lnIdr = lnPriceIdr(pr.unit);
    const usd = idrToUsd(lnIdr, rate);
    return `• ${p.title}: ${rupiah(pr.unit)} → ${rupiah(lnIdr)} (+${LN_MARKUP_PCT}%) ≈ ${formatUsd(usd)}`;
  });
}

async function handleAdminConfig(env, chatId, rest, fromId = null) {
  if (!isStrictTelegramStaff(env, chatId, fromId)) {
    await sendTelegramMessage(env, chatId, 'Akses ditolak. Perintah /config hanya untuk Staff/Admin.');
    return;
  }
  const trimmed = String(rest || '').trim();
  if (!trimmed) {
    const cur = await D.getUsdIdrRate();
    const lines = [
      '⚙️ Konfigurasi Pembayaran LN (USD → IDR)',
      `Kurs aktif: ${rupiah(cur)} / $1`,
      `Markup LN: +${LN_MARKUP_PCT}% dari harga Indo`,
      '',
      'Daftar harga LN saat ini:',
      ...(await formatLnPriceLines(cur)),
      '',
      'Ubah kurs: /config harga 17000 (atau /config harga 17k)',
    ];
    await sendTelegramMessage(env, chatId, lines.join('\n'));
    return;
  }

  const m = trimmed.match(/^:?harga:?\s+(.+)$/i);
  if (!m) {
    await sendTelegramMessage(env, chatId, 'Format: /config harga <angka>\nContoh: /config harga 17000');
    return;
  }

  const parsed = parseRateInput(m[1]);
  if (!Number.isFinite(parsed) || parsed < MIN_USD_IDR_RATE || parsed > MAX_USD_IDR_RATE) {
    await sendTelegramMessage(
      env,
      chatId,
      `Nilai kurs tidak valid. Masukkan angka antara ${rupiah(MIN_USD_IDR_RATE)} sampai ${rupiah(MAX_USD_IDR_RATE)}.\nContoh: /config harga 17000`
    );
    return;
  }

  const oldRate = await D.getUsdIdrRate();
  const newRate = await D.setUsdIdrRate(parsed);
  const lines = [
    '✅ Kurs pembayaran LN berhasil diperbarui',
    `Kurs: ${rupiah(oldRate)} → ${rupiah(newRate)} / $1`,
    `Markup LN: +${LN_MARKUP_PCT}% dari harga Indo`,
    '',
    'Harga LN terbaru:',
    ...(await formatLnPriceLines(newRate)),
  ];
  await sendTelegramMessage(env, chatId, lines.join('\n'));
}

const stripColons = (s) => String(s || '').trim().replace(/^:+|:+$/g, '').trim();

function parsePriceInput(raw) {
  let s = stripColons(raw).toLowerCase().replace(/^rp\s*/i, '').replace(/\s+/g, '');
  if (!s) return NaN;
  if (s.endsWith('k')) {
    const numPart = s.slice(0, -1).replace(',', '.');
    if (!/^\d+(?:\.\d+)?$/.test(numPart)) return NaN;
    return Math.round(Number(numPart) * 1000);
  }
  if (/^\d{1,3}(?:\.\d{3})+$/.test(s) || /^\d{1,3}(?:,\d{3})+$/.test(s)) {
    s = s.replace(/[.,]/g, '');
  }
  if (!/^\d+$/.test(s)) return NaN;
  return Number(s);
}

function formatGrosirRulesLines(rules) {
  const entries = PRODUCT_IDS.filter((pid) => Array.isArray(rules[pid]) && rules[pid].length > 0);
  if (!entries.length) return ['• Belum ada aturan grosir aktif.'];
  return entries.map((pid) => {
    const tStr = rules[pid].map((t) => `≥${t.min_qty} key: ${rupiah(t.price)}`).join(' · ');
    return `• ${PRODUCTS[pid].title} (${pid}): ${tStr}`;
  });
}

async function handleAdminGrosir(env, ctx, chatId, rest, fromId = null) {
  if (!isStrictTelegramStaff(env, chatId, fromId)) {
    await sendTelegramMessage(env, chatId, 'Akses ditolak. Perintah /grosir hanya untuk Staff/Admin.');
    return;
  }
  const trimmed = String(rest || '').trim();
  const usage = [
    'Format:',
    '• /grosir <produk> minbeli:<qty> harga:<angka>',
    '  Contoh: /grosir chatgpt minbeli:10 harga:15000',
    '• /grosir off <produk> [minbeli]',
    `Produk valid: ${PRODUCT_IDS.join(', ')}`,
  ].join('\n');

  if (!trimmed) {
    const rules = await D.getGrosirRules();
    const lines = [
      '🏷️ Konfigurasi Mode Grosir',
      '',
      ...formatGrosirRulesLines(rules),
      '',
      usage,
    ];
    await sendTelegramMessage(env, chatId, lines.join('\n'));
    return;
  }

  // Normalize "minbeli: 10" -> "minbeli:10" and "harga: 15000" -> "harga:15000"
  const normalized = trimmed.replace(/\b(minbeli|harga)\s*:\s*/gi, (_, k) => k.toLowerCase() + ':');
  const tokens = normalized.split(/\s+/).filter(Boolean);
  const first = stripColons(tokens[0]).toLowerCase();

  // Disable / delete forms:
  //   /grosir off <produk> [minbeli]
  //   /grosir hapus <produk> [minbeli]
  //   /grosir <produk> off [minbeli]
  //   /grosir <produk> hapus [minbeli]
  const isPrefixOff = first === 'off' || first === 'hapus';
  const second = tokens[1] ? stripColons(tokens[1]).toLowerCase() : '';
  const isSuffixOff = !isPrefixOff && (second === 'off' || second === 'hapus');
  if (isPrefixOff || isSuffixOff) {
    const targetPid = isPrefixOff ? second : first;
    if (!targetPid || (targetPid !== 'all' && !PRODUCTS[targetPid])) {
      await sendTelegramMessage(env, chatId, `Produk tidak dikenal. Gunakan "all" atau salah satu dari: ${PRODUCT_IDS.join(', ')}`);
      return;
    }
    let minQty = null;
    if (tokens[2]) {
      const mRaw = stripColons(tokens[2]).replace(/^minbeli:/i, '');
      const mq = Number(mRaw);
      if (!Number.isInteger(mq) || mq < 2) {
        await sendTelegramMessage(env, chatId, 'Parameter minbeli untuk hapus harus bilangan bulat >= 2.');
        return;
      }
      minQty = mq;
    }
    const res = await D.deleteGrosirRule(targetPid, minQty);
    if (!res.removedCount) {
      await sendTelegramMessage(env, chatId, `Tidak ada aturan grosir aktif untuk ${targetPid === 'all' ? 'produk mana pun' : targetPid}.`);
      return;
    }
    const prodTitle = targetPid === 'all' ? 'Semua Produk' : PRODUCTS[targetPid].title;
    bg(ctx, notifyAdminGrosirConfig({
      action: 'off',
      product: prodTitle,
      productId: targetPid,
      minQty,
      tiers: res.tiers,
      platform: 'Telegram',
      adminLabel: `Telegram (${chatId})`,
    }));
    const msg = targetPid === 'all'
      ? `✅ Semua aturan grosir (${res.removedCount} tier) telah dinonaktifkan.`
      : `✅ Mode grosir ${prodTitle} (${targetPid})${minQty ? ` untuk ≥${minQty} key` : ''} dinonaktifkan.\nTier tersisa: ${res.tiers.length ? res.tiers.map((t) => `≥${t.min_qty} key: ${rupiah(t.price)}`).join(' · ') : 'Tidak ada'}`;
    await sendTelegramMessage(env, chatId, msg);
    return;
  }

  const productId = first;
  if (!PRODUCTS[productId]) {
    await sendTelegramMessage(env, chatId, `Produk "${productId}" tidak dikenal.\n\n${usage}`);
    return;
  }

  if (tokens.length === 1) {
    const rules = await D.getGrosirRules();
    const tiers = rules[productId] || [];
    const tStr = tiers.length
      ? tiers.map((t) => `• ≥${t.min_qty} key → ${rupiah(t.price)} / key`).join('\n')
      : '• Belum ada tier grosir aktif.';
    await sendTelegramMessage(env, chatId, `🏷️ Grosir ${PRODUCTS[productId].title} (${productId})\n\n${tStr}\n\n${usage}`);
    return;
  }

  let minRaw = null;
  let priceRaw = null;
  const positional = [];
  for (const tok of tokens.slice(1)) {
    const low = tok.toLowerCase();
    if (low.startsWith('minbeli:')) minRaw = tok.slice(8);
    else if (low.startsWith('harga:')) priceRaw = tok.slice(6);
    else positional.push(tok);
  }
  if (minRaw == null && positional[0]) minRaw = positional[0];
  if (priceRaw == null && positional[1]) priceRaw = positional[1];

  if (minRaw == null || priceRaw == null) {
    await sendTelegramMessage(env, chatId, `Parameter minbeli dan harga wajib diisi.\n\n${usage}`);
    return;
  }

  const minClean = stripColons(minRaw);
  const minQty = /^\d+$/.test(minClean) ? Number(minClean) : NaN;
  if (!Number.isInteger(minQty) || minQty < 2 || minQty > MAX_QTY) {
    await sendTelegramMessage(env, chatId, `Nilai minbeli tidak valid. Harus bilangan bulat antara 2 dan ${MAX_QTY}.\nContoh: /grosir ${productId} minbeli:10 harga:15000`);
    return;
  }

  const price = parsePriceInput(priceRaw);
  if (!Number.isFinite(price) || price < 1) {
    await sendTelegramMessage(env, chatId, `Nilai harga grosir tidak valid. Masukkan angka >= 1.\nContoh: /grosir ${productId} minbeli:${minQty} harga:15000`);
    return;
  }

  const res = await D.setGrosirRule(productId, minQty, price);
  const prodTitle = PRODUCTS[productId].title;
  bg(ctx, notifyAdminGrosirConfig({
    action: 'set',
    product: prodTitle,
    productId,
    minQty,
    price,
    previousPrice: res.previousPrice,
    tiers: res.tiers,
    platform: 'Telegram',
    adminLabel: `Telegram (${chatId})`,
  }));

  const lines = [
    `✅ Mode Grosir ${prodTitle} (${productId}) diperbarui`,
    `• Min. beli: ≥${minQty} key`,
    `• Harga grosir: ${res.previousPrice ? `${rupiah(res.previousPrice)} → ` : ''}${rupiah(price)} / key`,
    `• Tier aktif: ${res.tiers.map((t) => `≥${t.min_qty}: ${rupiah(t.price)}`).join(' · ')}`,
  ];
  await sendTelegramMessage(env, chatId, lines.join('\n'));
}

async function handleAdminSyncMt(env, chatId, rest, fromId = null) {
  if (!isStrictTelegramStaff(env, chatId, fromId)) {
    await sendTelegramMessage(env, chatId, 'Akses ditolak. Perintah /syncmt hanya untuk Staff/Admin.');
    return;
  }
  if (!isMtConfigured()) {
    await sendTelegramMessage(env, chatId, '⚠️ MASTUMBAS_API_KEY belum dikonfigurasi di Worker Secrets.');
    return;
  }
  const arg = String(rest || '').trim().toLowerCase();
  const forceFull = arg === 'full';
  const forceRecount = arg === 'recount' || forceFull;

  const [prodRes, salesRes] = await Promise.all([
    syncMtProducts(),
    syncMtSales({ maxPages: 10, forceFull }),
  ]);
  if (forceRecount) {
    await D.recountAllMtVaultUsable().catch(() => {});
  }
  const [totalSales, combined] = await Promise.all([
    D.countMtSales(),
    D.combinedStockCounts(),
  ]);

  const lines = [
    `🔄 Sinkronisasi MasTumbas (${forceFull ? 'Full Backfill' : (salesRes.mode || 'sync')})`,
    `• Produk terpetakan: ${prodRes.ok ? prodRes.synced : `gagal (${prodRes.reason})`}`,
    `• Penjualan disinkron: ${salesRes.ok ? `+${salesRes.upserted} item (${salesRes.pages} hal)` : `gagal (${salesRes.reason})`}`,
    `• Total history di D1: ${totalSales}${salesRes.totalReported != null ? ` / ${salesRes.totalReported}` : ''}`,
    `• Backfill selesai: ${salesRes.backfillDone ? 'Ya ✅' : `Belum (offset berikutnya: ${salesRes.nextOffset}, jalankan /syncmt lagi)`}`,
    '',
    'Stok (Web | MT Live | Vault | Siap Beli):',
  ];
  let needsVaultImport = false;
  for (const pid of MT_PRODUCT_IDS) {
    const c = combined[pid] || { web: 0, mtLive: 0, mtVault: 0, totalBuyable: 0 };
    if (c.mtLive > 0 && c.mtVault === 0) needsVaultImport = true;
    lines.push(`• ${pid}: ${c.web} | ${c.mtLive} | ${c.mtVault} → ${c.totalBuyable}`);
  }
  if (needsVaultImport) {
    lines.push('', '💡 Vault masih 0: ekspor .txt ("Tersedia saja") dari dashboard MasTumbas lalu jalankan scripts/import-mt-vault.mjs --remote agar stok MT ikut masuk ke Siap Beli.');
  }
  await sendTelegramMessage(env, chatId, lines.join('\n'));
}

async function handleAdminGenerate(env, chatId, rest, fromId = null) {
  if (!isStrictTelegramStaff(env, chatId, fromId)) {
    await sendTelegramMessage(env, chatId, 'Akses ditolak. Perintah /generate hanya untuk Owner/Admin.');
    return;
  }
  const role = isStrictTelegramOwner(env, chatId, fromId) ? 'owner' : 'admin';
  const parts = String(rest || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) {
    const limitNote = role === 'owner'
      ? 'Owner: tanpa batas token (maks 10B/kupon) & RPM maks 300.'
      : 'Admin: bebas token, maks total 50M token/hari (melebihi batas terkena cooldown 24 jam).';
    await sendTelegramMessage(
      env,
      chatId,
      [
        '🎟️ Generate Kupon Token ST',
        'Format: /generate <paket> [jumlah=1] [rpm=20]',
        'Paket: bebas 1m, 2m, 3m, 4m ... maks 10b',
        'RPM: 1 sampai 300 (default 20)',
        'Contoh: /generate 4m 2 60',
        limitNote,
      ].join('\n')
    );
    return;
  }
  const tier = parts[0];
  const qty = parts[1] ? parseInt(parts[1], 10) : 1;
  const rpm = parts[2] ? parseInt(parts[2], 10) : 20;
  if (!Number.isInteger(qty) || qty < 1 || qty > 500) {
    await sendTelegramMessage(env, chatId, 'Jumlah kupon harus bilangan bulat 1 sampai 500.');
    return;
  }
  if (!Number.isInteger(rpm) || rpm < 1 || rpm > 300) {
    await sendTelegramMessage(env, chatId, 'RPM harus bilangan bulat 1 sampai 300 (default 20).');
    return;
  }
  const r = await stCall('/internal/admin', {
    action: 'generate',
    role,
    actor: 'tg:' + chatId,
    tier,
    qty,
    rpm,
  });
  if (!r.ok || !r.data || !r.data.ok) {
    await sendTelegramMessage(env, chatId, (r.data && r.data.message) || `Gagal generate kupon (${r.reason || 'error'}).`);
    return;
  }
  const d = r.data;
  const quotaLine = d.admin_quota && Number.isFinite(d.admin_quota.remaining)
    ? `\nSisa kuota Admin: ${Math.floor(d.admin_quota.remaining / 1_000_000)}M / 50M hari ini`
    : '';
  const header = `✅ ${d.codes.length} kupon ${d.label} (${d.rpm} RPM) · Batch ${d.batch}\nRedeem sebelum ${d.redeem_before_wib}${quotaLine}`;
  if (d.codes.length <= 20) {
    await sendTelegramMessage(env, chatId, header + '\n\n' + d.codes.join('\n'));
  } else {
    await sendTelegramMessage(env, chatId, header + '\nFile .txt dikirim di bawah.');
    await sendTelegramDocument(env, chatId, `kupon-${d.batch}.txt`, d.codes.join('\n') + '\n', `Batch ${d.batch} (${d.codes.length} kupon)`);
  }
}

async function handleAdminStok(env, chatId, fromId = null) {
  if (!isStrictTelegramStaff(env, chatId, fromId)) {
    await sendTelegramMessage(env, chatId, 'Akses ditolak. Perintah /stok hanya untuk Owner/Admin.');
    return;
  }
  const role = isStrictTelegramOwner(env, chatId, fromId) ? 'owner' : 'admin';
  const r = await stCall('/internal/admin', { action: 'stok', role, actor: 'tg:' + chatId });
  if (!r.ok || !r.data || !r.data.ok) {
    await sendTelegramMessage(env, chatId, (r.data && r.data.message) || 'Gagal mengambil stok kupon ST.');
    return;
  }
  const rows = r.data.rows || [];
  const lines = [`📊 Ringkasan ST Token (Key aktif: ${r.data.active_keys ?? 0})`, ''];
  if (!rows.length) {
    lines.push('Belum ada kupon.');
  } else {
    for (const row of rows) {
      lines.push(`• ${row.label}: tersedia ${row.unused} | dipakai ${row.used} | exp ${row.expired} | dicabut ${row.revoked}`);
    }
  }
  await sendTelegramMessage(env, chatId, lines.join('\n'));
}

async function handleAdminList(env, chatId, rest, fromId = null) {
  if (!isStrictTelegramStaff(env, chatId, fromId)) {
    await sendTelegramMessage(env, chatId, 'Akses ditolak. Perintah /list hanya untuk Owner/Admin.');
    return;
  }
  const role = isStrictTelegramOwner(env, chatId, fromId) ? 'owner' : 'admin';
  const parts = String(rest || '').trim().split(/\s+/).filter(Boolean);
  const arg = parts[0] || '';
  const payload = { action: 'list', role, actor: 'tg:' + chatId };
  if (/^\d{8}-[A-Z0-9]{4,}$/i.test(arg)) payload.batch = arg.toUpperCase();
  else if (/^(unused|used|expired|revoked)$/i.test(arg)) payload.status = arg.toLowerCase();
  else if (arg) payload.kode = arg;
  const r = await stCall('/internal/admin', payload);
  if (!r.ok || !r.data || !r.data.ok) {
    await sendTelegramMessage(env, chatId, (r.data && r.data.message) || 'Gagal mengambil daftar kupon.');
    return;
  }
  await sendTelegramMessage(env, chatId, String(r.data.content || 'Kosong.').replace(/\*\*/g, ''));
  if (r.data.file && r.data.file.content) {
    await sendTelegramDocument(env, chatId, r.data.file.name || 'kupon.txt', r.data.file.content, 'Daftar kupon ST');
  }
}

async function handleAdminLookup(env, chatId, rest, fromId = null) {
  if (!isStrictTelegramStaff(env, chatId, fromId)) {
    await sendTelegramMessage(env, chatId, 'Akses ditolak. Perintah /lookup hanya untuk Owner/Admin.');
    return;
  }
  const target = String(rest || '').trim().split(/\s+/)[0] || '';
  if (!target) {
    await sendTelegramMessage(env, chatId, 'Format: /lookup <kode_kupon atau sk-st-...>');
    return;
  }
  if (/^sk-st-[A-Za-z0-9]{20,}$/.test(target)) {
    const r = await stCall('/internal/status', { key: target, ip: 'tg:' + chatId });
    if (!r.ok || !r.data || !r.data.ok) {
      await sendTelegramMessage(env, chatId, (r.data && r.data.message) || 'API key tidak ditemukan.');
      return;
    }
    const d = r.data;
    const lines = [
      `🔑 Key ${d.hint} (${d.state})`,
      `Sisa token: ${d.tokens_remaining_text} / ${d.tokens_total_text}`,
      `Terpakai: ${d.tokens_used} (In: ${d.input_tokens}, Out: ${d.output_tokens}, Cached: ${d.cached_tokens})`,
      `Total requests: ${d.requests} · Limit: ${d.rpm} RPM`,
    ];
    await sendTelegramMessage(env, chatId, lines.join('\n'));
    return;
  }
  const role = isStrictTelegramOwner(env, chatId, fromId) ? 'owner' : 'admin';
  const r = await stCall('/internal/admin', { action: 'lookup', role, actor: 'tg:' + chatId, coupon: target });
  if (!r.ok || !r.data || !r.data.ok) {
    await sendTelegramMessage(env, chatId, (r.data && r.data.message) || 'Kupon tidak ditemukan.');
    return;
  }
  const d = r.data;
  const lines = [
    `🎟️ Kupon ${d.code || d.hint} (${d.status})`,
    `Paket: ${d.label} · ${d.rpm} RPM · Batch: ${d.batch}`,
    `Dibuat: ${d.created_wib}`,
    `Batas redeem: ${d.redeem_before_wib}`,
  ];
  if (d.key_hint) lines.push(`Key: ${d.key_hint} (${d.key_state}, sisa ${d.key_remaining})`);
  await sendTelegramMessage(env, chatId, lines.join('\n'));
}

async function handleAdminExtend(env, chatId, rest, fromId = null) {
  if (!isStrictTelegramOwner(env, chatId, fromId)) {
    await sendTelegramMessage(env, chatId, 'Akses ditolak. Perintah /extend hanya untuk Owner.');
    return;
  }
  const parts = String(rest || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) {
    await sendTelegramMessage(env, chatId, 'Format: /extend <batch_id> <hari>');
    return;
  }
  const batch = parts[0].toUpperCase();
  const days = parseInt(parts[1], 10);
  const r = await stCall('/internal/admin', { action: 'extend', role: 'owner', actor: 'tg:' + chatId, batch, days });
  if (!r.ok || !r.data || !r.data.ok) {
    await sendTelegramMessage(env, chatId, (r.data && r.data.message) || 'Gagal memperpanjang batch.');
    return;
  }
  await sendTelegramMessage(env, chatId, `✅ ${r.data.updated} kupon pada batch ${batch} diperpanjang ${days} hari (s/d ${r.data.until_wib}).`);
}

async function replyOrEditMessage(env, chatId, msgId, text, extra = {}) {
  if (msgId) {
    const r = await editTelegramMessage(env, chatId, msgId, text, extra);
    if (r.ok) return;
  }
  await sendTelegramMessage(env, chatId, text, extra);
}

async function handleCallbackQuery(env, ctx, cq) {
  const chatId = cq.message && cq.message.chat && cq.message.chat.id;
  const msgId = cq.message && cq.message.message_id;
  const data = String(cq.data || '');
  await answerTelegramCallback(env, cq.id);
  if (!chatId) return;

  if (data.startsWith('cf1:') || data.startsWith('cf2:') || data.startsWith('cfx:')) {
    if (!isStrictTelegramOwner(env, chatId, cq.from?.id)) {
      await sendTelegramMessage(env, chatId, 'Akses ditolak. Perintah /confirm hanya untuk Owner.');
      return;
    }
    const inv = data.slice(4).trim().toUpperCase();
    if (data.startsWith('cfx:')) {
      await replyOrEditMessage(env, chatId, msgId, `❌ Konfirmasi untuk ${inv} dibatalkan.`, {
        reply_markup: { inline_keyboard: [] },
      });
      return;
    }
    if (data.startsWith('cf1:')) {
      const order = await D.getOrderByInvoice(inv);
      if (!order) {
        await replyOrEditMessage(env, chatId, msgId, `Invoice ${inv} tidak ditemukan.`, {
          reply_markup: { inline_keyboard: [] },
        });
        return;
      }
      if (order.status === 'paid') {
        await replyOrEditMessage(env, chatId, msgId, `Invoice ${order.invoice_number} sudah Lunas.`, {
          reply_markup: { inline_keyboard: [] },
        });
        return;
      }
      if (order.status === 'cancelled') {
        await replyOrEditMessage(env, chatId, msgId, `Invoice ${order.invoice_number} sudah dibatalkan.`, {
          reply_markup: { inline_keyboard: [] },
        });
        return;
      }
      const step2 = buildConfirmStep2(order);
      await replyOrEditMessage(env, chatId, msgId, step2.text, step2.extra);
      return;
    }
    const res = await confirmOrderManual(inv, {
      platform: 'Telegram',
      adminLabel: `Telegram (${chatId})`,
      ctx,
    });
    await replyOrEditMessage(env, chatId, msgId, res.message, {
      reply_markup: { inline_keyboard: [] },
    });
    return;
  }

  if (data.startsWith('adm_dl:')) {
    if (!isStrictTelegramOwner(env, chatId, cq.from?.id)) {
      await sendTelegramMessage(env, chatId, 'Akses ditolak. Fitur ini hanya untuk Owner.');
      return;
    }
    const inv = data.slice(7).trim().toUpperCase();
    const info = await inspectOrderForAdmin(inv);
    if (!info.ok) {
      await sendTelegramMessage(env, chatId, info.message);
      return;
    }
    await sendAdminOrderFiles(env, chatId, info);
    return;
  }

  const isGroup = isTelegramGroup(cq.message && cq.message.chat);
  const userId = tgUserId(cq, chatId);
  const acc = await D.getAccountByTelegram(userId);
  if (!acc) {
    await sendTelegramMessage(env, chatId, UNLINKED_MSG);
    return;
  }

  if (data.startsWith('oh:')) {
    const orders = await D.getOrdersByAthhjId(acc.athhj_id, acc.discord_id || null, null, 30);
    const view = buildTelegramOrderView(acc, orders, data.slice(3).trim());
    if (isGroup) {
      await sendTelegramMessage(env, userId, view.text, view.extra);
    } else {
      await replyOrEditMessage(env, chatId, msgId, view.text, view.extra);
    }
    return;
  }

  if (data.startsWith('ak:')) {
    const res = await startTelegramOtpForInvoice(env, isGroup ? userId : chatId, acc, data.slice(3).trim());
    if (isGroup) {
      await sendTelegramMessage(env, chatId, res.dmOk ? '🔒 Permintaan keys diproses di DM bot. Cek DM Discord untuk kode OTP 4 huruf lalu balas di DM bot Telegram.' : '🔒 Buka DM bot terlebih dahulu agar OTP & keys dapat dikirim privat.', res.dmOk ? {} : dmButtonMarkup(env, 'keys'));
    }
    return;
  }

  if (data.startsWith('dlk:')) {
    if (!isDualLinked(acc)) {
      await sendTelegramMessage(env, chatId, DUAL_LINK_REQUIRED_MSG);
      return;
    }
    const res = await startTelegramOtpForInvoice(env, isGroup ? userId : chatId, acc, data.slice(4).trim());
    if (isGroup) {
      await sendTelegramMessage(env, chatId, res.dmOk ? '🔒 Permintaan keys diproses di DM bot. Cek DM Discord untuk kode OTP 4 huruf lalu balas di DM bot Telegram.' : '🔒 Buka DM bot terlebih dahulu agar OTP & keys dapat dikirim privat.', res.dmOk ? {} : dmButtonMarkup(env, 'keys'));
    }
  }
}

export async function handleTelegramWebhook(request, env, ctx) {
  const expectedSecret = String(env?.TELEGRAM_WEBHOOK_SECRET || '').trim();
  if (expectedSecret) {
    const provided = String(request.headers.get('x-telegram-bot-api-secret-token') || '');
    if (!timingEqual(provided, expectedSecret)) {
      return new Response('Unauthorized', { status: 401 });
    }
  }

  let update;
  try {
    update = await request.json();
  } catch {
    return new Response('Bad Request', { status: 400 });
  }

  try {
    if (update && update.callback_query) {
      await handleCallbackQuery(env, ctx, update.callback_query);
      return new Response('OK', { status: 200 });
    }

    const msg = update && update.message;
    if (!msg || !msg.chat || msg.chat.id == null) {
      return new Response('OK', { status: 200 });
    }

    const chatId = msg.chat.id;
    const isGroup = isTelegramGroup(msg.chat);
    const userId = tgUserId(msg, chatId);
    const rawText = msg.text || msg.caption || '';
    const parsed = parseCommand(rawText);

    if (parsed) {
      const { cmd, rest } = parsed;
      if (cmd === 'start') await handleStart(env, ctx, chatId, msg.from, rest, isGroup);
      else if (cmd === 'who') {
        const acc = await D.getAccountByTelegram(userId);
        await sendTelegramMessage(env, chatId, formatWhoText(acc));
      } else if (cmd === 'putusakses') {
        const acc = await D.getAccountByTelegram(userId);
        if (!acc) {
          await sendTelegramMessage(env, chatId, UNLINKED_MSG);
        } else {
          const res = await disconnectUserAccess({ account: acc, triggeredBy: 'Telegram', env, ctx });
          await sendTelegramMessage(env, chatId, res.alertText);
        }
      } else if (cmd === 'help') {
        if (!commandsSynced) {
          commandsSynced = true;
          bg(ctx, syncTelegramCommands(env));
        }
        await sendTelegramMessage(env, chatId, formatHelpText({ platform: 'telegram', env }));
      } else if (cmd === 'beli' || cmd === 'shop') {
        if (isGroup) {
          await sendTelegramMessage(env, chatId, 'Buka toko & checkout langsung melalui DM bot:', dmButtonMarkup(env, 'beli'));
        } else {
          await sendTelegramMessage(env, chatId, 'Buka toko & checkout langsung di dalam Telegram:', shopMiniAppMarkup(env));
        }
      } else if (cmd === 'order') {
        await handleOrderCommand(env, chatId, rest, msg.from?.id, isGroup);
      } else if (cmd === 'keys') {
        await handleKeysCommand(env, chatId, rest, msg.from?.id, isGroup);
      } else if (cmd === 'cekorder') {
        await handleAdminCekOrder(env, chatId, rest, msg.from?.id);
      } else if (cmd === 'input') {
        await handleAdminInput(env, ctx, chatId, msg, rest, msg.from?.id);
      } else if (cmd === 'revoke') {
        await handleAdminRevoke(env, ctx, chatId, rest, msg.from?.id);
      } else if (cmd === 'confirm') {
        await handleAdminConfirm(env, ctx, chatId, rest, msg.from?.id);
      } else if (cmd === 'config') {
        await handleAdminConfig(env, chatId, rest, msg.from?.id);
      } else if (cmd === 'grosir') {
        await handleAdminGrosir(env, ctx, chatId, rest, msg.from?.id);
      } else if (cmd === 'syncmt') {
        await handleAdminSyncMt(env, chatId, rest, msg.from?.id);
      } else if (cmd === 'generate') {
        await handleAdminGenerate(env, chatId, rest, msg.from?.id);
      } else if (cmd === 'stok') {
        await handleAdminStok(env, chatId, msg.from?.id);
      } else if (cmd === 'list') {
        await handleAdminList(env, chatId, rest, msg.from?.id);
      } else if (cmd === 'lookup') {
        await handleAdminLookup(env, chatId, rest, msg.from?.id);
      } else if (cmd === 'extend') {
        await handleAdminExtend(env, chatId, rest, msg.from?.id);
      } else {
        const botName = telegramBotUsername(env);
        const mentionedHere = !isGroup || new RegExp(`@${botName}\\b`, 'i').test(rawText);
        if (mentionedHere) {
          await sendTelegramMessage(env, chatId, 'Perintah tidak dikenal. Ketik /help untuk melihat daftar perintah.');
        }
      }
      return new Response('OK', { status: 200 });
    }

    if (rawText.trim() && !isGroup) {
      const activeOtp = await D.getLatestActiveOtp('telegram', userId);
      if (activeOtp) {
        const res = await verifyCrossAppOtp({
          challengeId: activeOtp.id,
          channel: 'telegram',
          targetId: userId,
          rawCode: rawText,
        });
        if (!res.ok) {
          await sendTelegramMessage(env, chatId, res.message);
          return new Response('OK', { status: 200 });
        }
        const tgFiles = (Array.isArray(res.files) && res.files.length) ? res.files : (res.file ? [res.file] : []);
        for (const f of tgFiles) {
          await sendTelegramDocument(env, chatId, f.filename || f.name, f.content || f.text, f.caption);
        }
        const acc = await D.getAccountByTelegram(userId);
        if (acc && acc.discord_id) {
          bg(ctx, sendDm(acc.discord_id, buildInvoiceDm(res.order, res.keyEntries || res.keys)));
        }
        return new Response('OK', { status: 200 });
      }
      await sendTelegramMessage(env, chatId, 'Perintah tidak dikenal. Ketik /help untuk melihat daftar perintah.');
    }
  } catch (e) {
    console.error('telegram webhook error:', e && e.message);
  }

  return new Response('OK', { status: 200 });
}
