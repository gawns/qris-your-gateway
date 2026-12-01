// Checkout QRIS mandiri (GoPay Merchant default): quote, buat order, kode unik terkecil, status, batal,
// salin/hapus key, webhook notifikasi Android/RDP, heartbeat, konfirmasi manual admin, cron, dan ringkasan toko.
//
//   GET  /api/shop/quote?p=<id>   harga + stok + batas jumlah
//   POST /api/shop/checkout       {items, expected}        -> {mode:'qris', token, qris_payload, pay_amount, ...}
//   POST /api/shop/order          {t}                      -> status satu order (polling halaman /bayar)
//   POST /api/shop/orders         {tokens:[...]}           -> daftar order + key (dialog Akun)
//   POST /api/shop/cancel         {t}
//   POST /api/shop/copied         {t}
//   POST /api/shop/delete         {t}
//   POST /api/shop/keys           {t}                      -> key satu order (order besar tidak ikut dikirim di daftar)
//   POST /api/shop/resend         {t}                      -> kirim ulang key ke DM Discord
//   POST /api/shop/history        {tokens?:[...]}          -> riwayat order akun Discord/Telegram
//   POST /api/shop/send           {invoice}                -> kirim key order lunas ke DM Discord pembeli
//   POST /api/payment/notify      notifikasi pembayaran QRIS dari APK/EXE listener (HMAC-SHA256)
//   POST /api/payment/heartbeat   heartbeat status listener Android/RDP (HMAC-SHA256)
import { env } from 'cloudflare:workers';
import { send, readJson, clientIp, sameOrigin, limit } from './lib/http.js';
import { PRODUCTS, PRODUCT_IDS, MAX_QTY, BIG_ORDER_QTY, ORDER_TTL_MS, ORDER_TTL_MIN, MAX_PENDING_PER_IP, DISCOUNT_PCT, LN_MARKUP_PCT, rupiah, usdToIdr, lnPriceIdr, idrToUsd, formatUsd, resolveGrosirPrice, LOCAL_PAYMENT_METHOD, LN_PAYMENT_METHOD } from './lib/shop-config.js';
import { getPrice } from './lib/pricing.js';
import { buildDynamicQris, extractMerchantName, parsePaymentNotification, verifyGatewayRequest } from './lib/qris.js';
import { sendEmbed, sendDm, notifyAdminPayment, COLOR } from './lib/discord.js';
import { buyerFromRequest, buyerView } from './discord-link.js';
import { sha256Hex, randomHex, randomToken, encryptStock, decryptStock } from './lib/shop-crypto.js';
import { stCall } from './lib/st-client.js';
import { ensureAuthAccountStKey } from './st.js';
import { ipPrefix } from './lib/convert-crypto.js';
import { buildInvoiceDm, buildKeyFiles } from './lib/invoice-msg.js';
import { sendTelegramMessage, editTelegramMessage } from './lib/telegram.js';
import { edgeCached } from './lib/cache.js';
import { isMtConfigured } from './lib/mastumbas-api.js';
import { pullStockFromMastumbas, runMastumbasCron } from './lib/mastumbas-sync.js';
import * as D from './lib/checkout-db.js';

const bg = (ctx, p) => {
  const q = Promise.resolve(p).catch((e) => console.error('bg error:', e && e.message));
  if (ctx && ctx.waitUntil) ctx.waitUntil(q);
  return q;
};

const titleOf = (id) => (PRODUCTS[id] ? PRODUCTS[id].title : id);
const orderTitle = (o) => D.itemsOf(o).map((i) => (i.recharge ? `Recharge ${titleOf(i.p)}` : titleOf(i.p))).join(' + ');
const ST_KEY_SHAPE = /^sk-st-[A-Za-z0-9]{24,64}$/;
const stHint = (k) => (k.length > 14 ? k.slice(0, 10) + '...' + k.slice(-4) : k);
const minAmount = () => Math.max(0, Number(env.CHECKOUT_MIN_AMOUNT) || 0);
const checkoutDisabled = () => String(env.CHECKOUT_DISABLED || '') === '1';
const effStatus = (o, now = Date.now()) => (o.status === 'pending' && o.expires_at <= now ? 'expired' : o.status);

function guard(request, name, max) {
  if (request.method !== 'POST') return send(405, { ok: false }, { Allow: 'POST' });
  if (!sameOrigin(request)) return send(403, { ok: false });
  const wait = limit(name, clientIp(request), max);
  if (wait) return send(429, { ok: false, reason: 'rate', message: 'Terlalu banyak permintaan. Coba lagi sebentar.' }, { 'Retry-After': String(wait) });
  return null;
}

const tokenOf = (b) => (b && typeof b.t === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(b.t) ? b.t : '');

async function orderFromBody(request, name, max) {
  const g = guard(request, name, max);
  if (g) return { res: g };
  const b = await readJson(request);
  const t = tokenOf(b);
  if (!t) return { res: send(400, { ok: false, reason: 'token', message: 'Token order tidak valid.' }) };
  const order = await D.getOrderByTokenHash(await sha256Hex(t));
  if (!order) return { res: send(404, { ok: false, reason: 'not_found', message: 'Order tidak ditemukan.' }) };
  return { order, t };
}

function lnInfoOf(o) {
  const items = D.itemsOf(o);
  const method = o.payment_method || o.paymentMethod;
  const isLn = method === LN_PAYMENT_METHOD || items.some((i) => Number(i.usd) > 0);
  if (!isLn) return { payment_mode: 'local', usd_amount: null, usd_rate: null };
  const rateItem = items.find((i) => Number(i.usd_rate) > 0);
  const usd_rate = rateItem ? Number(rateItem.usd_rate) : null;
  const rawIdr = Number(o.amount || o.pay_amount) || 0;
  const usd_amount = usd_rate && rawIdr > 0
    ? idrToUsd(rawIdr, usd_rate)
    : Number(items.reduce((s, i) => s + (Number(i.usd) || 0) * Number(i.qty || 0), 0).toFixed(2));
  return { payment_mode: 'ln', usd_amount, usd_rate };
}

const isStOnlyOrder = (o) => {
  const its = D.itemsOf(o);
  return its.length > 0 && its.every((i) => !!(PRODUCTS[i.p] && PRODUCTS[i.p].isStToken));
};

function view(o, now = Date.now()) {
  const st = effStatus(o, now);
  const ln = lnInfoOf(o);
  const stOnly = isStOnlyOrder(o);
  return {
    status: st,
    product_id: o.product_id,
    title: orderTitle(o),
    items: D.itemsOf(o).map((i) => ({
      p: i.p,
      title: titleOf(i.p),
      qty: i.qty,
      ...(i.recharge ? { recharge: true, recharge_hint: i.recharge_hint || null } : {}),
    })),
    qty: o.qty,
    unit_price: o.unit_price,
    amount: o.amount,
    unique_code: o.unique_code || 0,
    pay_amount: o.pay_amount || o.amount,
    payment_method: o.payment_method || LOCAL_PAYMENT_METHOD,
    payment_mode: ln.payment_mode,
    usd_amount: ln.usd_amount,
    usd_rate: ln.usd_rate,
    merchant_name: o.qris_payload ? extractMerchantName(o.qris_payload) : null,
    qris_payload: st === 'pending' ? (o.qris_payload || null) : null,
    invoice: o.invoice_number,
    created_at: o.created_at,
    expires_at: o.expires_at,
    paid_at: o.paid_at || null,
    delivered: o.delivered || 0,
    copied: !!o.copied_at,
    deleted_at: o.deleted_at || null,
    keys_note: o.keys_note || null,
    st_only: stOnly,
    discord: stOnly ? null : (o.discord_id ? (o.discord_sent_at ? 'sent' : 'pending') : null),
    discord_sent_at: o.discord_sent_at || null,
    discord_bound: !!o.discord_id,
  };
}

async function validateOrderAccess(request, order) {
  if (!order || !order.discord_id) return null;
  const buyer = await buyerFromRequest(request).catch(() => null);
  const curDcId = buyer && buyer.row ? (buyer.row.acc_discord_id || buyer.row.discord_id) : null;
  if (!curDcId) {
    return send(403, {
      ok: false,
      reason: 'discord_unlinked',
      message: 'Akun Discord untuk pesanan ini sudah diputus. Hubungkan kembali Discord untuk melanjutkan pembayaran.',
    });
  }
  if (String(curDcId) !== String(order.discord_id)) {
    return send(403, {
      ok: false,
      reason: 'discord_mismatch',
      message: 'Pesanan ini dibuat oleh akun Discord lain. Ganti kembali ke akun Discord yang sesuai untuk melanjutkan.',
    });
  }
  if (order.qty > BIG_ORDER_QTY && !buyerView(buyer).dm_ok) {
    return send(403, {
      ok: false,
      reason: 'discord_dm',
      message: 'DM Discord belum aktif untuk pesanan di atas ' + BIG_ORDER_QTY + ' key. Aktifkan DM lalu tekan Tes kirim.',
    });
  }
  return null;
}

function makeInvoice() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return 'ATH-' + d.getUTCFullYear() + p(d.getUTCMonth() + 1) + p(d.getUTCDate()) + p(d.getUTCHours()) + p(d.getUTCMinutes()) + p(d.getUTCSeconds()) + '-' + randomHex(3).toUpperCase();
}

// ── Kirim key + invoice ke DM Discord ───────────────────────────────────────────

const backoffMs = (attempt) => Math.min(60 * 1000 * 2 ** Math.max(0, attempt - 1), 60 * 60 * 1000);

// Aman dipanggil berulang (webhook, polling, cron, tombol kirim ulang): klaim lease di D1 mencegah kiriman dobel.
export async function deliverDiscord(orderId) {
  const attempt = await D.claimDiscord(orderId);
  if (!attempt) return false;
  const o = await D.getOrderById(orderId);
  if (o && isStOnlyOrder(o)) {
    await D.markDiscordSent(orderId).catch(() => {});
    return true;
  }
  try {
    const keyEntries = await D.keysByProductForOrder(orderId);
    if (!o || keyEntries.length < o.qty) { await D.setDiscordRetry(orderId, Date.now() + 60 * 1000); return false; }
    const res = await sendDm(o.discord_id, buildInvoiceDm(o, keyEntries));
    if (res.ok) { await D.markDiscordSent(orderId); return true; }
    const wait = res.retryAfter ? Math.ceil(res.retryAfter * 1000) + 1000 : backoffMs(attempt);
    await D.setDiscordRetry(orderId, Date.now() + wait);
    if (attempt === 3 || attempt === 12) {
      await sendEmbed({
        title: 'Key belum bisa dikirim ke DM Discord pembeli',
        color: COLOR.warn, mention: true,
        description: (res.code === 50007 ? 'Pembeli menutup DM atau tidak punya server bersama dengan bot. ' : 'Discord menolak pengiriman. ') + 'Pembeli masih bisa mengambil key lewat perintah /order di Discord atau /keys di Telegram.',
        fields: [['Invoice', o.invoice_number, false], ['Produk', orderTitle(o)], ['Jumlah', o.qty + ' key'], ['HTTP / kode', res.status + ' / ' + res.code], ['Percobaan', String(attempt)]],
      });
    }
    return false;
  } catch (e) {
    console.error('deliverDiscord error:', e && e.message);
    await D.setDiscordRetry(orderId, Date.now() + backoffMs(attempt)).catch(() => {});
    return false;
  }
}

function grosirSummaryOf(order) {
  const parts = [];
  for (const it of D.itemsOf(order)) {
    if (it && (it.grosir === true || Number(it.grosir_min) > 0)) {
      const min = Number(it.grosir_min) || it.qty;
      const unit = Number(it.unit) || Number(order && order.unit_price) || 0;
      parts.push(`≥${min} key @ ${rupiah(unit)}`);
    }
  }
  return parts.length ? parts.join(' · ') : null;
}

async function notifyAdminPendingOrder(order) {
  // Khusus Owner ID Telegram (Admin biasa tidak menerima notifikasi konfirmasi pembayaran manual).
  const ownerId = String(env?.TELEGRAM_OWNER_ID || '').trim();
  const botToken = String(env?.TELEGRAM_BOT_TOKEN || '').trim();
  if (!ownerId || !botToken || !order) return;
  const inv = order.invoice_number || order.invoice;
  const amt = rupiah(order.pay_amount || order.payAmount || order.amount);
  const prod = orderTitle(order);
  const ln = lnInfoOf(order);
  const grosir = grosirSummaryOf(order);
  const lines = [
    `⏳ Pembayaran Pending - ${inv}`,
    '',
    `Nominal: ${amt}`,
    `Produk: ${prod} (${order.qty} key)`,
  ];
  if (ln.payment_mode === 'ln') {
    const rateTxt = ln.usd_rate ? ` @ ${rupiah(ln.usd_rate)}/$` : '';
    lines.push(`Metode: 🌍 LN · QRIS Cross-Border (${formatUsd(ln.usd_amount)}${rateTxt})`);
  }
  if (grosir) {
    lines.push(`Mode: 🏷️ Grosir (${grosir})`);
  }
  const text = lines.join('\n');
  const sent = await sendTelegramMessage(env, ownerId, text, {
    reply_markup: {
      inline_keyboard: [
        [{ text: `✅ Confirm · ${amt} (${inv})`, callback_data: `cf1:${inv}` }],
      ],
    },
  });
  if (sent && sent.ok && sent.result && sent.result.message_id) {
    await D.saveOrderTgMsg(order.id, ownerId, sent.result.message_id).catch(() => {});
  }
}

async function editAdminOrderMessage(order, text) {
  if (!order || !order.id || !String(env?.TELEGRAM_BOT_TOKEN || '').trim()) return;
  const rec = await D.getOrderTgMsg(order.id).catch(() => null);
  if (!rec || !rec.chat_id || !rec.message_id) return;
  await editTelegramMessage(env, rec.chat_id, rec.message_id, text, {
    reply_markup: { inline_keyboard: [] },
  }).catch(() => {});
}

// ── Pembayaran lunas: serahkan key & kirim notifikasi admin Discord ─────────────

async function fulfill(order, ctx) {
  const r = await D.fulfillOrder(order);
  if (!r.won) return 'already';

  // Utamakan stok Web (D1) dulu; proses ST Token item via gsotomyid; jika produk non-ST kurang, tarik dari MasTumbas.
  let delivered = Number(r.delivered) || 0;
  const orderItems = D.itemsOf(order);

  for (const it of orderItems) {
    const cfg = PRODUCTS[it.p];
    if (!cfg || !cfg.isStToken) continue;
    try {
      const totalUnits = Math.max(1, Number(it.qty || 1));
      const amountTokens = Number(cfg.tokens || 0) * totalUnits;
      let targetKey = it.recharge_key_enc ? await decryptStock(it.recharge_key_enc) : '';
      let isRecharge = Boolean(targetKey);
      if (!targetKey && order.athhj_id) {
        const acctKey = await D.getAccountStKey(order.athhj_id);
        if (acctKey && acctKey.key) {
          targetKey = acctKey.key;
          isRecharge = true;
        }
      }
      if (targetKey) {
        const top = await stCall('/internal/topup', {
          amount_tokens: amountTokens,
          target_key: targetKey,
          order_ref: order.invoice_number,
          ip: 'checkout',
        });
        if (top.ok && top.data && top.data.ok) {
          await D.insertDeliveredOrderKeys({
            orderId: order.id,
            productId: it.p,
            keys: [targetKey],
            batch: 'st-recharge',
            source: 'st',
            now: Date.now(),
            isRecharge,
            deliveredCountOverride: delivered + totalUnits,
          });
          delivered += totalUnits;
        }
      } else {
        // Tamu tanpa key recharge: pembelian N paket digabung ke 1 API key default dengan total N * kuota paket.
        const top = await stCall('/internal/topup', {
          amount_tokens: amountTokens,
          order_ref: order.invoice_number,
          ip: 'checkout',
        });
        if (top.ok && top.data && top.data.ok && top.data.key) {
          await D.insertDeliveredOrderKeys({
            orderId: order.id,
            productId: it.p,
            keys: [top.data.key],
            batch: 'st-new',
            source: 'st',
            now: Date.now(),
            isRecharge: false,
            deliveredCountOverride: delivered + totalUnits,
          });
          delivered += totalUnits;
        }
      }
    } catch (e) {
      console.error('st token fulfill error:', e && e.message);
    }
  }

  if (delivered < order.qty && isMtConfigured()) {
    try {
      const haveByProd = await D.deliveredCountsByProduct(order.id);
      const shortages = [];
      for (const it of orderItems) {
        if (PRODUCTS[it.p] && PRODUCTS[it.p].isStToken) continue;
        const need = Math.max(0, Number(it.qty || 0) - (Number(haveByProd[it.p]) || 0));
        if (need > 0) shortages.push({ p: it.p, need });
      }
      if (shortages.length) {
        const pulled = await pullStockFromMastumbas(order, shortages);
        delivered += Number(pulled && pulled.pulledTotal) || 0;
      }
    } catch (e) {
      console.error('pullStockFromMastumbas error:', e && e.message);
    }
  }

  bg(ctx, editAdminOrderMessage(order, `✅ Pesanan lunas - ${order.invoice_number} - ${rupiah(order.pay_amount || order.amount)}`));
  const athhjId = order.athhj_id || (await D.resolveOrderAthhjId(order));
  const payStatus = delivered < order.qty
    ? `Berhasil (Paid — Stok Kurang ${delivered}/${order.qty})`
    : 'Berhasil (Paid)';
  bg(ctx, notifyAdminPayment({
    invoice: order.invoice_number,
    athhjId,
    product: orderTitle(order),
    qty: order.qty,
    amount: order.pay_amount || order.amount,
    status: payStatus,
    grosir: grosirSummaryOf(order),
    timestamp: Date.now(),
  }));
  if (delivered < order.qty) {
    bg(ctx, sendEmbed({
      title: 'Order lunas tapi stok kosong',
      color: COLOR.bad,
      mention: true,
      description: 'Key baru terkirim ' + delivered + ' dari ' + order.qty + '. Sisanya otomatis dikirim setelah stok diisi lewat /input.',
      fields: [['Produk', orderTitle(order)], ['Invoice', order.invoice_number, false], ['Nominal', rupiah(order.pay_amount || order.amount)]],
    }));
    return 'short';
  }
  if (isStOnlyOrder(order)) {
    // Pembelian ST Token langsung menambah saldo ke Dashboard Token, tidak perlu DM Discord.
    if (order.discord_id) bg(ctx, D.markDiscordSent(order.id).catch(() => {}));
    return 'delivered';
  }
  if (order.discord_id) bg(ctx, deliverDiscord(order.id));
  return 'delivered';
}

// ── Handler publik ─────────────────────────────────────────────────────────────

export async function shopQuote(request) {
  if (request.method !== 'GET') return send(405, { ok: false }, { Allow: 'GET' });
  if (limit('shop-quote', clientIp(request), 60)) return send(429, { ok: false, reason: 'rate' }, { 'Retry-After': '30' });
  try {
    const [counts, usdRate, grosirRules, ...prices] = await Promise.all([
      D.combinedStockCounts(),
      D.getUsdIdrRate(),
      D.getGrosirRules(),
      ...PRODUCT_IDS.map((id) => getPrice(id)),
    ]);
    const products = PRODUCT_IDS.map((id, i) => {
      const p = prices[i];
      const stock = (counts[id] && counts[id].totalBuyable) || 0;
      const lnUnit = p.ok ? lnPriceIdr(p.unit) : null;
      const usdPrice = p.ok ? idrToUsd(lnUnit, usdRate) : null;
      return {
        id,
        title: titleOf(id),
        is_st_token: !!PRODUCTS[id].isStToken,
        tokens: PRODUCTS[id].tokens || null,
        open: !!p.ok,
        unit_price: p.ok ? p.unit : null,
        mt_price: p.ok ? p.mt : null,
        stock,
        max_qty: p.ok ? Math.min(MAX_QTY, stock) : 0,
        grosir: grosirRules[id] || [],
        usd_price: usdPrice,
        ln_unit_price: lnUnit,
        ln_open: !!p.ok,
        ln_max_qty: p.ok ? Math.min(MAX_QTY, stock) : 0,
      };
    });
    if (!products.some((p) => p.open)) return send(503, { ok: false, reason: 'closed', message: 'Checkout sedang ditutup sementara. Coba lagi nanti.' });
    let buyer = null;
    try { buyer = await buyerFromRequest(request); } catch { /* tanpa status Discord */ }
    return send(200, {
      ok: true, products, discount_pct: DISCOUNT_PCT, ttl_min: ORDER_TTL_MIN, min_amount: minAmount(), max_total: MAX_QTY,
      checkout_disabled: checkoutDisabled(),
      ln: { enabled: true, currency: 'USD', rate: usdRate, markup_pct: LN_MARKUP_PCT, payment_method: LN_PAYMENT_METHOD },
      discord: Object.assign({ over: BIG_ORDER_QTY }, buyerView(buyer)),
    });
  } catch (e) {
    console.error('quote error:', e && e.message);
    return send(500, { ok: false, reason: 'server' });
  }
}

export async function shopCreate(request, ctx) {
  const g = guard(request, 'shop-create', 10);
  if (g) return g;
  if (checkoutDisabled()) return send(503, { ok: false, reason: 'disabled', message: 'Checkout sementara dinonaktifkan.' });
  const staticQris = String(env.QRIS_STATIC_PAYLOAD || '').trim();
  if (!staticQris) return send(503, { ok: false, reason: 'qris_unconfigured', message: 'QRIS pembayaran belum dikonfigurasi.' });

  const b = (await readJson(request)) || {};
  const raw = Array.isArray(b.items) ? b.items : (b.p ? [{ p: b.p, qty: b.qty, recharge_key: b.recharge_key }] : []);
  const topRechargeKey = typeof b.recharge_key === 'string' ? b.recharge_key.trim() : '';
  const items = [];
  const seen = new Set();
  for (const it of raw.slice(0, PRODUCT_IDS.length)) {
    const pid = String((it && it.p) || '');
    const qty = Number(it && it.qty);
    if (!PRODUCTS[pid] || seen.has(pid)) return send(400, { ok: false, reason: 'product', message: 'Produk tidak dikenal.' });
    if (!Number.isInteger(qty) || qty < 1) return send(400, { ok: false, reason: 'qty', message: 'Jumlah tidak valid.' });
    const rk = typeof (it && it.recharge_key) === 'string' ? it.recharge_key.trim() : topRechargeKey;
    if (rk && !PRODUCTS[pid].isStToken) {
      return send(400, { ok: false, reason: 'recharge_key', message: 'Recharge hanya tersedia untuk paket ST Token.' });
    }
    if (rk && !ST_KEY_SHAPE.test(rk)) {
      return send(400, { ok: false, reason: 'recharge_key', message: 'Format API Key target untuk recharge tidak valid.' });
    }
    seen.add(pid);
    items.push({ p: pid, qty, recharge_key: rk || '' });
  }
  const total = items.reduce((s, i) => s + i.qty, 0);
  if (!items.length || total > MAX_QTY) return send(400, { ok: false, reason: 'qty', message: 'Total jumlah harus 1 sampai ' + MAX_QTY + ' key.' });

  const ip = clientIp(request);
  let buyer = null;
  let discordId = null;
  try { buyer = await buyerFromRequest(request); } catch { /* dianggap belum authorize */ }
  const buyerAthhjId = buyer && buyer.row ? (buyer.row.acc_athhj_id || buyer.row.athhj_id || null) : null;
  let authStKey = '';
  if (buyerAthhjId && items.some((it) => PRODUCTS[it.p] && PRODUCTS[it.p].isStToken && !it.recharge_key)) {
    const acct = await ensureAuthAccountStKey(request, ip);
    if (acct && acct.key) authStKey = acct.key;
  }

  const validatedRecharge = new Map();
  for (const it of items) {
    if (PRODUCTS[it.p] && PRODUCTS[it.p].isStToken && !it.recharge_key && authStKey) {
      it.recharge_key = authStKey;
    }
    if (!it.recharge_key || validatedRecharge.has(it.recharge_key)) continue;
    const chk = await stCall('/internal/status', { key: it.recharge_key, ip });
    if (chk.status === 0 || chk.status === 401 || chk.status >= 500) {
      return send(502, { ok: false, reason: chk.reason || 'recharge_key', message: 'Gateway ST belum bisa memverifikasi API Key target. Coba lagi sebentar.' });
    }
    if (!chk.ok || !chk.data || !chk.data.ok || chk.data.state === 'revoked') {
      return send(400, { ok: false, reason: 'recharge_key', message: 'API Key target tidak ditemukan atau sudah dicabut.' });
    }
    validatedRecharge.set(it.recharge_key, {
      enc: await encryptStock(it.recharge_key),
      hint: stHint(it.recharge_key),
    });
  }

  if (total > BIG_ORDER_QTY) {
    const v = buyerView(buyer);
    if (!v.enabled) return send(503, { ok: false, reason: 'discord_off', message: 'Order di atas ' + BIG_ORDER_QTY + ' key belum tersedia. Maksimal ' + BIG_ORDER_QTY + ' key per order.' });
    if (!v.linked) return send(403, { ok: false, reason: 'discord_required', message: 'Order di atas ' + BIG_ORDER_QTY + ' key perlu Authorize Discord dulu.' });
    if (!v.dm_ok) return send(403, { ok: false, reason: 'discord_dm', message: 'Bot belum bisa mengirim DM ke Discord kamu. Buka DM-mu, lalu tekan Tes kirim.' });
    discordId = buyer.row.acc_discord_id || buyer.row.discord_id;
  } else {
    const v = buyerView(buyer);
    if (v.enabled && v.linked) discordId = buyer.row.acc_discord_id || buyer.row.discord_id;
  }

  let order = null;
  let inserted = false;
  const isLn = String(b.mode || '').trim().toLowerCase() === 'ln';
  try {
    const exp = b.expected && typeof b.expected === 'object' ? b.expected : {};
    const priced = [];
    const changed = {};
    let usdRate = null;
    if (isLn) {
      usdRate = await D.getUsdIdrRate();
      for (const it of items) {
        const price = await getPrice(it.p);
        if (!price.ok) return send(503, { ok: false, reason: 'closed', message: 'Checkout ' + titleOf(it.p) + ' sedang ditutup sementara. Hapus dari keranjang atau coba lagi nanti.' });
        const unit = lnPriceIdr(price.unit);
        const usdPrice = idrToUsd(unit, usdRate);
        const e = Number(exp[it.p]);
        if (Number.isFinite(e) && e > 0 && e !== unit) {
          changed[it.p] = { unit_price: unit, ln_unit_price: unit, usd_price: usdPrice, usd_rate: usdRate };
        }
        const rInfo = it.recharge_key ? validatedRecharge.get(it.recharge_key) : null;
        priced.push({
          p: it.p,
          qty: it.qty,
          unit,
          mt: price.mt,
          usd: usdPrice,
          usd_rate: usdRate,
          ...(rInfo ? { recharge: true, recharge_key_enc: rInfo.enc, recharge_hint: rInfo.hint } : {}),
        });
      }
      if (Object.keys(changed).length) {
        return send(409, { ok: false, reason: 'price_changed', prices: changed, usd_rate: usdRate, message: 'Kurs/harga berubah.' });
      }
    } else {
      const grosirRules = await D.getGrosirRules();
      for (const it of items) {
        const price = await getPrice(it.p);
        if (!price.ok) return send(503, { ok: false, reason: 'closed', message: 'Checkout ' + titleOf(it.p) + ' sedang ditutup sementara. Hapus dari keranjang atau coba lagi nanti.' });
        const tiers = grosirRules[it.p] || [];
        const g = resolveGrosirPrice(price.unit, it.qty, tiers);
        const e = Number(exp[it.p]);
        if (Number.isFinite(e) && e > 0 && e !== g.unit) {
          changed[it.p] = { unit_price: g.unit, base_unit_price: price.unit, mt_price: price.mt, grosir: tiers };
        }
        const rInfo = it.recharge_key ? validatedRecharge.get(it.recharge_key) : null;
        priced.push({
          p: it.p,
          qty: it.qty,
          unit: g.unit,
          mt: price.mt,
          ...(g.applied ? { grosir: true, grosir_min: g.min_qty, regular_unit: price.unit } : {}),
          ...(rInfo ? { recharge: true, recharge_key_enc: rInfo.enc, recharge_hint: rInfo.hint } : {}),
        });
      }
      if (Object.keys(changed).length) return send(409, { ok: false, reason: 'price_changed', prices: changed, message: 'Harga berubah.' });
    }

    const amount = priced.reduce((s, i) => s + i.unit * i.qty, 0);
    if (amount < minAmount()) return send(400, { ok: false, reason: 'min_amount', min_amount: minAmount(), message: 'Minimal pembelian ' + rupiah(minAmount()) + '.' });

    await D.releaseExpired();
    const ipHash = await sha256Hex('ip:' + ipPrefix(ip));
    if ((await D.countPending(ipHash)) >= MAX_PENDING_PER_IP || (discordId && (await D.countPendingByDiscord(discordId)) >= MAX_PENDING_PER_IP)) {
      return send(429, { ok: false, reason: 'too_many_pending', message: 'Kamu masih punya ' + MAX_PENDING_PER_IP + ' order yang belum dibayar. Bayar atau batalkan dulu.' });
    }

    const now = Date.now();
    const token = randomToken();
    const tokenHash = await sha256Hex(token);
    const buyerAthhjId = buyer && buyer.row ? (buyer.row.acc_athhj_id || buyer.row.athhj_id || null) : null;
    const paymentMethod = isLn ? LN_PAYMENT_METHOD : LOCAL_PAYMENT_METHOD;
    let qr = null;

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const alloc = await D.allocateUniqueCode(amount, now);
      if (!alloc) {
        return send(503, { ok: false, reason: 'busy', message: 'Antrean pembayaran untuk nominal ini sedang penuh. Coba lagi sebentar.' });
      }
      qr = buildDynamicQris(staticQris, alloc.payAmount);
      order = {
        id: randomHex(16), productId: priced[0].p, qty: total, unitPrice: priced[0].unit, mtPrice: priced[0].mt, amount,
        uniqueCode: alloc.uniqueCode, payAmount: alloc.payAmount, qrisPayload: qr.payload, paymentMethod,
        items: JSON.stringify(priced), invoice: makeInvoice(), tokenHash, ipHash, createdAt: now, expiresAt: now + ORDER_TTL_MS,
        buyerHash: buyer ? buyer.hash : null, discordId, athhjId: buyerAthhjId,
      };
      try {
        await D.insertOrder(order);
        inserted = true;
        break;
      } catch (err) {
        const msg = String((err && err.message) || '');
        if (/UNIQUE/i.test(msg) && /pay_amount|idx_orders_pending_pay_amount/i.test(msg) && attempt < 4) {
          continue;
        }
        throw err;
      }
    }

    // Utamakan stok Web (D1) dulu; jika kurang, soft-reserve kekurangannya dari kuota MasTumbas (mt_vault).
    // Produk ST Token di-provision langsung lewat gsotomyid saat pembayaran lunas (stok virtual).
    const mtReserved = [];
    let combinedCache = null;
    for (const it of priced) {
      if (PRODUCTS[it.p] && PRODUCTS[it.p].isStToken) continue;
      const got = await D.reserveStock(order.id, it.p, it.qty);
      if (got < it.qty) {
        const needMt = it.qty - got;
        if (!combinedCache) combinedCache = await D.combinedStockCounts(now);
        const mtPullable = (combinedCache[it.p] && combinedCache[it.p].mtPullable) || 0;
        if (mtPullable >= needMt) {
          mtReserved.push({ p: it.p, qty: needMt });
          combinedCache[it.p].mtPullable -= needMt;
        } else {
          await D.releaseOrderStock(order.id);
          await D.setOrderStatus(order.id, 'failed', ['pending']);
          const after = await D.combinedStockCounts(now);
          const left = (after[it.p] && after[it.p].totalBuyable) || 0;
          return send(409, { ok: false, reason: 'stock', product: it.p, stock: left, message: left > 0 ? 'Stok ' + titleOf(it.p) + ' tinggal ' + left + ' key.' : 'Stok ' + titleOf(it.p) + ' habis.' });
        }
      }
    }
    if (mtReserved.length) {
      await D.setOrderMtReserved(order.id, mtReserved);
    }

    bg(ctx, notifyAdminPendingOrder(order));

    const usdAmount = isLn ? idrToUsd(amount, usdRate) : null;
    return send(200, {
      ok: true,
      mode: 'qris',
      payment_mode: isLn ? 'ln' : 'local',
      payment_method: order.paymentMethod,
      ...(isLn ? { usd_amount: usdAmount, usd_rate: usdRate } : {}),
      token,
      invoice: order.invoice,
      amount,
      unique_code: order.uniqueCode,
      pay_amount: order.payAmount,
      qris_payload: order.qrisPayload,
      merchant_name: qr && qr.merchantName,
      expires_at: order.expiresAt,
    });
  } catch (e) {
    console.error('checkout error:', e && e.message);
    if (order && inserted) {
      try { await D.releaseOrderStock(order.id); await D.setOrderStatus(order.id, 'failed', ['pending']); } catch { /* dibersihkan cron */ }
    }
    return send(500, { ok: false, reason: 'server', message: 'Terjadi kesalahan. Coba lagi.' });
  }
}

export async function shopOrder(request) {
  const r = await orderFromBody(request, 'shop-order', 120);
  if (r.res) return r.res;
  const denied = await validateOrderAccess(request, r.order);
  if (denied) return denied;
  try {
    let cur = r.order;
    if (cur.status === 'pending' && cur.expires_at <= Date.now()) {
      await D.releaseExpired();
      cur = (await D.getOrderById(cur.id)) || cur;
    }
    return send(200, { ok: true, order: view(cur) });
  } catch (e) {
    console.error('order error:', e && e.message);
    return send(500, { ok: false });
  }
}

export async function shopOrders(request) {
  const g = guard(request, 'shop-orders', 40);
  if (g) return g;
  const b = (await readJson(request)) || {};
  const tokens = (Array.isArray(b.tokens) ? b.tokens : []).filter((t) => typeof t === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(t)).slice(0, 30);
  if (!tokens.length) return send(200, { ok: true, orders: [] });
  try {
    const buyer = await buyerFromRequest(request).catch(() => null);
    const curDcId = buyer && buyer.row ? (buyer.row.acc_discord_id || buyer.row.discord_id) : null;
    const isOwner = (o) => !o.discord_id || (Boolean(curDcId) && String(curDcId) === String(o.discord_id));

    const byHash = {};
    for (const t of tokens) byHash[await sha256Hex(t)] = t;
    const rows = (await D.getOrdersByTokenHashes(Object.keys(byHash))).filter((o) => !(o.discord_id && o.status === 'paid' && o.qty <= BIG_ORDER_QTY));
    const paid = rows.filter((o) => isOwner(o) && o.status === 'paid' && !o.deleted_at && o.qty <= BIG_ORDER_QTY).map((o) => o.id);
    const keyEntries = await D.keysByProductForOrders(paid);
    const now = Date.now();
    return send(200, {
      ok: true,
      orders: rows.map((o) => {
        const entries = (isOwner(o) && o.status === 'paid' && !o.deleted_at) ? (keyEntries[o.id] || []) : [];
        const keys = entries.map((x) => x.key);
        return Object.assign({
          token: byHash[o.token_hash],
          discord_owner_ok: isOwner(o),
          keys,
          files: buildKeyFiles(o, entries).map((f) => ({ product_id: f.product_id, title: f.title, count: f.count, name: f.name, text: f.text })),
          decrypt_error: isOwner(o) && o.status === 'paid' && !o.deleted_at && Number(o.delivered || 0) > 0 && keys.length === 0,
          keys_lazy: o.qty > BIG_ORDER_QTY && o.status === 'paid' && !o.deleted_at,
        }, view(o, now));
      }),
    });
  } catch (e) {
    console.error('orders error:', e && e.message);
    return send(500, { ok: false });
  }
}

const HIST_STATUS = { paid: 'paid', pending: 'pending', verifying: 'pending' };
function mapHistoryOrder(o, now, extra = null) {
  const ln = lnInfoOf(o);
  const stOnly = isStOnlyOrder(o);
  const items = D.itemsOf(o).map((i) => {
    const unit = Number(i.unit) || o.unit_price;
    const mt = Number(i.mt) || o.mt_price || unit;
    return { id: i.p, title: titleOf(i.p), qty: i.qty, unit_price: unit, mt_price: mt, subtotal: unit * i.qty, usd: Number(i.usd) || null };
  });
  return Object.assign({
    order_id: o.invoice_number,
    status: HIST_STATUS[effStatus(o, now)] || 'expired',
    created_at: o.created_at,
    paid_at: o.paid_at || null,
    payment_method: o.payment_method || LOCAL_PAYMENT_METHOD,
    payment_mode: ln.payment_mode,
    usd_amount: ln.usd_amount,
    usd_rate: ln.usd_rate,
    unique_code: o.unique_code || 0,
    pay_amount: o.pay_amount || o.amount,
    total_amount: o.pay_amount || o.amount,
    saved_amount: items.reduce((s, i) => s + Math.max(0, i.mt_price - i.unit_price) * i.qty, 0),
    total_keys: items.reduce((s, i) => s + i.qty, 0),
    delivered: o.delivered || 0,
    deleted: !!o.deleted_at,
    st_only: stOnly,
    via: stOnly ? 'dashboard' : (o.discord_id ? (o.discord_sent_at ? 'sent' : 'pending') : null),
    sent_at: o.discord_sent_at || null,
    items,
  }, extra || {});
}

export async function shopHistory(request) {
  const g = guard(request, 'shop-history', 30);
  if (g) return g;
  try {
    const b = await buyerFromRequest(request);
    const dcId = b && b.row ? (b.row.acc_discord_id || b.row.discord_id) : null;
    const tgId = b && b.row ? (b.row.acc_telegram_id || b.row.telegram_id) : null;
    const athhjId = b && b.row ? (b.row.acc_athhj_id || b.row.athhj_id) : null;
    const body = (await readJson(request)) || {};
    const toks = (Array.isArray(body.tokens) ? body.tokens : []).filter((t) => typeof t === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(t)).slice(0, 30);
    const now = Date.now();

    if (!b || !b.row || (!dcId && !tgId && !athhjId)) {
      if (!toks.length) return send(200, { ok: true, linked: false, orders: [] });
      const byHash = {};
      for (const t of toks) byHash[await sha256Hex(t)] = t;
      const rows = (await D.getOrdersByTokenHashes(Object.keys(byHash))).filter((o) => !o.discord_id && o.qty <= BIG_ORDER_QTY);
      const paidIds = rows.filter((o) => o.status === 'paid' && !o.deleted_at).map((o) => o.id);
      const keyEntries = await D.keysByProductForOrders(paidIds);
      const orders = rows.map((o) => {
        const entries = (o.status === 'paid' && !o.deleted_at) ? (keyEntries[o.id] || []) : [];
        const keys = entries.map((x) => x.key);
        return mapHistoryOrder(o, now, {
          guest: true,
          token: byHash[o.token_hash],
          keys,
          files: buildKeyFiles(o, entries).map((f) => ({ product_id: f.product_id, title: f.title, count: f.count, name: f.name, text: f.text })),
          decrypt_error: o.status === 'paid' && !o.deleted_at && Number(o.delivered || 0) > 0 && keys.length === 0,
        });
      });
      return send(200, { ok: true, linked: false, orders });
    }

    if (toks.length) await D.claimOrdersForBuyer(await Promise.all(toks.map((t) => sha256Hex(t))), b.hash);
    const rows = athhjId
      ? await D.getOrdersByAthhjId(athhjId, dcId, b.hash, 50)
      : await D.getOrdersByBuyer(b.hash, dcId, 50);
    const orders = rows.map((o) => mapHistoryOrder(o, now));
    return send(200, { ok: true, linked: true, orders });
  } catch (e) {
    console.error('history error:', e && e.message);
    return send(500, { ok: false });
  }
}

export async function shopSend(request) {
  const g = guard(request, 'shop-send', 10);
  if (g) return g;
  try {
    const b = (await readJson(request)) || {};
    const inv = String(b.invoice || '').trim().toUpperCase();
    if (!/^[A-Z0-9-]{8,64}$/.test(inv)) return send(400, { ok: false, reason: 'invoice', message: 'Nomor invoice tidak valid.' });
    const buyer = await buyerFromRequest(request);
    const v = buyerView(buyer);
    if (!v.linked) return send(403, { ok: false, reason: 'discord_required', message: 'Hubungkan Discord dulu.' });
    const dcId = buyer.row.acc_discord_id || buyer.row.discord_id;
    const o = await D.getOrderByInvoice(inv);
    if (!o || !(await D.isOrderOwner(o, dcId))) return send(404, { ok: false, reason: 'not_found', message: 'Invoice tidak ditemukan di akun ini.' });
    if (isStOnlyOrder(o)) return send(400, { ok: false, reason: 'st_only', message: 'Pembelian ST Token langsung masuk ke Dashboard Token, tidak perlu dikirim ke Discord.' });
    if (!v.dm_ok) return send(403, { ok: false, reason: 'discord_dm', message: 'Bot belum bisa mengirim DM ke Discord kamu. Buka DM-mu, lalu tekan Kirim tes DM.' });
    if (o.status !== 'paid' || o.deleted_at) return send(409, { ok: false, reason: 'state', message: 'Invoice ini belum lunas atau key-nya sudah dihapus.' });
    if ((o.delivered || 0) < o.qty) return send(409, { ok: false, reason: 'incomplete', message: 'Key belum lengkap. Sisanya menyusul otomatis saat stok diisi.' });
    const changed = await D.attachDiscord(o.id, dcId, buyer.hash);
    if (!changed && !(await D.requeueDiscord(o.id))) return send(409, { ok: false, reason: 'wait', message: 'Baru saja dikirim. Tunggu semenit lalu coba lagi.' });
    const sent = await deliverDiscord(o.id);
    return send(200, { ok: true, sent });
  } catch (e) {
    console.error('send error:', e && e.message);
    return send(500, { ok: false });
  }
}

export async function shopCancel(request, ctx) {
  const r = await orderFromBody(request, 'shop-cancel', 20);
  if (r.res) return r.res;
  const denied = await validateOrderAccess(request, r.order);
  if (denied) return denied;
  try {
    const done = await D.cancelOrder(r.order.id);
    if (!done) {
      const cur = await D.getOrderByTokenHash(await sha256Hex(r.t));
      return send(409, { ok: false, reason: 'state', message: 'Order ini tidak bisa dibatalkan lagi.', order: view(cur) });
    }
    bg(ctx, editAdminOrderMessage(r.order, `❌ Pesanan batal - ${r.order.invoice_number} - ${rupiah(r.order.pay_amount || r.order.amount)}`));
    return send(200, { ok: true });
  } catch (e) {
    console.error('cancel error:', e && e.message);
    return send(500, { ok: false });
  }
}

export async function shopCopied(request) {
  const r = await orderFromBody(request, 'shop-copied', 40);
  if (r.res) return r.res;
  try {
    await D.markCopied(r.order.id);
    return send(200, { ok: true });
  } catch (e) {
    console.error('copied error:', e && e.message);
    return send(500, { ok: false });
  }
}

export async function shopDelete(request) {
  const r = await orderFromBody(request, 'shop-delete', 20);
  if (r.res) return r.res;
  try {
    const done = await D.purgeOrderKeys(r.order.id);
    if (!done) return send(409, { ok: false, reason: 'state', message: 'Key belum bisa dihapus. Tekan Salin semua dulu, dan pastikan semua key sudah terkirim.' });
    return send(200, { ok: true });
  } catch (e) {
    console.error('delete error:', e && e.message);
    return send(500, { ok: false });
  }
}

export async function shopKeys(request) {
  const r = await orderFromBody(request, 'shop-keys', 40);
  if (r.res) return r.res;
  const denied = await validateOrderAccess(request, r.order);
  if (denied) return denied;
  if (r.order.status !== 'paid' || r.order.deleted_at) return send(409, { ok: false, reason: 'state', message: 'Key tidak tersedia untuk order ini.' });
  try {
    const keyEntries = await D.keysByProductForOrder(r.order.id);
    const keys = keyEntries.map((x) => x.key);
    const files = buildKeyFiles(r.order, keyEntries).map((f) => ({ product_id: f.product_id, title: f.title, count: f.count, name: f.name, text: f.text }));
    const decrypt_error = Number(r.order.delivered || 0) > 0 && keys.length === 0;
    return send(200, { ok: true, keys, files, decrypt_error });
  } catch (e) {
    console.error('keys error:', e && e.message);
    return send(500, { ok: false });
  }
}

export async function shopResend(request) {
  const r = await orderFromBody(request, 'shop-resend', 6);
  if (r.res) return r.res;
  try {
    if (!r.order.discord_id) return send(409, { ok: false, reason: 'state', message: 'Order ini tidak dikirim lewat Discord.' });
    if (!(await D.requeueDiscord(r.order.id))) return send(409, { ok: false, reason: 'state', message: 'Belum bisa dikirim ulang. Tunggu semua key terkirim dan beri jeda semenit dari kiriman terakhir.' });
    const sent = await deliverDiscord(r.order.id);
    return send(200, { ok: true, sent });
  } catch (e) {
    console.error('resend error:', e && e.message);
    return send(500, { ok: false });
  }
}

// ── Webhook Notifikasi Pembayaran QRIS (dari Android APK / Windows RDP EXE) ────

export async function paymentNotify(request, ctx) {
  if (request.method !== 'POST') return send(405, { ok: false }, { Allow: 'POST' });
  const raw = await request.text();
  const auth = await verifyGatewayRequest(request, raw);
  if (!auth.ok) return send(401, { ok: false, reason: auth.reason });

  let j;
  try { j = JSON.parse(raw); } catch { return send(400, { ok: false, reason: 'json' }); }
  if (!j || typeof j !== 'object') return send(400, { ok: false, reason: 'json' });

  const pkg = String(j.package_name || '').trim();
  const title = String(j.title || '').trim();
  const text = String(j.text || '').trim();
  const source = String(j.source || 'android').slice(0, 20);
  const parsed = parsePaymentNotification({ packageName: pkg, title, text });
  if (!parsed.ok) {
    return send(200, { ok: true, status: 'ignored', reason: parsed.reason });
  }

  const bucket = j.notif_id ? String(j.notif_id) : String(Math.floor((Number(j.posted_at) || Date.now()) / 5000));
  const notifHash = await sha256Hex([pkg, title, text, bucket].join('|'));
  const notifId = randomHex(12);

  try {
    const inserted = await D.recordPaymentNotification({
      id: notifId,
      notifHash,
      deviceId: auth.deviceId,
      source,
      packageName: pkg,
      title,
      body: text,
      parsedAmount: parsed.amount,
      matchedOrderId: null,
      status: 'received',
      receivedAt: Date.now(),
    });
    if (!inserted) {
      return send(200, { ok: true, status: 'duplicate' });
    }

    const order = await D.findPendingOrderByPayAmount(parsed.amount);
    if (order) {
      const r = await fulfill(order, ctx);
      await D.updateNotificationMatch(notifId, order.id, 'matched');
      return send(200, { ok: true, status: 'matched', invoice: order.invoice_number, result: r });
    }

    await D.updateNotificationMatch(notifId, null, 'unmatched');
    const candidate = await D.findRecentExpiredOrderByPayAmount(parsed.amount);
    bg(ctx, sendEmbed({
      title: 'Pembayaran QRIS masuk tanpa order aktif',
      color: COLOR.warn,
      mention: true,
      description: candidate
        ? 'Ditemukan order expired/dibatalkan dengan nominal sama. Cek mutasi lalu ketik `/confirm ' + candidate.invoice_number + '` di bot Telegram.'
        : 'Tidak ditemukan order pending/expired yang cocok. Cek manual mutasi DANA Bisnis / QRIS.',
      fields: [
        ['Nominal', rupiah(parsed.amount)],
        ['Device', auth.deviceId],
        ['Notifikasi', (title ? title + ' — ' : '') + (text || '-'), false],
        ...(candidate ? [['Kandidat Invoice', '`' + candidate.invoice_number + '` (' + candidate.status + ')', false]] : []),
      ],
    }));
    return send(200, { ok: true, status: 'unmatched', candidate_invoice: candidate ? candidate.invoice_number : null });
  } catch (e) {
    console.error('paymentNotify error:', e && e.message);
    return send(500, { ok: false });
  }
}

export async function paymentHeartbeat(request) {
  if (request.method !== 'POST') return send(405, { ok: false }, { Allow: 'POST' });
  const raw = await request.text();
  const auth = await verifyGatewayRequest(request, raw);
  if (!auth.ok) return send(401, { ok: false, reason: auth.reason });

  let j = {};
  if (raw.trim()) {
    try { j = JSON.parse(raw) || {}; } catch { return send(400, { ok: false, reason: 'json' }); }
  }
  const batNum = Number(j.battery_pct);
  const batteryPct = Number.isFinite(batNum) && batNum >= 0 && batNum <= 100 ? Math.round(batNum) : null;
  await D.upsertHeartbeat({
    deviceId: auth.deviceId,
    source: String(j.source || 'unknown').slice(0, 20),
    batteryPct,
    appVersion: j.app_version ? String(j.app_version).slice(0, 32) : null,
  });
  return send(200, { ok: true, server_time: Date.now() });
}

export async function confirmOrderManual(invoice, { adminLabel = 'Admin', platform = 'Telegram', ctx = null } = {}) {
  const inv = String(invoice || '').trim().toUpperCase();
  if (!/^ATH-[A-Z0-9-]{4,64}$/.test(inv)) {
    return { ok: false, message: 'Format nomor invoice tidak valid. Contoh: /confirm ATH-20261128003000-AA11BB' };
  }
  const order = await D.getOrderByInvoice(inv);
  if (!order) {
    return { ok: false, message: `Invoice ${inv} tidak ditemukan.` };
  }
  if (order.status === 'paid') {
    return { ok: false, message: `Invoice ${order.invoice_number} sudah berstatus Lunas (paid).` };
  }
  const res = await fulfill(order, ctx);
  const msg = res === 'short'
    ? `⚠️ Invoice ${order.invoice_number} dilunaskan manual oleh ${platform} (${adminLabel}), namun stok key kurang (${order.qty} key dibutuhkan).`
    : `✅ Invoice ${order.invoice_number} (${rupiah(order.pay_amount || order.amount)}) berhasil dilunaskan manual & key diserahkan.`;
  return { ok: true, invoice: order.invoice_number, result: res, message: msg };
}

// ── Cron (hemat D1): kedaluwarsa, DM Discord, sync cleanup, heartbeat ──────────

const HEARTBEAT_STALE_MS = 10 * 60 * 1000;
const HEARTBEAT_ALERT_COOLDOWN_MS = 30 * 60 * 1000;

export async function shopCron(now = Date.now(), { runCleanup = true, runMtSync = true } = {}) {
  await D.releaseExpired(now);
  for (const id of await D.discordDue(now, 5)) await deliverDiscord(id);
  if (runCleanup) {
    await D.cleanupExpiredSyncTokens(now).catch((e) => console.error('cleanupExpiredSyncTokens:', e && e.message));
  }
  if (runMtSync) {
    await runMastumbasCron(now, { runCleanup }).catch((e) => console.error('runMastumbasCron:', e && e.message));
  }

  const stale = await D.listStaleHeartbeats(now - HEARTBEAT_STALE_MS, now - HEARTBEAT_ALERT_COOLDOWN_MS).catch(() => []);
  for (const hb of stale) {
    const mins = Math.max(1, Math.round((now - Number(hb.last_seen_at || now)) / 60000));
    await sendEmbed({
      title: 'Listener QRIS Offline',
      color: COLOR.warn,
      mention: true,
      description: `Perangkat listener **${hb.device_id}** (${hb.source}) tidak mengirim heartbeat selama ${mins} menit. Cek aplikasi di HP/RDP agar auto-confirm tetap berjalan.`,
      fields: [
        ['Device ID', hb.device_id, true],
        ['Sumber', hb.source, true],
        ...(hb.battery_pct != null ? [['Baterai', hb.battery_pct + '%', true]] : []),
      ],
    });
    await D.markHeartbeatAlerted(hb.device_id, now).catch(() => {});
  }
}

export function maskBuyerName(name) {
  const clean = String(name || '').trim().replace(/^@+/, '').trim();
  if (!clean) return 'Ghost';
  return Array.from(clean)[0].toUpperCase() + '**';
}

export function maskInvoice(inv) {
  const raw = String(inv || '').trim().toUpperCase();
  if (!raw) return 'ATH-***';
  if (/^MT(?:-|[^A-Z]|$)/.test(raw)) return 'MT-***';
  const prefix = (raw.split('-')[0] || '').replace(/[^A-Z0-9]/g, '').slice(0, 3) || 'ATH';
  return prefix + '-***';
}

export async function shopRecent(request, ctx) {
  if (request.method !== 'GET') return send(405, { ok: false }, { Allow: 'GET' });
  if (limit('shop-recent', clientIp(request), 60)) return send(429, { ok: false, reason: 'rate' }, { 'Retry-After': '30' });
  return edgeCached(request, ctx, async () => {
    try {
      const [rows, mtRows] = await Promise.all([
        D.listRecentPaidOrders(7),
        D.listRecentMtSales(7),
      ]);
      const items = rows.map((o) => {
        const ln = lnInfoOf(o);
        const isGuest = !String(o.discord_id || '').trim() && !String(o.buyer_name || '').trim();
        return {
          name: isGuest ? 'Ghost' : maskBuyerName(o.buyer_name),
          guest: isGuest,
          paid_at: Number(o.paid_at || o.created_at) || 0,
          invoice: maskInvoice(o.invoice_number),
          amount: Number(o.pay_amount || o.amount) || 0,
          payment_mode: ln.payment_mode,
          usd_amount: ln.usd_amount,
        };
      });
      const mastumbas = mtRows.map((s) => {
        const rawName = String(s.buyer_name || '').trim();
        const isGuest = !rawName;
        return {
          name: isGuest ? 'Ghost' : maskBuyerName(rawName),
          guest: isGuest,
          paid_at: Number(s.paid_at) || 0,
          invoice: maskInvoice(s.order_no || 'MT'),
          amount: Number(s.net) || 0,
          payment_mode: 'local',
          usd_amount: null,
          source: 'mastumbas',
        };
      });
      return send(200, { ok: true, updated_at: Date.now(), items, web: items, mastumbas }, {
        'Cache-Control': 'public, max-age=60, s-maxage=60, stale-while-revalidate=60',
      });
    } catch (e) {
      console.error('recent error:', e && e.message);
      return send(500, { ok: false, reason: 'server' });
    }
  });
}

export async function shopSnapshot() {
  const [counts, ...prices] = await Promise.all([D.combinedStockCounts(), ...PRODUCT_IDS.map((id) => getPrice(id))]);
  const out = {};
  PRODUCT_IDS.forEach((id, i) => {
    const p = prices[i];
    const c = counts[id] || { web: 0, mtLive: 0, totalBuyable: 0 };
    out[id] = {
      open: !!p.ok,
      stock: c.totalBuyable,
      webStock: c.web,
      mtStock: c.mtLive,
      unit: p.ok ? p.unit : null,
      mt: p.ok ? p.mt : null,
    };
  });
  return out;
}
