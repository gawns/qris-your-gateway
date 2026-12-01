// Query D1 untuk order dan stok key checkout. Tipis, tanpa ORM (gaya sama dengan convert-db.js).
// Memakai binding CONVERT_DB; tabelnya dibuat oleh migrations/0003_checkout.sql.
import { env } from 'cloudflare:workers';
import { encryptStock, decryptStock, sha256Hex, randomHex } from './shop-crypto.js';
import { DEFAULT_USD_IDR_RATE, MIN_USD_IDR_RATE, MAX_USD_IDR_RATE, PRODUCTS, MAX_QTY } from './shop-config.js';

const db = () => {
  if (!env.CONVERT_DB) throw new Error('CONVERT_DB binding missing');
  return env.CONVERT_DB;
};

const marks = (n) => Array(n).fill('?').join(',');

// ── Order ─────────────────────────────────────────────────────────────────────

export async function insertOrder(o) {
  await db().prepare(
    `INSERT INTO orders (id, product_id, qty, unit_price, mt_price, amount, invoice_number, status, token_hash, ip_hash, created_at, expires_at, buyer_hash, discord_id, items, athhj_id, unique_code, pay_amount, qris_payload, payment_method)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    o.id, o.productId, o.qty, o.unitPrice, o.mtPrice, o.amount, o.invoice, o.tokenHash, o.ipHash,
    o.createdAt, o.expiresAt, o.buyerHash || null, o.discordId || null, o.items || null, o.athhjId || null,
    o.uniqueCode ?? 0, o.payAmount ?? o.amount, o.qrisPayload || null, o.paymentMethod || 'QRIS DANA'
  ).run();
}

export async function allocateUniqueCode(baseAmount, now = Date.now(), minCode = 1, maxCode = 999) {
  const { results } = await db().prepare(
    "SELECT pay_amount FROM orders WHERE status = 'pending' AND expires_at > ? AND pay_amount BETWEEN ? AND ?"
  ).bind(now, baseAmount + minCode, baseAmount + maxCode).all();
  const used = new Set((results || []).map((r) => Number(r.pay_amount)));
  for (let code = minCode; code <= maxCode; code += 1) {
    const payAmount = baseAmount + code;
    if (!used.has(payAmount)) return { uniqueCode: code, payAmount };
  }
  return null;
}

export async function findPendingOrderByPayAmount(payAmount, now = Date.now()) {
  return db().prepare(
    "SELECT * FROM orders WHERE status = 'pending' AND pay_amount = ? AND expires_at > ? ORDER BY created_at ASC LIMIT 1"
  ).bind(payAmount, now).first();
}

export async function findRecentExpiredOrderByPayAmount(payAmount, windowMs = 2 * 60 * 60 * 1000, now = Date.now()) {
  return db().prepare(
    "SELECT * FROM orders WHERE status IN ('expired', 'cancelled') AND pay_amount = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1"
  ).bind(payAmount, now - windowMs).first();
}

export async function recordPaymentNotification(n) {
  const r = await db().prepare(
    `INSERT OR IGNORE INTO payment_notifications
       (id, notif_hash, device_id, source, package_name, title, body, parsed_amount, matched_order_id, status, received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    n.id, n.notifHash, n.deviceId, n.source, n.packageName,
    n.title || null, n.body || null, n.parsedAmount ?? null, n.matchedOrderId || null, n.status, n.receivedAt
  ).run();
  return Number(r?.meta?.changes || 0) > 0;
}

export async function updateNotificationMatch(id, matchedOrderId, status) {
  await db().prepare(
    'UPDATE payment_notifications SET matched_order_id = ?, status = ? WHERE id = ?'
  ).bind(matchedOrderId || null, status, id).run();
}

export async function upsertHeartbeat({ deviceId, source, batteryPct = null, appVersion = null, now = Date.now() }) {
  await db().prepare(
    `INSERT INTO gateway_heartbeat (device_id, source, last_seen_at, battery_pct, app_version, alerted_at)
     VALUES (?1, ?2, ?3, ?4, ?5, NULL)
     ON CONFLICT(device_id) DO UPDATE SET
       source = excluded.source,
       last_seen_at = excluded.last_seen_at,
       battery_pct = COALESCE(excluded.battery_pct, gateway_heartbeat.battery_pct),
       app_version = COALESCE(excluded.app_version, gateway_heartbeat.app_version),
       alerted_at = NULL`
  ).bind(deviceId, source, now, batteryPct, appVersion).run();
}

export async function listStaleHeartbeats(staleBeforeMs, cooldownBeforeMs) {
  const { results } = await db().prepare(
    `SELECT * FROM gateway_heartbeat
     WHERE last_seen_at <= ?1 AND (alerted_at IS NULL OR alerted_at <= ?2)`
  ).bind(staleBeforeMs, cooldownBeforeMs).all();
  return results || [];
}

export async function markHeartbeatAlerted(deviceId, now = Date.now()) {
  await db().prepare('UPDATE gateway_heartbeat SET alerted_at = ? WHERE device_id = ?').bind(now, deviceId).run();
}

export async function listConfirmableOrders(limit = 10, now = Date.now()) {
  const { results } = await db().prepare(
    `SELECT * FROM orders
     WHERE status = 'pending' AND expires_at > ?1
     ORDER BY created_at DESC
     LIMIT ?2`
  ).bind(now, limit).all();
  return results || [];
}

// Ubah status hanya bila status sekarang ada di `from`. Return jumlah baris berubah.
export async function setOrderStatus(id, status, from) {
  const r = await db().prepare(`UPDATE orders SET status = ? WHERE id = ? AND status IN (${marks(from.length)})`).bind(status, id, ...from).run();
  return r.meta.changes;
}

export async function getOrderByTokenHash(h) {
  return db().prepare('SELECT * FROM orders WHERE token_hash = ?').bind(h).first();
}

export async function getOrderById(id) {
  return db().prepare('SELECT * FROM orders WHERE id = ?').bind(id).first();
}

export async function getOrderByInvoice(invoice) {
  return db().prepare('SELECT * FROM orders WHERE invoice_number = ?').bind(invoice).first();
}

export async function getOrdersByTokenHashes(hashes) {
  if (!hashes.length) return [];
  const { results } = await db().prepare(`SELECT * FROM orders WHERE token_hash IN (${marks(hashes.length)}) ORDER BY created_at DESC`).bind(...hashes).all();
  return results;
}

// Riwayat order satu pembeli: order dari akun Discord ini, atau order anonim dari browser ini (discord_id IS NULL).
export async function getOrdersByBuyer(buyerHash, discordId, limit = 50) {
  const { results } = await db().prepare(
    'SELECT * FROM orders WHERE (?2 IS NOT NULL AND discord_id = ?2) OR (discord_id IS NULL AND buyer_hash = ?1) ORDER BY created_at DESC LIMIT ?3'
  ).bind(buyerHash, discordId || null, limit).all();
  return results;
}

export async function countPending(ipHash, now = Date.now()) {
  const r = await db().prepare("SELECT COUNT(*) AS n FROM orders WHERE ip_hash = ? AND status = 'pending' AND expires_at > ?").bind(ipHash, now).first();
  return Number(r && r.n) || 0;
}

export async function countPendingByDiscord(discordId, now = Date.now()) {
  const r = await db().prepare("SELECT COUNT(*) AS n FROM orders WHERE discord_id = ? AND status = 'pending' AND expires_at > ?").bind(discordId, now).first();
  return Number(r && r.n) || 0;
}

export async function listVerifying(limit = 10) {
  const { results } = await db().prepare("SELECT * FROM orders WHERE status = 'verifying' ORDER BY created_at LIMIT ?").bind(limit).all();
  return results;
}

// Order pending yang lewat jatuh tempo menjadi expired dan key yang ditahan dikembalikan ke stok (atomik).
// Cek dulu apakah ada order expired lewat idx_orders_status_exp; kalau kosong, JANGAN menyentuh tabel stock sama sekali.
export async function releaseExpired(now = Date.now()) {
  const { results } = await db().prepare(
    "SELECT id FROM orders WHERE status = 'pending' AND expires_at <= ? LIMIT 80"
  ).bind(now).all();
  const ids = (results || []).map((r) => r && r.id).filter(Boolean);
  if (!ids.length) return 0;
  const ph = marks(ids.length);
  await db().batch([
    db().prepare(`UPDATE orders SET status = 'expired' WHERE id IN (${ph}) AND status = 'pending' AND expires_at <= ?`).bind(...ids, now),
    db().prepare(`UPDATE stock SET status = 'available', order_id = NULL WHERE status = 'reserved' AND order_id IN (${ph}) AND EXISTS (SELECT 1 FROM orders WHERE id = stock.order_id AND status = 'expired')`).bind(...ids),
  ]);
  return ids.length;
}

// ── Stok ──────────────────────────────────────────────────────────────────────

export async function stockCounts() {
  try {
    const { results } = await db().prepare('SELECT product_id, avail_qty AS n FROM stock_counts').all();
    if (results && results.length > 0) {
      const out = {};
      for (const r of results) {
        const n = Number(r.n) || 0;
        if (n > 0) out[r.product_id] = n;
      }
      return out;
    }
  } catch { /* fallback bila migrasi 0012 (tabel stock_counts + trigger) belum dijalankan */ }
  const { results } = await db().prepare("SELECT product_id, COUNT(*) AS n FROM stock WHERE status = 'available' GROUP BY product_id").all();
  const out = {};
  for (const r of results || []) out[r.product_id] = Number(r.n) || 0;
  return out;
}

// Tahan key untuk order (satu statement = atomik). Return jumlah key yang berhasil ditahan.
export async function reserveStock(orderId, productId, qty) {
  const r = await db().prepare(
    "UPDATE stock SET status = 'reserved', order_id = ?1 WHERE id IN (SELECT id FROM stock WHERE product_id = ?2 AND status = 'available' ORDER BY rowid LIMIT ?3)"
  ).bind(orderId, productId, qty).run();
  return r.meta.changes;
}

export async function releaseOrderStock(orderId) {
  await db().prepare("UPDATE stock SET status = 'available', order_id = NULL WHERE order_id = ? AND status = 'reserved'").bind(orderId).run();
}

// Batalkan order pending dan lepas key yang ditahan (atomik). Return true kalau memang dibatalkan.
export async function cancelOrder(orderId) {
  const res = await db().batch([
    db().prepare("UPDATE orders SET status = 'cancelled' WHERE id = ? AND status = 'pending'").bind(orderId),
    db().prepare("UPDATE stock SET status = 'available', order_id = NULL WHERE order_id = ?1 AND status = 'reserved' AND EXISTS (SELECT 1 FROM orders WHERE id = ?1 AND status = 'cancelled')").bind(orderId),
  ]);
  return res[0].meta.changes > 0;
}

// Tandai order lunas dan serahkan key, semuanya dalam SATU batch (atomik). Aman dipanggil berulang (idempoten):
// hanya pemanggil pertama yang mengubah status (won:true). Key yang ditahan dipakai dulu; kalau sudah dilepas
// (order kedaluwarsa/dibatalkan lalu dibayar) diambil dari stok tersedia; kalau stok kurang, delivered < qty.
export async function fulfillOrder(order) {
  const now = Date.now();
  const res = await db().batch([
    db().prepare("UPDATE orders SET status = 'paid', paid_at = ?1 WHERE id = ?2 AND status != 'paid'").bind(now, order.id),
    db().prepare("UPDATE stock SET status = 'sold', sold_at = ?1 WHERE order_id = ?2 AND status = 'reserved' AND EXISTS (SELECT 1 FROM orders WHERE id = ?2 AND paid_at = ?1)").bind(now, order.id),
    ...itemsOf(order).map((it) => db().prepare(
      "UPDATE stock SET status = 'sold', order_id = ?2, sold_at = ?1 WHERE id IN (SELECT id FROM stock WHERE product_id = ?3 AND status = 'available' ORDER BY rowid LIMIT MAX(0, ?4 - (SELECT COUNT(*) FROM stock WHERE order_id = ?2 AND product_id = ?3 AND status = 'sold'))) AND EXISTS (SELECT 1 FROM orders WHERE id = ?2 AND paid_at = ?1)"
    ).bind(now, order.id, it.p, it.qty)),
    db().prepare("UPDATE orders SET delivered = (SELECT COUNT(*) FROM stock WHERE order_id = ?1 AND status = 'sold') WHERE id = ?1 AND paid_at = ?2").bind(order.id, now),
  ]);
  if (!res[0].meta.changes) return { won: false };
  const row = await db().prepare('SELECT delivered FROM orders WHERE id = ?').bind(order.id).first();
  return { won: true, delivered: Number(row && row.delivered) || 0 };
}

export async function insertDeliveredOrderKeys({
  orderId,
  productId,
  keys,
  batch = 'st-token',
  source = 'st',
  now = Date.now(),
  isRecharge = false,
  deliveredCountOverride = null,
}) {
  const cleanKeys = (Array.isArray(keys) ? keys : []).map((k) => String(k || '').trim()).filter(Boolean);
  if (!orderId || !productId || !cleanKeys.length) return 0;

  const stmts = [];
  for (let idx = 0; idx < cleanKeys.length; idx += 1) {
    const k = cleanKeys[idx];
    const hash = isRecharge
      ? await sha256Hex(`recharge:${orderId}:${productId}:${idx}:${k}`)
      : await sha256Hex('stock:' + k);
    stmts.push(
      db().prepare(
        `INSERT OR IGNORE INTO stock (id, product_id, key_enc, key_hash, hint, batch, status, order_id, created_at, sold_at, source)
         VALUES (?, ?, ?, ?, ?, ?, 'sold', ?, ?, ?, ?)`
      ).bind(randomHex(12), productId, await encryptStock(k), hash, hintOf(k), batch, orderId, now, now, source)
    );
  }
  const results = await db().batch(stmts);
  const inserted = results.reduce((s, r) => s + Number(r?.meta?.changes || 0), 0);
  if (deliveredCountOverride != null) {
    await db().prepare('UPDATE orders SET delivered = MAX(COALESCE(delivered, 0), ?1) WHERE id = ?2').bind(deliveredCountOverride, orderId).run();
  } else {
    await db().prepare("UPDATE orders SET delivered = (SELECT COUNT(*) FROM stock WHERE order_id = ?1 AND status = 'sold') WHERE id = ?1").bind(orderId).run();
  }
  return inserted;
}

// Setelah stok diisi: lengkapi order lunas yang key-nya belum lengkap (yang paling lama dulu).
export async function fillShortOrders(productId) {
  const { results } = await db().prepare(
    "SELECT * FROM orders WHERE status = 'paid' AND deleted_at IS NULL AND delivered < qty AND (product_id = ?1 OR items LIKE ?2) ORDER BY paid_at LIMIT 50"
  ).bind(productId, '%"p":"' + productId + '"%').all();
  let filled = 0;
  for (const o of results) {
    for (const it of itemsOf(o).filter((i) => i.p === productId)) {
      const have = await db().prepare("SELECT COUNT(*) AS n FROM stock WHERE order_id = ? AND product_id = ? AND status = 'sold'").bind(o.id, productId).first();
      const need = it.qty - (Number(have && have.n) || 0);
      if (need <= 0) continue;
      const r = await db().batch([
        db().prepare("UPDATE stock SET status = 'sold', order_id = ?1, sold_at = ?2 WHERE id IN (SELECT id FROM stock WHERE product_id = ?3 AND status = 'available' ORDER BY rowid LIMIT ?4)").bind(o.id, Date.now(), productId, need),
        db().prepare("UPDATE orders SET delivered = (SELECT COUNT(*) FROM stock WHERE order_id = ?1 AND status = 'sold') WHERE id = ?1").bind(o.id),
      ]);
      filled += r[0].meta.changes;
      if (r[0].meta.changes < need) return filled; // stok habis lagi
    }
  }
  return filled;
}

// Key milik beberapa order: { orderId: [key, ...] } (urutan masuk stok).
export async function keysForOrders(orderIds) {
  const out = {};
  if (!orderIds.length) return out;
  const { results } = await db().prepare(`SELECT order_id, key_enc FROM stock WHERE order_id IN (${marks(orderIds.length)}) AND status = 'sold' ORDER BY rowid`).bind(...orderIds).all();
  for (const r of results) {
    try { (out[r.order_id] = out[r.order_id] || []).push(await decryptStock(r.key_enc)); }
    catch (e) { console.error('decrypt stock:', e && e.message); }
  }
  return out;
}

// Key milik satu order beserta product_id per baris: [{ product_id, key }, ...] (urutan masuk stok).
export async function keysByProductForOrder(orderId) {
  const { results } = await db().prepare(
    "SELECT product_id, key_enc FROM stock WHERE order_id = ? AND status = 'sold' ORDER BY rowid"
  ).bind(orderId).all();
  const out = [];
  for (const r of results) {
    try { out.push({ product_id: r.product_id, key: await decryptStock(r.key_enc) }); }
    catch (e) { console.error('decrypt stock:', e && e.message); }
  }
  return out;
}

// Semua baris stok untuk satu order (sold, reserved, revoked, purged) khusus inspeksi admin.
export async function adminKeysForOrder(orderId) {
  const { results } = await db().prepare(
    'SELECT id, product_id, key_enc, hint, batch, status, sold_at FROM stock WHERE order_id = ? ORDER BY rowid'
  ).bind(orderId).all();
  const out = [];
  for (const r of results) {
    let key = null;
    let decrypt_error = false;
    if (r.key_enc) {
      try {
        key = await decryptStock(r.key_enc);
      } catch (e) {
        decrypt_error = true;
        console.error('decrypt stock (admin):', e && e.message);
      }
    }
    out.push({
      id: r.id,
      product_id: r.product_id,
      key,
      decrypt_error,
      hint: r.hint || '',
      batch: r.batch || '',
      status: r.status || 'unknown',
      sold_at: r.sold_at || null,
    });
  }
  return out;
}

// Key milik beberapa order beserta product_id per baris: { orderId: [{ product_id, key }, ...] }.
export async function keysByProductForOrders(orderIds) {
  const out = {};
  if (!orderIds.length) return out;
  const { results } = await db().prepare(
    `SELECT order_id, product_id, key_enc FROM stock WHERE order_id IN (${marks(orderIds.length)}) AND status = 'sold' ORDER BY rowid`
  ).bind(...orderIds).all();
  for (const r of results) {
    try { (out[r.order_id] = out[r.order_id] || []).push({ product_id: r.product_id, key: await decryptStock(r.key_enc) }); }
    catch (e) { console.error('decrypt stock:', e && e.message); }
  }
  return out;
}

// Catat bahwa pembeli sudah menekan "Salin semua". Hanya sekali; tombol Hapus semua bergantung pada ini.
export async function markCopied(orderId) {
  await db().prepare("UPDATE orders SET copied_at = COALESCE(copied_at, ?) WHERE id = ? AND status = 'paid' AND deleted_at IS NULL").bind(Date.now(), orderId).run();
}

// Hapus permanen key sebuah order dari server: hanya kalau sudah disalin dan semua key sudah terkirim.
// key_enc dikosongkan; hash dipertahankan supaya key yang sama tidak bisa dimasukkan ulang ke stok.
export async function purgeOrderKeys(orderId) {
  const now = Date.now();
  const res = await db().batch([
    db().prepare(
      "UPDATE orders SET deleted_at = ?1, keys_note = (SELECT group_concat(hint, ', ') FROM stock WHERE order_id = orders.id AND status = 'sold') WHERE id = ?2 AND status = 'paid' AND copied_at IS NOT NULL AND deleted_at IS NULL AND delivered >= qty"
    ).bind(now, orderId),
    db().prepare("UPDATE stock SET key_enc = '', status = 'purged' WHERE order_id = ?1 AND status = 'sold' AND EXISTS (SELECT 1 FROM orders WHERE id = ?1 AND deleted_at = ?2)").bind(orderId, now),
  ]);
  return res[0].meta.changes > 0;
}

const hintOf = (k) => (k.length > 10 ? k.slice(0, 4) + '…' + k.slice(-4) : k.slice(0, 2) + '…');

// Masukkan key ke stok (dipakai bot Discord /input). Duplikat dilewati. Return { inserted, duplicates }.
export async function addStock({ productId, batch, keys }) {
  const now = Date.now();
  const rows = [];
  for (const k of keys) rows.push({ id: randomHex(12), enc: await encryptStock(k), hash: await sha256Hex('stock:' + k), hint: hintOf(k) });

  const PER_STMT = 12;   // 7 parameter x 12 baris = 84 (< batas 100 parameter D1)
  const PER_BATCH = 100; // statement per batch
  const stmts = [];
  for (let i = 0; i < rows.length; i += PER_STMT) {
    const part = rows.slice(i, i + PER_STMT);
    const values = part.map(() => '(?,?,?,?,?,?,?)').join(',');
    const args = [];
    for (const r of part) args.push(r.id, productId, r.enc, r.hash, r.hint, batch, now);
    stmts.push(db().prepare(`INSERT OR IGNORE INTO stock (id, product_id, key_enc, key_hash, hint, batch, created_at) VALUES ${values}`).bind(...args));
  }
  let inserted = 0;
  for (let i = 0; i < stmts.length; i += PER_BATCH) {
    const res = await db().batch(stmts.slice(i, i + PER_BATCH));
    for (const r of res) inserted += r.meta.changes;
  }
  return { inserted, duplicates: rows.length - inserted };
}

// ── Pembeli (cookie rt_buyer), Authorize Discord/Telegram, & athhj ID (#XXXX) ─

export async function getBuyer(hash) {
  return db().prepare(
    `SELECT b.*,
            a.athhj_id AS acc_athhj_id,
            a.discord_id AS acc_discord_id,
            a.discord_name AS acc_discord_name,
            a.telegram_id AS acc_telegram_id,
            a.telegram_username AS acc_telegram_username,
            a.telegram_name AS acc_telegram_name,
            a.auth_since AS acc_auth_since
     FROM buyers b
     LEFT JOIN athhj_accounts a ON a.athhj_id = b.athhj_id
     WHERE b.id_hash = ?`
  ).bind(hash).first();
}

// Lookup profil pembeli dari Telegram ID (dipakai sesi Telegram Mini App tanpa cookie browser).
export async function getBuyerByTelegramId(telegramId) {
  if (!telegramId) return null;
  const row = await db().prepare(
    `SELECT b.*,
            a.athhj_id AS acc_athhj_id,
            a.discord_id AS acc_discord_id,
            a.discord_name AS acc_discord_name,
            a.telegram_id AS acc_telegram_id,
            a.telegram_username AS acc_telegram_username,
            a.telegram_name AS acc_telegram_name,
            a.auth_since AS acc_auth_since
     FROM athhj_accounts a
     LEFT JOIN buyers b ON b.athhj_id = a.athhj_id
     WHERE a.telegram_id = ?
     ORDER BY (b.dm_ok_at IS NOT NULL) DESC, b.linked_at DESC
     LIMIT 1`
  ).bind(String(telegramId)).first();
  if (!row) return null;
  return {
    ...row,
    athhj_id: row.athhj_id || row.acc_athhj_id || null,
    discord_id: row.discord_id || row.acc_discord_id || null,
    discord_name: row.discord_name || row.acc_discord_name || null,
    telegram_id: row.telegram_id || row.acc_telegram_id || null,
    telegram_username: row.telegram_username || row.acc_telegram_username || null,
    telegram_name: row.telegram_name || row.acc_telegram_name || null,
  };
}

// Simpan akun Discord hasil Authorize. dm_ok_at direset: harus dibuktikan lagi oleh DM tes.
export async function linkBuyer(hash, discordId, name, now = Date.now()) {
  await db().prepare(
    `INSERT INTO buyers (id_hash, discord_id, discord_name, linked_at, dm_ok_at, created_at) VALUES (?1, ?2, ?3, ?4, NULL, ?4)
     ON CONFLICT(id_hash) DO UPDATE SET discord_id = excluded.discord_id, discord_name = excluded.discord_name, linked_at = excluded.linked_at, dm_ok_at = NULL`
  ).bind(hash, discordId, name, now).run();
}

export async function setBuyerDm(hash, ok, now = Date.now()) {
  await db().prepare('UPDATE buyers SET dm_ok_at = ? WHERE id_hash = ?').bind(ok ? now : null, hash).run();
}

export async function unlinkBuyer(hash, fallbackAthhjId = null) {
  const row = await db().prepare('SELECT athhj_id, telegram_id FROM buyers WHERE id_hash = ?').bind(hash).first().catch(() => null);
  const now = Date.now();
  await db().prepare(
    'UPDATE buyers SET discord_id = NULL, discord_name = NULL, linked_at = NULL, dm_ok_at = NULL, telegram_id = NULL, telegram_username = NULL, telegram_name = NULL, telegram_linked_at = NULL, athhj_id = NULL WHERE id_hash = ?'
  ).bind(hash).run();
  const aid = (row && typeof row.athhj_id === 'string' && row.athhj_id) || fallbackAthhjId || null;
  if (aid) {
    await db().prepare(
      'UPDATE athhj_accounts SET discord_id = NULL, discord_name = NULL, telegram_id = NULL, telegram_username = NULL, telegram_name = NULL, unlinked_at = ?, updated_at = ? WHERE athhj_id = ?'
    ).bind(now, now, aid).run();
  }
}

export async function unlinkTelegramOnly(hash, fallbackAthhjId = null) {
  const row = await db().prepare('SELECT athhj_id FROM buyers WHERE id_hash = ?').bind(hash).first().catch(() => null);
  const now = Date.now();
  await db().prepare('UPDATE buyers SET telegram_id = NULL, telegram_username = NULL, telegram_name = NULL, telegram_linked_at = NULL WHERE id_hash = ?').bind(hash).run();
  const aid = (row && typeof row.athhj_id === 'string' && row.athhj_id) || fallbackAthhjId || null;
  if (aid) {
    await db().prepare('UPDATE athhj_accounts SET telegram_id = NULL, telegram_username = NULL, telegram_name = NULL, updated_at = ? WHERE athhj_id = ?').bind(now, aid).run();
  }
}

function randomFourDigits() {
  const u = new Uint32Array(1);
  crypto.getRandomValues(u);
  return String(u[0] % 10000).padStart(4, '0');
}

export async function generateUniqueAthhjId() {
  for (let i = 0; i < 40; i += 1) {
    const candidate = randomFourDigits();
    const exists = await db().prepare('SELECT 1 AS x FROM athhj_accounts WHERE athhj_id = ?').bind(candidate).first();
    if (!exists) return candidate;
  }
  for (let n = 0; n < 10000; n += 1) {
    const candidate = String(n).padStart(4, '0');
    const exists = await db().prepare('SELECT 1 AS x FROM athhj_accounts WHERE athhj_id = ?').bind(candidate).first();
    if (!exists) return candidate;
  }
  throw new Error('athhj_id pool exhausted');
}

export async function getAccountByAthhjId(athhjId) {
  if (!athhjId) return null;
  return db().prepare('SELECT * FROM athhj_accounts WHERE athhj_id = ?').bind(String(athhjId)).first();
}

export async function getAccountByTelegram(telegramId) {
  if (!telegramId) return null;
  return db().prepare('SELECT * FROM athhj_accounts WHERE telegram_id = ?').bind(String(telegramId)).first();
}

export async function getAccountByBuyerHash(buyerHash) {
  if (!buyerHash) return null;
  return db().prepare(
    `SELECT a.* FROM buyers b JOIN athhj_accounts a ON a.athhj_id = b.athhj_id WHERE b.id_hash = ?`
  ).bind(buyerHash).first();
}

// Lookup akun lewat Discord ID; jika user lama sudah pernah Authorize di tabel buyers sebelum migrasi 0007,
// lakukan migrasi malas (lazy migration) membuatkan athhj_id 4-digit + backfill order miliknya.
export async function getAccountByDiscord(discordId) {
  if (!discordId) return null;
  const did = String(discordId);
  const existing = await db().prepare('SELECT * FROM athhj_accounts WHERE discord_id = ?').bind(did).first();
  if (existing) return existing;

  const legacy = await db().prepare('SELECT * FROM buyers WHERE discord_id = ? LIMIT 1').bind(did).first();
  if (!legacy || !legacy.discord_id) return null;

  const athhjId = await generateUniqueAthhjId();
  const now = Date.now();
  const authSince = Number(legacy.linked_at || legacy.created_at || now);
  await db().batch([
    db().prepare(
      `INSERT INTO athhj_accounts (athhj_id, discord_id, discord_name, auth_since, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?5)`
    ).bind(athhjId, did, legacy.discord_name || null, authSince, now),
    db().prepare('UPDATE buyers SET athhj_id = ?1 WHERE discord_id = ?2').bind(athhjId, did),
    db().prepare('UPDATE orders SET athhj_id = ?1 WHERE athhj_id IS NULL AND (discord_id = ?2 OR buyer_hash = ?3)').bind(athhjId, did, legacy.id_hash),
  ]);
  return getAccountByAthhjId(athhjId);
}

async function backfillOrdersForAccount(athhjId, { discordId = null, buyerHash = null }) {
  if (!athhjId) return;
  if (discordId && buyerHash) {
    await db().prepare('UPDATE orders SET athhj_id = ?1 WHERE athhj_id IS NULL AND (discord_id = ?2 OR buyer_hash = ?3)').bind(athhjId, String(discordId), buyerHash).run();
  } else if (discordId) {
    await db().prepare('UPDATE orders SET athhj_id = ?1 WHERE athhj_id IS NULL AND discord_id = ?2').bind(athhjId, String(discordId)).run();
  } else if (buyerHash) {
    await db().prepare('UPDATE orders SET athhj_id = ?1 WHERE athhj_id IS NULL AND buyer_hash = ?2').bind(athhjId, buyerHash).run();
  }
}

async function mergeSeparateAccounts(targetAthhjId, sourceAccount, clearField, now) {
  const earlierSince = Math.min(Number(sourceAccount.auth_since || now), now);
  const stmts = [
    db().prepare('UPDATE orders SET athhj_id = ?1 WHERE athhj_id = ?2').bind(targetAthhjId, sourceAccount.athhj_id),
    db().prepare('UPDATE buyers SET athhj_id = ?1 WHERE athhj_id = ?2').bind(targetAthhjId, sourceAccount.athhj_id),
    db().prepare(`UPDATE athhj_accounts SET ${clearField} = NULL, unlinked_at = ?1, updated_at = ?1 WHERE athhj_id = ?2`).bind(now, sourceAccount.athhj_id),
    db().prepare('UPDATE athhj_accounts SET auth_since = MIN(auth_since, ?1), updated_at = ?2 WHERE athhj_id = ?3').bind(earlierSince, now, targetAthhjId),
  ];
  await db().batch(stmts);
}

// Tautkan Discord ke akun website (browser hash). Jika Telegram sudah tertaut di browser ini,
// otomatis mewarisi athhj_id dan auth_since yang identik.
export async function linkDiscordAccount(buyerHash, discordId, discordName, now = Date.now()) {
  const did = String(discordId);
  const name = discordName ? String(discordName).slice(0, 80) : null;
  const buyerRow = await db().prepare('SELECT * FROM buyers WHERE id_hash = ?').bind(buyerHash).first();
  const byBuyerAcc = buyerRow && buyerRow.athhj_id ? await getAccountByAthhjId(buyerRow.athhj_id) : null;
  const byDiscordAcc = await getAccountByDiscord(did);

  let targetAthhjId = null;

  if (byBuyerAcc && (byBuyerAcc.telegram_id || byBuyerAcc.discord_id)) {
    if (byDiscordAcc && byDiscordAcc.athhj_id !== byBuyerAcc.athhj_id) {
      if (byDiscordAcc.telegram_id && byBuyerAcc.telegram_id && byDiscordAcc.telegram_id !== byBuyerAcc.telegram_id) {
        return { ok: false, reason: 'discord_conflict' };
      }
      if (byDiscordAcc.telegram_id && !byBuyerAcc.telegram_id) {
        // Adopsi athhj_id milik akun Discord yang sudah punya Telegram, atau gabungkan jika buyer tidak punya Telegram.
        targetAthhjId = byDiscordAcc.athhj_id;
      } else {
        targetAthhjId = byBuyerAcc.athhj_id;
        await mergeSeparateAccounts(targetAthhjId, byDiscordAcc, 'discord_id = NULL, discord_name', now);
      }
    } else {
      targetAthhjId = byBuyerAcc.athhj_id;
    }
  } else if (byDiscordAcc) {
    targetAthhjId = byDiscordAcc.athhj_id;
  } else {
    targetAthhjId = await generateUniqueAthhjId();
    await db().prepare(
      `INSERT INTO athhj_accounts (athhj_id, discord_id, discord_name, auth_since, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?4, ?4)`
    ).bind(targetAthhjId, did, name, now).run();
  }

  await db().batch([
    db().prepare(
      `UPDATE athhj_accounts
       SET discord_id = ?1, discord_name = ?2, unlinked_at = NULL, updated_at = ?3
       WHERE athhj_id = ?4`
    ).bind(did, name, now, targetAthhjId),
    db().prepare(
      `INSERT INTO buyers (id_hash, discord_id, discord_name, linked_at, dm_ok_at, created_at, athhj_id)
       VALUES (?1, ?2, ?3, ?4, NULL, ?4, ?5)
       ON CONFLICT(id_hash) DO UPDATE SET
         discord_id = excluded.discord_id,
         discord_name = excluded.discord_name,
         linked_at = excluded.linked_at,
         dm_ok_at = NULL,
         athhj_id = excluded.athhj_id`
    ).bind(buyerHash, did, name, now, targetAthhjId),
  ]);

  await backfillOrdersForAccount(targetAthhjId, { discordId: did, buyerHash });
  return { ok: true, account: await getAccountByAthhjId(targetAthhjId) };
}

// Tautkan Telegram ke akun website (browser hash). Jika Discord sudah tertaut di browser ini,
// otomatis mewarisi athhj_id dan auth_since yang identik.
export async function linkTelegramAccount(buyerHash, telegramId, telegramUsername, telegramName, now = Date.now()) {
  const tid = String(telegramId);
  const uname = telegramUsername ? String(telegramUsername).replace(/^@/, '').slice(0, 80) : null;
  const tname = telegramName ? String(telegramName).slice(0, 80) : null;
  const buyerRow = buyerHash ? await db().prepare('SELECT * FROM buyers WHERE id_hash = ?').bind(buyerHash).first() : null;
  const byBuyerAcc = buyerRow && buyerRow.athhj_id ? await getAccountByAthhjId(buyerRow.athhj_id) : null;
  const byTgAcc = await getAccountByTelegram(tid);

  let targetAthhjId = null;

  if (byBuyerAcc && (byBuyerAcc.discord_id || byBuyerAcc.telegram_id)) {
    if (byTgAcc && byTgAcc.athhj_id !== byBuyerAcc.athhj_id) {
      if (byTgAcc.discord_id && byBuyerAcc.discord_id && byTgAcc.discord_id !== byBuyerAcc.discord_id) {
        return { ok: false, reason: 'telegram_conflict' };
      }
      if (byTgAcc.discord_id && !byBuyerAcc.discord_id) {
        targetAthhjId = byTgAcc.athhj_id;
      } else {
        targetAthhjId = byBuyerAcc.athhj_id;
        await mergeSeparateAccounts(targetAthhjId, byTgAcc, 'telegram_id = NULL, telegram_username = NULL, telegram_name', now);
      }
    } else {
      targetAthhjId = byBuyerAcc.athhj_id;
    }
  } else if (byTgAcc) {
    targetAthhjId = byTgAcc.athhj_id;
  } else {
    targetAthhjId = await generateUniqueAthhjId();
    await db().prepare(
      `INSERT INTO athhj_accounts (athhj_id, telegram_id, telegram_username, telegram_name, auth_since, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?5)`
    ).bind(targetAthhjId, tid, uname, tname, now).run();
  }

  const stmts = [
    db().prepare(
      `UPDATE athhj_accounts
       SET telegram_id = ?1, telegram_username = ?2, telegram_name = ?3, unlinked_at = NULL, updated_at = ?4
       WHERE athhj_id = ?5`
    ).bind(tid, uname, tname, now, targetAthhjId),
  ];

  if (buyerHash) {
    stmts.push(
      db().prepare(
        `INSERT INTO buyers (id_hash, telegram_id, telegram_username, telegram_name, telegram_linked_at, created_at, athhj_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?6)
         ON CONFLICT(id_hash) DO UPDATE SET
           telegram_id = excluded.telegram_id,
           telegram_username = excluded.telegram_username,
           telegram_name = excluded.telegram_name,
           telegram_linked_at = excluded.telegram_linked_at,
           athhj_id = excluded.athhj_id`
      ).bind(buyerHash, tid, uname, tname, now, targetAthhjId)
    );
  }
  await db().batch(stmts);
  await backfillOrdersForAccount(targetAthhjId, { buyerHash });
  return { ok: true, account: await getAccountByAthhjId(targetAthhjId) };
}

export async function createTelegramLinkToken(buyerHash, ttlMs = 10 * 60 * 1000, now = Date.now()) {
  const token = randomHex(12);
  await db().prepare(
    'INSERT INTO telegram_link_tokens (token, buyer_hash, expires_at, created_at) VALUES (?, ?, ?, ?)'
  ).bind(token, buyerHash, now + ttlMs, now).run();
  return token;
}

export async function consumeTelegramLinkToken(token, now = Date.now()) {
  if (!token || !/^[a-f0-9]{16,64}$/i.test(String(token))) return null;
  const row = await db().prepare(
    'SELECT * FROM telegram_link_tokens WHERE token = ? AND used_at IS NULL AND expires_at > ?'
  ).bind(String(token), now).first();
  if (!row) return null;
  const r = await db().prepare(
    'UPDATE telegram_link_tokens SET used_at = ? WHERE token = ? AND used_at IS NULL'
  ).bind(now, row.token).run();
  if (!r.meta.changes) return null;
  return row;
}

// Putuskan seluruh tautan Discord & Telegram dari akun website (athhj_id dipertahankan sebagai tombstones agar ID tidak didaur ulang).
export async function unlinkAccountAll(athhjId, now = Date.now()) {
  if (!athhjId) return false;
  const id = String(athhjId);
  await db().batch([
    db().prepare(
      `UPDATE athhj_accounts
       SET discord_id = NULL, discord_name = NULL,
           telegram_id = NULL, telegram_username = NULL, telegram_name = NULL,
           unlinked_at = ?1, updated_at = ?1
       WHERE athhj_id = ?2`
    ).bind(now, id),
    db().prepare(
      `UPDATE buyers
       SET discord_id = NULL, discord_name = NULL, linked_at = NULL, dm_ok_at = NULL,
           telegram_id = NULL, telegram_username = NULL, telegram_name = NULL, telegram_linked_at = NULL,
           athhj_id = NULL
       WHERE athhj_id = ?1`
    ).bind(id),
    db().prepare('DELETE FROM otp_challenges WHERE athhj_id = ? AND used_at IS NULL').bind(id),
  ]);
  return true;
}

export async function getOrdersByAthhjId(athhjId, discordId = null, buyerHash = null, limit = 50) {
  const { results } = await db().prepare(
    `SELECT * FROM orders
     WHERE (?1 IS NOT NULL AND athhj_id = ?1)
        OR (?2 IS NOT NULL AND discord_id = ?2)
        OR (?3 IS NOT NULL AND athhj_id IS NULL AND discord_id IS NULL AND buyer_hash = ?3)
     ORDER BY created_at DESC LIMIT ?4`
  ).bind(athhjId || null, discordId || null, buyerHash || null, limit).all();
  return results;
}

export async function isAccountOrderOwner(order, account) {
  if (!order || !account) return false;
  if (order.discord_id) {
    return Boolean(account.discord_id) && order.discord_id === account.discord_id;
  }
  if (order.athhj_id && account.athhj_id) return order.athhj_id === account.athhj_id;
  if (order.buyer_hash && account.athhj_id) {
    const r = await db().prepare('SELECT 1 AS x FROM buyers WHERE id_hash = ? AND athhj_id = ?').bind(order.buyer_hash, account.athhj_id).first();
    if (r) return true;
  }
  if (account.discord_id) return isOrderOwner(order, account.discord_id);
  return false;
}

export async function resolveOrderAthhjId(order) {
  if (!order) return null;
  if (order.athhj_id) return order.athhj_id;
  if (order.discord_id) {
    const acc = await getAccountByDiscord(order.discord_id).catch(() => null);
    if (acc && acc.athhj_id) return acc.athhj_id;
  }
  if (order.buyer_hash) {
    const acc = await getAccountByBuyerHash(order.buyer_hash).catch(() => null);
    if (acc && acc.athhj_id) return acc.athhj_id;
  }
  return null;
}

// ── Cross-App OTP 4 Huruf ────────────────────────────────────────────────────

export async function insertOtpChallenge({ id, athhjId, invoice, codeHash, channel, targetId, expiresAt, createdAt = Date.now() }) {
  await db().batch([
    db().prepare('UPDATE otp_challenges SET used_at = ?1 WHERE athhj_id = ?2 AND channel = ?3 AND used_at IS NULL').bind(createdAt, athhjId, channel),
    db().prepare(
      `INSERT INTO otp_challenges (id, athhj_id, invoice, code_hash, channel, target_id, attempts, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`
    ).bind(id, athhjId, invoice, codeHash, channel, String(targetId), expiresAt, createdAt),
  ]);
}

export async function getOtpChallengeById(id) {
  return db().prepare('SELECT * FROM otp_challenges WHERE id = ?').bind(id).first();
}

export async function getLatestActiveOtp(channel, targetId, now = Date.now()) {
  return db().prepare(
    `SELECT * FROM otp_challenges
     WHERE channel = ? AND target_id = ? AND used_at IS NULL AND expires_at > ?
     ORDER BY created_at DESC LIMIT 1`
  ).bind(channel, String(targetId), now).first();
}

export async function incrementOtpAttempt(id) {
  await db().prepare('UPDATE otp_challenges SET attempts = attempts + 1 WHERE id = ?').bind(id).run();
}

export async function consumeOtpChallenge(id, now = Date.now()) {
  const r = await db().prepare('UPDATE otp_challenges SET used_at = ? WHERE id = ? AND used_at IS NULL').bind(now, id).run();
  return r.meta.changes > 0;
}

export async function cleanupExpiredSyncTokens(now = Date.now()) {
  await db().batch([
    db().prepare('DELETE FROM telegram_link_tokens WHERE expires_at <= ?').bind(now - 3600 * 1000),
    db().prepare('DELETE FROM otp_challenges WHERE expires_at <= ?').bind(now - 3600 * 1000),
  ]);
}

// ── Pencabutan & Penggantian Key (/revoke) ───────────────────────────────────

export async function findStockByRawKey(rawKey) {
  const hash = await sha256Hex('stock:' + String(rawKey).trim());
  return db().prepare('SELECT * FROM stock WHERE key_hash = ?').bind(hash).first();
}

export async function revokeOrderKeysAndReplace({ order, specificStockId = null, replacementKey = null, now = Date.now() }) {
  const { results: soldRows } = specificStockId
    ? await db().prepare("SELECT * FROM stock WHERE id = ? AND order_id = ? AND status = 'sold'").bind(specificStockId, order.id).all()
    : await db().prepare("SELECT * FROM stock WHERE order_id = ? AND status = 'sold' ORDER BY rowid").bind(order.id).all();

  if (!soldRows.length) {
    return { revokedCount: 0, replacedCount: 0, revokedHints: [], replacedHints: [], replacementKeys: [] };
  }

  const revokedHints = soldRows.map((r) => r.hint);
  const stmts = soldRows.map((r) =>
    db().prepare("UPDATE stock SET status = 'revoked', key_enc = '' WHERE id = ? AND status = 'sold'").bind(r.id)
  );
  await db().batch(stmts);

  const replacementKeys = [];
  const replacedHints = [];

  if (replacementKey) {
    const clean = String(replacementKey).trim();
    const keyHash = await sha256Hex('stock:' + clean);
    const dup = await db().prepare('SELECT 1 AS x FROM stock WHERE key_hash = ?').bind(keyHash).first();
    if (dup) {
      await db().prepare("UPDATE orders SET delivered = (SELECT COUNT(*) FROM stock WHERE order_id = ? AND status = 'sold') WHERE id = ?").bind(order.id, order.id).run();
      return { revokedCount: soldRows.length, replacedCount: 0, revokedHints, replacedHints, replacementKeys, duplicateReplacement: true };
    }
    const hint = hintOf(clean);
    const enc = await encryptStock(clean);
    await db().prepare(
      `INSERT INTO stock (id, product_id, key_enc, key_hash, hint, batch, status, order_id, created_at, sold_at)
       VALUES (?, ?, ?, ?, ?, 'revoke-replace', 'sold', ?, ?, ?)`
    ).bind(randomHex(12), soldRows[0].product_id, enc, keyHash, hint, order.id, now, now).run();
    replacementKeys.push(clean);
    replacedHints.push(hint);
  } else {
    const byProd = {};
    for (const r of soldRows) byProd[r.product_id] = (byProd[r.product_id] || 0) + 1;
    for (const [pid, need] of Object.entries(byProd)) {
      const { results: candidates } = await db().prepare(
        "SELECT id, key_enc, hint FROM stock WHERE product_id = ? AND status = 'available' ORDER BY rowid LIMIT ?"
      ).bind(pid, need).all();
      if (!candidates.length) continue;
      const pickStmts = candidates.map((c) =>
        db().prepare("UPDATE stock SET status = 'sold', order_id = ?1, sold_at = ?2 WHERE id = ?3 AND status = 'available'").bind(order.id, now, c.id)
      );
      const res = await db().batch(pickStmts);
      for (let idx = 0; idx < candidates.length; idx += 1) {
        if (res[idx] && res[idx].meta && res[idx].meta.changes > 0) {
          replacedHints.push(candidates[idx].hint);
          try { replacementKeys.push(await decryptStock(candidates[idx].key_enc)); } catch { /* skip */ }
        }
      }
    }
  }

  await db().prepare("UPDATE orders SET delivered = (SELECT COUNT(*) FROM stock WHERE order_id = ? AND status = 'sold') WHERE id = ?").bind(order.id, order.id).run();
  return {
    revokedCount: soldRows.length,
    replacedCount: replacedHints.length,
    revokedHints,
    replacedHints,
    replacementKeys,
  };
}

export async function revokeUnassignedStock(stockId) {
  const r = await db().prepare("UPDATE stock SET status = 'revoked', key_enc = '', order_id = NULL WHERE id = ? AND status IN ('available', 'reserved')").bind(stockId).run();
  return r.meta.changes > 0;
}

// ── Pengiriman key lewat DM Discord (order > 50 key) ──────────────────────────
// Klaim bersifat lease: hanya satu pemanggil yang lolos sampai discord_next_at lewat, jadi webhook, polling, dan cron tidak mengirim dobel.
// Return jumlah percobaan (>= 1) kalau berhasil klaim, 0 kalau tidak.
export async function claimDiscord(orderId, now = Date.now()) {
  const r = await db().prepare(
    `UPDATE orders SET discord_attempts = discord_attempts + 1, discord_next_at = ?1
     WHERE id = ?2 AND status = 'paid' AND discord_id IS NOT NULL AND discord_sent_at IS NULL AND deleted_at IS NULL AND delivered >= qty
       AND (discord_next_at IS NULL OR discord_next_at <= ?3)`
  ).bind(now + 2 * 60 * 1000, orderId, now).run();
  if (!r.meta.changes) return 0;
  const row = await db().prepare('SELECT discord_attempts AS n FROM orders WHERE id = ?').bind(orderId).first();
  return Number(row && row.n) || 1;
}

export async function markDiscordSent(orderId, now = Date.now()) {
  await db().prepare('UPDATE orders SET discord_sent_at = ?, discord_next_at = NULL WHERE id = ?').bind(now, orderId).run();
}

export async function setDiscordRetry(orderId, at) {
  await db().prepare('UPDATE orders SET discord_next_at = ? WHERE id = ? AND discord_sent_at IS NULL').bind(at, orderId).run();
}

export async function discordDue(now = Date.now(), limit = 5) {
  const { results } = await db().prepare(
    `SELECT id FROM orders WHERE status = 'paid' AND discord_id IS NOT NULL AND discord_sent_at IS NULL AND deleted_at IS NULL AND delivered >= qty
       AND discord_attempts < 12 AND (discord_next_at IS NULL OR discord_next_at <= ?) ORDER BY paid_at LIMIT ?`
  ).bind(now, limit).all();
  return results.map((r) => r.id);
}

// Tombol "Kirim ulang ke Discord": mulai dari nol, tapi tidak boleh kalau barusan terkirim (jeda 60 detik).
export async function requeueDiscord(orderId, now = Date.now()) {
  const r = await db().prepare(
    `UPDATE orders SET discord_sent_at = NULL, discord_attempts = 0, discord_next_at = NULL
     WHERE id = ?1 AND status = 'paid' AND discord_id IS NOT NULL AND deleted_at IS NULL AND delivered >= qty AND (discord_sent_at IS NULL OR discord_sent_at <= ?2)`
  ).bind(orderId, now - 60 * 1000).run();
  return r.meta.changes > 0;
}

// Pemilik order untuk perintah bot /keys: jika order sudah terikat ke discord_id, wajib cocok; fallback buyer_hash hanya untuk order yang belum punya discord_id.
export async function isOrderOwner(order, discordId) {
  if (!order || !discordId) return false;
  if (order.discord_id) return order.discord_id === discordId;
  if (!order.buyer_hash) return false;
  const r = await db().prepare('SELECT 1 AS x FROM buyers WHERE id_hash = ? AND discord_id = ?').bind(order.buyer_hash, discordId).first();
  return !!r;
}

// ── Batch stok (bot /remove) ──────────────────────────────────────────────────

// Semua batch (terbaru dulu): jumlah tersedia / ditahan / terjual.
export async function listBatches(limit = 26) {
  const { results } = await db().prepare(
    `SELECT product_id, batch,
            SUM(CASE WHEN status = 'available' THEN 1 ELSE 0 END) AS avail,
            SUM(CASE WHEN status = 'reserved' THEN 1 ELSE 0 END) AS reserved,
            SUM(CASE WHEN status IN ('sold', 'purged') THEN 1 ELSE 0 END) AS sold,
            MAX(created_at) AS last
     FROM stock WHERE batch IS NOT NULL GROUP BY product_id, batch ORDER BY last DESC LIMIT ?`
  ).bind(limit).all();
  return results.map((r) => ({ product_id: r.product_id, batch: r.batch, avail: Number(r.avail) || 0, reserved: Number(r.reserved) || 0, sold: Number(r.sold) || 0 }));
}

export async function countBatchAvailable(productId, batch) {
  const r = await db().prepare("SELECT COUNT(*) AS n FROM stock WHERE product_id = ? AND batch = ? AND status = 'available'").bind(productId, batch).first();
  return Number(r && r.n) || 0;
}

// Hapus key yang masih tersedia di satu batch. Key yang sudah terjual atau sedang ditahan order TIDAK disentuh.
// Baris dihapus penuh, jadi key yang sama bisa dimasukkan lagi lewat /input. Return jumlah key dihapus.
export async function removeBatch(productId, batch) {
  const r = await db().prepare("DELETE FROM stock WHERE product_id = ? AND batch = ? AND status = 'available'").bind(productId, batch).run();
  return r.meta.changes;
}

// Order yang dibeli dari browser ini (dibuktikan lewat token order) ditempelkan ke identitas pembeli, supaya /keys dan riwayat mengenalinya.
export async function claimOrdersForBuyer(tokenHashes, buyerHash) {
  if (!tokenHashes.length) return 0;
  const r = await db().prepare(`UPDATE orders SET buyer_hash = ? WHERE buyer_hash IS NULL AND token_hash IN (${marks(tokenHashes.length)})`).bind(buyerHash, ...tokenHashes).run();
  return r.meta.changes;
}

// Arahkan pengiriman key sebuah order lunas ke akun Discord pembeli (dari nol). Return true kalau ada yang berubah.
export async function attachDiscord(orderId, discordId, buyerHash) {
  const r = await db().prepare(
    `UPDATE orders SET discord_id = ?1, buyer_hash = COALESCE(buyer_hash, ?2), discord_sent_at = NULL, discord_attempts = 0, discord_next_at = NULL
     WHERE id = ?3 AND status = 'paid' AND deleted_at IS NULL AND (discord_id IS NULL OR discord_id != ?1)`
  ).bind(discordId, buyerHash, orderId).run();
  return r.meta.changes > 0;
}

let tgMsgTableReady = false;
async function ensureOrderTgMsgTable() {
  if (tgMsgTableReady) return;
  try {
    await db().prepare(
      `CREATE TABLE IF NOT EXISTS order_tg_msgs (
         order_id   TEXT PRIMARY KEY,
         chat_id    TEXT NOT NULL,
         message_id INTEGER NOT NULL,
         created_at INTEGER NOT NULL
       )`
    ).run();
    tgMsgTableReady = true;
  } catch { /* fallback to explicit migration */ }
}

export async function saveOrderTgMsg(orderId, chatId, messageId, now = Date.now()) {
  if (!orderId || !chatId || !messageId) return;
  await ensureOrderTgMsgTable();
  await db().prepare(
    'INSERT OR REPLACE INTO order_tg_msgs (order_id, chat_id, message_id, created_at) VALUES (?, ?, ?, ?)'
  ).bind(orderId, String(chatId), Number(messageId), now).run();
}

export async function getOrderTgMsg(orderId) {
  if (!orderId) return null;
  await ensureOrderTgMsgTable();
  return db().prepare('SELECT * FROM order_tg_msgs WHERE order_id = ?').bind(orderId).first();
}

const shopConfigReadyDbs = new WeakSet();
async function ensureShopConfigTable() {
  const d = db();
  if (shopConfigReadyDbs.has(d)) return;
  try {
    await d.prepare(
      `CREATE TABLE IF NOT EXISTS shop_config (
         key        TEXT PRIMARY KEY,
         value      TEXT NOT NULL,
         updated_at INTEGER NOT NULL
       )`
    ).run();
    shopConfigReadyDbs.add(d);
  } catch { /* fallback to explicit migration or minimal mock */ }
}

export async function getShopConfig(key) {
  if (!key) return null;
  try {
    await ensureShopConfigTable();
    return await db().prepare('SELECT value, updated_at FROM shop_config WHERE key = ?').bind(String(key)).first();
  } catch {
    return null;
  }
}

export async function setShopConfig(key, value, now = Date.now()) {
  if (!key) return;
  await ensureShopConfigTable();
  await db().prepare(
    `INSERT INTO shop_config (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).bind(String(key), String(value), now).run();
}

export async function getUsdIdrRate() {
  const row = await getShopConfig('usd_idr_rate');
  const dbVal = Number(row && row.value);
  if (Number.isFinite(dbVal)) {
    const rounded = Math.round(dbVal);
    if (rounded >= MIN_USD_IDR_RATE && rounded <= MAX_USD_IDR_RATE) return rounded;
  }
  const envVal = Number(env && env.USD_IDR_RATE);
  if (Number.isFinite(envVal)) {
    const rounded = Math.round(envVal);
    if (rounded >= MIN_USD_IDR_RATE && rounded <= MAX_USD_IDR_RATE) return rounded;
  }
  return DEFAULT_USD_IDR_RATE;
}

export async function setUsdIdrRate(rate, now = Date.now()) {
  const n = Number(rate);
  if (!Number.isFinite(n)) throw new Error('Kurs tidak valid');
  const rounded = Math.round(n);
  if (rounded < MIN_USD_IDR_RATE || rounded > MAX_USD_IDR_RATE) {
    throw new Error(`Kurs harus antara ${MIN_USD_IDR_RATE} dan ${MAX_USD_IDR_RATE}`);
  }
  await setShopConfig('usd_idr_rate', String(rounded), now);
  return rounded;
}

function normalizeGrosirRules(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [pid, arr] of Object.entries(raw)) {
    if (!PRODUCTS[pid] || !Array.isArray(arr)) continue;
    const byMin = new Map();
    for (const item of arr) {
      const minQty = Number(item && item.min_qty);
      const price = Number(item && item.price);
      if (!Number.isInteger(minQty) || minQty < 2 || minQty > MAX_QTY) continue;
      if (!Number.isFinite(price) || price < 1) continue;
      byMin.set(minQty, { min_qty: minQty, price: Math.round(price) });
    }
    if (byMin.size) {
      out[pid] = Array.from(byMin.values()).sort((a, b) => a.min_qty - b.min_qty);
    }
  }
  return out;
}

export async function getGrosirRules() {
  const row = await getShopConfig('grosir_rules');
  if (!row || !row.value) return {};
  try {
    return normalizeGrosirRules(JSON.parse(row.value));
  } catch {
    return {};
  }
}

export async function setGrosirRule(productId, minQty, price, now = Date.now()) {
  if (!PRODUCTS[productId]) throw new Error('Produk tidak dikenal');
  const mq = Number(minQty);
  const pr = Number(price);
  if (!Number.isInteger(mq) || mq < 2 || mq > MAX_QTY) {
    throw new Error(`Minimal beli harus bilangan bulat antara 2 dan ${MAX_QTY}`);
  }
  if (!Number.isFinite(pr) || pr < 1) {
    throw new Error('Harga grosir harus >= 1');
  }
  const roundedPrice = Math.round(pr);
  const rules = await getGrosirRules();
  const list = Array.isArray(rules[productId]) ? [...rules[productId]] : [];
  const existing = list.find((t) => t.min_qty === mq);
  const previousPrice = existing ? existing.price : null;
  const nextList = list.filter((t) => t.min_qty !== mq);
  nextList.push({ min_qty: mq, price: roundedPrice });
  nextList.sort((a, b) => a.min_qty - b.min_qty);
  rules[productId] = nextList;
  await setShopConfig('grosir_rules', JSON.stringify(rules), now);
  return { rules, tiers: nextList, previousPrice };
}

export async function deleteGrosirRule(productId, minQty = null, now = Date.now()) {
  const rules = await getGrosirRules();
  let removedCount = 0;
  if (productId === 'all') {
    removedCount = Object.values(rules).reduce((s, arr) => s + arr.length, 0);
    if (removedCount > 0) await setShopConfig('grosir_rules', '{}', now);
    return { removedCount, rules: {}, tiers: [] };
  }
  if (!PRODUCTS[productId]) throw new Error('Produk tidak dikenal');
  const cur = Array.isArray(rules[productId]) ? rules[productId] : [];
  if (!cur.length) return { removedCount: 0, rules, tiers: [] };
  if (minQty != null) {
    const mq = Number(minQty);
    const next = cur.filter((t) => t.min_qty !== mq);
    removedCount = cur.length - next.length;
    if (next.length) rules[productId] = next;
    else delete rules[productId];
  } else {
    removedCount = cur.length;
    delete rules[productId];
  }
  if (removedCount > 0) {
    await setShopConfig('grosir_rules', JSON.stringify(rules), now);
  }
  return { removedCount, rules, tiers: rules[productId] || [] };
}

export async function listRecentPaidOrders(limit = 7) {
  const n = Math.max(1, Math.min(20, Math.round(Number(limit) || 7)));
  const { results } = await db().prepare(
    `SELECT o.invoice_number, o.amount, o.pay_amount, o.payment_method, o.items, o.paid_at, o.created_at, o.discord_id,
            COALESCE(
              NULLIF(TRIM(a.discord_name), ''),
              NULLIF(TRIM(b.discord_name), ''),
              NULLIF(TRIM(a.telegram_name), ''),
              NULLIF(TRIM(b.telegram_name), ''),
              NULLIF(TRIM(a.telegram_username), ''),
              NULLIF(TRIM(b.telegram_username), '')
            ) AS buyer_name
     FROM orders o
     LEFT JOIN athhj_accounts a
       ON (o.athhj_id IS NOT NULL AND a.athhj_id = o.athhj_id)
       OR (o.athhj_id IS NULL AND o.discord_id IS NOT NULL AND a.discord_id = o.discord_id)
     LEFT JOIN buyers b
       ON o.buyer_hash IS NOT NULL AND b.id_hash = o.buyer_hash
     WHERE o.status = 'paid'
     ORDER BY o.paid_at DESC, o.created_at DESC
     LIMIT ?`
  ).bind(n).all();
  return results || [];
}

// Item order: [{ p, qty, unit, mt }]. Order lama (tanpa kolom items) dianggap satu item.
export const itemsOf = (o) => {
  try { const a = o.items ? JSON.parse(o.items) : null; if (Array.isArray(a) && a.length) return a; } catch { /* pakai fallback */ }
  return [{ p: o.product_id, qty: o.qty }];
};

// ── MasTumbas Seller API v1: sales, cache produk, webhook idempotency, & mt_vault ──

export async function setOrderMtReserved(orderId, mtReservedItems) {
  const val = Array.isArray(mtReservedItems) && mtReservedItems.length ? JSON.stringify(mtReservedItems) : null;
  await db().prepare('UPDATE orders SET mt_reserved_items = ? WHERE id = ?').bind(val, orderId).run();
}

export async function deliveredCountsByProduct(orderId) {
  const { results } = await db().prepare(
    "SELECT product_id, COUNT(*) AS n FROM stock WHERE order_id = ? AND status = 'sold' GROUP BY product_id"
  ).bind(orderId).all();
  const out = {};
  for (const r of results || []) out[r.product_id] = Number(r.n) || 0;
  return out;
}

export async function listMtProductCache() {
  try {
    const { results } = await db().prepare('SELECT * FROM mt_product_cache').all();
    return results || [];
  } catch {
    return [];
  }
}

export async function getMtProductCacheMap() {
  const rows = await listMtProductCache();
  const out = {};
  for (const r of rows) if (r && r.product_id) out[r.product_id] = r;
  return out;
}

export async function upsertMtProductCache({
  productId,
  mtProductId,
  mtVariantId = null,
  mtVariantName = null,
  mtSlug,
  availableQty = 0,
  reservedQty = 0,
  deliveredQty = 0,
  now = Date.now(),
}) {
  await db().prepare(
    `INSERT INTO mt_product_cache
       (product_id, mt_product_id, mt_variant_id, mt_variant_name, mt_slug, available_qty, reserved_qty, delivered_qty, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
     ON CONFLICT(product_id) DO UPDATE SET
       mt_product_id = excluded.mt_product_id,
       mt_variant_id = COALESCE(excluded.mt_variant_id, mt_product_cache.mt_variant_id),
       mt_variant_name = COALESCE(excluded.mt_variant_name, mt_product_cache.mt_variant_name),
       mt_slug = excluded.mt_slug,
       available_qty = excluded.available_qty,
       reserved_qty = excluded.reserved_qty,
       delivered_qty = excluded.delivered_qty,
       updated_at = excluded.updated_at`
  ).bind(
    productId, mtProductId, mtVariantId || null, mtVariantName || null, mtSlug,
    Math.max(0, Math.round(Number(availableQty) || 0)),
    Math.max(0, Math.round(Number(reservedQty) || 0)),
    Math.max(0, Math.round(Number(deliveredQty) || 0)),
    now
  ).run();
}

export async function setMtCachedStock(productId, availableQty, now = Date.now()) {
  await db().prepare(
    'UPDATE mt_product_cache SET available_qty = ?, updated_at = ? WHERE product_id = ?'
  ).bind(Math.max(0, Math.round(Number(availableQty) || 0)), now, productId).run();
}

export async function adjustMtCachedStock(productId, delta, now = Date.now()) {
  const d = Math.round(Number(delta) || 0);
  if (!d) return;
  await db().prepare(
    'UPDATE mt_product_cache SET available_qty = MAX(0, available_qty + ?1), updated_at = ?2 WHERE product_id = ?3'
  ).bind(d, now, productId).run();
}

export async function setMtVaultCutoff(productId, cutoffMs, now = Date.now()) {
  await db().prepare(
    'UPDATE mt_product_cache SET vault_cutoff_at = ?, updated_at = ? WHERE product_id = ?'
  ).bind(Number(cutoffMs) || now, now, productId).run();
}

const vaultUsableMem = new WeakMap(); // fallback cache per db instance bila kolom usable_vault_qty (0012) belum dimigrasi
const VAULT_FALLBACK_MEM_MS = 5 * 60 * 1000;

function invalidateVaultUsableMem() {
  try { vaultUsableMem.delete(db()); } catch { /* abaikan */ }
}

export async function setMtVaultUsableCount(productId, usableQty, now = Date.now()) {
  if (!productId) return false;
  const n = Math.max(0, Math.round(Number(usableQty) || 0));
  invalidateVaultUsableMem();
  try {
    const r = await db().prepare(
      'UPDATE mt_product_cache SET usable_vault_qty = ?1, updated_at = ?2 WHERE product_id = ?3'
    ).bind(n, now, productId).run();
    return Number(r?.meta?.changes || 0) > 0;
  } catch {
    return false;
  }
}

export async function adjustMtVaultUsable(productId, delta, now = Date.now()) {
  const d = Math.round(Number(delta) || 0);
  if (!productId || !d) return;
  invalidateVaultUsableMem();
  try {
    await db().prepare(
      'UPDATE mt_product_cache SET usable_vault_qty = CASE WHEN usable_vault_qty IS NOT NULL THEN MAX(0, usable_vault_qty + ?1) ELSE NULL END, updated_at = ?2 WHERE product_id = ?3'
    ).bind(d, now, productId).run();
  } catch { /* kolom usable_vault_qty belum dimigrasi */ }
}

export async function mtVaultUsableCountForProduct(productId) {
  if (!productId) return 0;
  try {
    const r = await db().prepare(
      `SELECT COUNT(*) AS usable
       FROM (
         SELECT mt_label, suffix4
         FROM stock
         WHERE product_id = ?1 AND status = 'mt_vault' AND mt_label IS NOT NULL AND suffix4 IS NOT NULL
         GROUP BY mt_label, suffix4
         HAVING COUNT(*) = 1
         UNION ALL
         SELECT NULL AS mt_label, suffix4
         FROM stock
         WHERE product_id = ?1 AND status = 'mt_vault' AND mt_label IS NULL AND suffix4 IS NOT NULL
         GROUP BY suffix4
         HAVING COUNT(*) = 1
       )`
    ).bind(productId).first();
    return Number(r && r.usable) || 0;
  } catch {
    return 0;
  }
}

async function mtVaultUsableCountForLabel(productId, mtLabel) {
  if (!productId || !mtLabel) return 0;
  try {
    const r = await db().prepare(
      `SELECT COUNT(*) AS usable
       FROM (
         SELECT suffix4
         FROM stock
         WHERE product_id = ?1 AND status = 'mt_vault' AND mt_label = ?2 AND suffix4 IS NOT NULL
         GROUP BY suffix4
         HAVING COUNT(*) = 1
       )`
    ).bind(productId, mtLabel).first();
    return Number(r && r.usable) || 0;
  } catch {
    return 0;
  }
}

export async function mtVaultUsableCounts() {
  try {
    const { results } = await db().prepare(
      `SELECT product_id, COUNT(*) AS usable
       FROM (
         SELECT product_id, mt_label, suffix4
         FROM stock
         WHERE status = 'mt_vault' AND mt_label IS NOT NULL AND suffix4 IS NOT NULL
         GROUP BY product_id, mt_label, suffix4
         HAVING COUNT(*) = 1
         UNION ALL
         SELECT product_id, NULL AS mt_label, suffix4
         FROM stock
         WHERE status = 'mt_vault' AND mt_label IS NULL AND suffix4 IS NOT NULL
         GROUP BY product_id, suffix4
         HAVING COUNT(*) = 1
       )
       GROUP BY product_id`
    ).all();
    const out = {};
    for (const r of results || []) out[r.product_id] = Number(r.usable) || 0;
    return out;
  } catch {
    return {};
  }
}

export async function recountAllMtVaultUsable(now = Date.now()) {
  const counts = await mtVaultUsableCounts();
  const rows = await listMtProductCache();
  for (const r of rows) {
    if (!r || !r.product_id) continue;
    await setMtVaultUsableCount(r.product_id, Number(counts[r.product_id]) || 0, now);
  }
  return counts;
}

export async function pendingMtSoftReservedCounts(now = Date.now()) {
  try {
    const { results } = await db().prepare(
      "SELECT mt_reserved_items FROM orders WHERE status = 'pending' AND expires_at > ? AND mt_reserved_items IS NOT NULL"
    ).bind(now).all();
    const out = {};
    for (const r of results || []) {
      if (!r || !r.mt_reserved_items) continue;
      let arr;
      try { arr = JSON.parse(r.mt_reserved_items); } catch { continue; }
      if (!Array.isArray(arr)) continue;
      for (const it of arr) {
        if (!it || !it.p) continue;
        const q = Math.max(0, Math.round(Number(it.qty) || 0));
        if (q > 0) out[it.p] = (out[it.p] || 0) + q;
      }
    }
    return out;
  } catch {
    return {};
  }
}

// Ringkasan stok gabungan per produk:
//   web          = stok web D1 (status='available'), selalu diprioritaskan pertama
//   mtLive       = stok live MasTumbas di mt_product_cache
//   mtVault      = stok mt_vault D1 dengan suffix4 unik (dibaca dari mt_product_cache.usable_vault_qty, tanpa full-scan stock!)
//   mtSoftRes    = kuota MasTumbas yang sedang di-soft-reserve order web pending
//   mtPullable   = MAX(0, MIN(mtLive, mtVault) - mtSoftRes)
//   totalBuyable = web + mtPullable (dipakai /api/shop/quote & validasi /api/shop/checkout)
//   totalDisplay = web + mtLive     (dipakai tampilan kartu produk)
export async function combinedStockCounts(now = Date.now()) {
  const [webMap, cacheRows] = await Promise.all([stockCounts(), listMtProductCache()]);
  const activeMtRows = cacheRows.filter((r) => r && r.product_id && Number(r.available_qty) > 0);
  const softMap = activeMtRows.length ? await pendingMtSoftReservedCounts(now) : {};

  const vaultMap = {};
  const missingPids = [];
  for (const r of activeMtRows) {
    if (r.usable_vault_qty != null && Number.isFinite(Number(r.usable_vault_qty))) {
      vaultMap[r.product_id] = Math.max(0, Number(r.usable_vault_qty));
    } else {
      missingPids.push(r.product_id);
    }
  }

  if (missingPids.length) {
    const d = db();
    const cached = vaultUsableMem.get(d);
    if (
      cached &&
      now - cached.at < VAULT_FALLBACK_MEM_MS &&
      missingPids.every((pid) => Object.prototype.hasOwnProperty.call(cached.map, pid))
    ) {
      for (const pid of missingPids) vaultMap[pid] = Math.max(0, Number(cached.map[pid]) || 0);
    } else {
      const computedMap = {};
      let persistedAll = true;
      for (const pid of missingPids) {
        const n = await mtVaultUsableCountForProduct(pid);
        computedMap[pid] = n;
        vaultMap[pid] = n;
        const ok = await setMtVaultUsableCount(pid, n, now);
        if (!ok) persistedAll = false;
      }
      if (!persistedAll) {
        vaultUsableMem.set(d, { at: now, map: { ...(cached && cached.map), ...computedMap } });
      }
    }
  }

  const cacheByPid = {};
  for (const r of cacheRows) if (r && r.product_id) cacheByPid[r.product_id] = r;

  const out = {};
  for (const pid of Object.keys(PRODUCTS)) {
    if (PRODUCTS[pid] && PRODUCTS[pid].isStToken) {
      out[pid] = {
        web: 999,
        mtLive: 0,
        mtVault: 0,
        mtSoftRes: 0,
        mtPullable: 0,
        totalBuyable: 999,
        totalDisplay: 999,
      };
      continue;
    }
    const web = Number(webMap[pid]) || 0;
    const mtLive = Math.max(0, Number(cacheByPid[pid] && cacheByPid[pid].available_qty) || 0);
    const mtVault = Math.max(0, Number(vaultMap[pid]) || 0);
    const mtSoftRes = Math.max(0, Number(softMap[pid]) || 0);
    const mtPullable = Math.max(0, Math.min(mtLive, mtVault) - mtSoftRes);
    out[pid] = {
      web,
      mtLive,
      mtVault,
      mtSoftRes,
      mtPullable,
      totalBuyable: web + mtPullable,
      totalDisplay: web + mtLive,
    };
  }
  return out;
}

export async function findUnambiguousMtVaultMatches(productId, candidates, vaultCutoffAt = null, limit = 500) {
  if (!productId || !Array.isArray(candidates) || !candidates.length || limit <= 0) return [];
  const uniqueSuffixes = Array.from(new Set(candidates.map((c) => c.suffix4).filter(Boolean)));
  if (!uniqueSuffixes.length) return [];

  const rows = [];
  const CHUNK = 80; // aman di bawah batas 100 parameter bind D1
  for (let i = 0; i < uniqueSuffixes.length; i += CHUNK) {
    const part = uniqueSuffixes.slice(i, i + CHUNK);
    const { results } = await db().prepare(
      `SELECT id, suffix4, mt_label FROM stock WHERE product_id = ? AND status = 'mt_vault' AND suffix4 IN (${marks(part.length)})`
    ).bind(productId, ...part).all();
    for (const r of results || []) rows.push(r);
  }
  if (!rows.length) return [];

  const byLabelSuffix = new Map();
  const byLegacySuffix = new Map();
  for (const r of rows) {
    if (!r || !r.id || !r.suffix4) continue;
    if (r.mt_label != null && String(r.mt_label).length > 0) {
      const k = `${r.mt_label}\0${r.suffix4}`;
      let list = byLabelSuffix.get(k);
      if (!list) { list = []; byLabelSuffix.set(k, list); }
      list.push(r.id);
    } else {
      let list = byLegacySuffix.get(r.suffix4);
      if (!list) { list = []; byLegacySuffix.set(r.suffix4, list); }
      list.push(r.id);
    }
  }

  const out = [];
  const usedStockIds = new Set();
  const usedMtIds = new Set();

  for (const c of candidates) {
    if (out.length >= limit) break;
    if (!c || !c.mtStockId || !c.suffix4 || usedMtIds.has(c.mtStockId)) continue;

    let pickedId = null;
    if (c.label) {
      const exact = byLabelSuffix.get(`${c.label}\0${c.suffix4}`);
      if (exact && exact.length === 1 && !usedStockIds.has(exact[0])) {
        pickedId = exact[0];
      }
    }
    if (!pickedId) {
      const withinCutoff = vaultCutoffAt == null || (Number.isFinite(c.createdAtMs) && c.createdAtMs <= vaultCutoffAt);
      if (withinCutoff) {
        const legacy = byLegacySuffix.get(c.suffix4);
        if (legacy && legacy.length === 1 && !usedStockIds.has(legacy[0])) {
          pickedId = legacy[0];
        }
      }
    }

    if (pickedId) {
      usedStockIds.add(pickedId);
      usedMtIds.add(c.mtStockId);
      out.push({ stockId: pickedId, mtStockId: c.mtStockId, suffix4: c.suffix4, label: c.label || null });
    }
  }

  return out;
}

export async function claimMtVaultKeysAsSold(orderId, matches, now = Date.now()) {
  if (!orderId || !Array.isArray(matches) || !matches.length) return 0;
  const PER_BATCH = 90;
  let claimed = 0;
  for (let i = 0; i < matches.length; i += PER_BATCH) {
    const part = matches.slice(i, i + PER_BATCH);
    const stmts = part.map((m) =>
      db().prepare(
        "UPDATE stock SET status = 'sold', order_id = ?1, sold_at = ?2, mt_stock_id = ?3 WHERE id = ?4 AND status = 'mt_vault'"
      ).bind(orderId, now, m.mtStockId || null, m.stockId)
    );
    const res = await db().batch(stmts);
    for (const r of res) claimed += Number(r?.meta?.changes || 0);
  }
  if (claimed > 0) {
    await db().prepare(
      "UPDATE orders SET delivered = (SELECT COUNT(*) FROM stock WHERE order_id = ?1 AND status = 'sold') WHERE id = ?1"
    ).bind(orderId).run();
  }
  return claimed;
}

export async function filterNewKeysNotInStock(keys) {
  const unique = Array.from(new Set((keys || []).map((k) => String(k || '').trim()).filter(Boolean)));
  if (!unique.length) return [];
  const pairs = [];
  for (const k of unique) pairs.push({ key: k, hash: await sha256Hex('stock:' + k) });
  const existing = new Set();
  const CHUNK = 80;
  for (let i = 0; i < pairs.length; i += CHUNK) {
    const part = pairs.slice(i, i + CHUNK);
    const { results } = await db().prepare(
      `SELECT key_hash FROM stock WHERE key_hash IN (${marks(part.length)})`
    ).bind(...part.map((p) => p.hash)).all();
    for (const r of results || []) if (r && r.key_hash) existing.add(r.key_hash);
  }
  return pairs.filter((p) => !existing.has(p.hash)).map((p) => p.key);
}

export async function addMtVaultStock({ productId, mtLabel = null, keys, now = Date.now() }) {
  const rows = [];
  for (const raw of keys || []) {
    const k = String(raw || '').trim();
    if (!k) continue;
    rows.push({
      id: randomHex(12),
      enc: await encryptStock(k),
      hash: await sha256Hex('stock:' + k),
      hint: hintOf(k),
      suffix4: k.length >= 4 ? k.slice(-4) : null,
    });
  }
  if (!rows.length) return { inserted: 0, duplicates: 0 };

  const PER_STMT = 9; // 10 parameter x 9 baris = 90 (< batas 100 parameter D1)
  const PER_BATCH = 100;
  const stmts = [];
  for (let i = 0; i < rows.length; i += PER_STMT) {
    const part = rows.slice(i, i + PER_STMT);
    const values = part.map(() => "(?,?,?,?,?,?,?,'mt_vault','mastumbas',?,?)").join(',');
    const args = [];
    for (const r of part) args.push(r.id, productId, r.enc, r.hash, r.hint, mtLabel || 'mt-vault', now, r.suffix4, mtLabel || null);
    stmts.push(
      db().prepare(
        `INSERT OR IGNORE INTO stock (id, product_id, key_enc, key_hash, hint, batch, created_at, status, source, suffix4, mt_label) VALUES ${values}`
      ).bind(...args)
    );
  }
  const beforeLabel = mtLabel ? await mtVaultUsableCountForLabel(productId, mtLabel) : null;

  let inserted = 0;
  for (let i = 0; i < stmts.length; i += PER_BATCH) {
    const res = await db().batch(stmts.slice(i, i + PER_BATCH));
    for (const r of res) inserted += Number(r?.meta?.changes || 0);
  }
  if (inserted > 0) {
    invalidateVaultUsableMem();
    if (mtLabel) {
      const afterLabel = await mtVaultUsableCountForLabel(productId, mtLabel);
      const delta = afterLabel - beforeLabel;
      if (delta !== 0) await adjustMtVaultUsable(productId, delta, now);
    } else {
      const cacheRow = (await getMtProductCacheMap())[productId];
      if (cacheRow && cacheRow.usable_vault_qty != null) {
        const totalUsable = await mtVaultUsableCountForProduct(productId);
        await setMtVaultUsableCount(productId, totalUsable, now);
      }
    }
  }
  return { inserted, duplicates: rows.length - inserted };
}

// ── MasTumbas Sales History & Webhook Idempotency ────────────────────────────

export async function existingMtSaleMap(itemIds) {
  const clean = Array.from(new Set((itemIds || []).filter(Boolean)));
  const out = new Map();
  if (!clean.length) return out;
  const CHUNK = 80;
  for (let i = 0; i < clean.length; i += CHUNK) {
    const part = clean.slice(i, i + CHUNK);
    const { results } = await db().prepare(
      `SELECT item_id, buyer_name, status, complaint, net FROM mt_sales WHERE item_id IN (${marks(part.length)})`
    ).bind(...part).all();
    for (const r of results || []) if (r && r.item_id) out.set(r.item_id, r);
  }
  return out;
}

export async function existingMtSaleIds(itemIds) {
  const map = await existingMtSaleMap(itemIds);
  return new Set(map.keys());
}

export async function upsertMtSales(items) {
  if (!Array.isArray(items) || !items.length) return 0;
  const stmts = [];
  for (const s of items) {
    if (!s || !s.itemId || !s.orderNo) continue;
    const isPrelim = Boolean(s.preliminary);
    stmts.push(
      db().prepare(
        `INSERT INTO mt_sales
           (item_id, order_no, product_id, mt_product_id, product_name, variant_name, buyer_name, quantity, unit_price, gross, net, status, complaint, paid_at, synced_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
         ON CONFLICT(item_id) DO UPDATE SET
           order_no      = excluded.order_no,
           product_id    = COALESCE(excluded.product_id, mt_sales.product_id),
           mt_product_id = COALESCE(excluded.mt_product_id, mt_sales.mt_product_id),
           product_name  = COALESCE(NULLIF(excluded.product_name, ''), mt_sales.product_name),
           variant_name  = COALESCE(NULLIF(excluded.variant_name, ''), mt_sales.variant_name),
           buyer_name    = COALESCE(NULLIF(excluded.buyer_name, ''), mt_sales.buyer_name),
           quantity      = excluded.quantity,
           unit_price    = excluded.unit_price,
           gross         = excluded.gross,
           net           = CASE WHEN ?16 = 1 AND mt_sales.buyer_name IS NOT NULL THEN mt_sales.net ELSE excluded.net END,
           status        = excluded.status,
           complaint     = CASE WHEN ?16 = 1 THEN mt_sales.complaint ELSE excluded.complaint END,
           paid_at       = excluded.paid_at,
           synced_at     = excluded.synced_at`
      ).bind(
        s.itemId, s.orderNo, s.productId || null, s.mtProductId || null,
        s.productName || null, s.variantName || null, s.buyerName || null,
        s.quantity, s.unitPrice, s.gross, s.net, s.status, s.complaint ? 1 : 0,
        s.paidAt, s.syncedAt, isPrelim ? 1 : 0
      )
    );
  }
  const PER_BATCH = 50;
  let total = 0;
  for (let i = 0; i < stmts.length; i += PER_BATCH) {
    const res = await db().batch(stmts.slice(i, i + PER_BATCH));
    for (const r of res) total += Number(r?.meta?.changes || 0);
  }
  return total;
}

export async function listRecentMtSales(limit = 7) {
  const n = Math.max(1, Math.min(20, Math.round(Number(limit) || 7)));
  try {
    const { results } = await db().prepare(
      `SELECT item_id, order_no, product_id, product_name, variant_name, buyer_name, quantity, unit_price, gross, net, status, paid_at
       FROM mt_sales
       WHERE status IN ('completed', 'delivered', 'awaiting_seller') AND complaint = 0
       ORDER BY paid_at DESC
       LIMIT ?`
    ).bind(n).all();
    return results || [];
  } catch {
    return [];
  }
}

export async function countMtSales() {
  try {
    const r = await db().prepare('SELECT COUNT(*) AS n FROM mt_sales').first();
    return Number(r && r.n) || 0;
  } catch {
    return 0;
  }
}

export async function recordMtWebhookDelivery(deliveryId, event, livemode = 1, now = Date.now()) {
  if (!deliveryId) return true;
  const r = await db().prepare(
    'INSERT OR IGNORE INTO mt_webhook_deliveries (delivery_id, event, livemode, received_at) VALUES (?, ?, ?, ?)'
  ).bind(String(deliveryId), String(event || ''), livemode ? 1 : 0, now).run();
  return Number(r?.meta?.changes || 0) > 0;
}

export async function cleanupOldMtWebhookDeliveries(olderThanMs) {
  try {
    await db().prepare('DELETE FROM mt_webhook_deliveries WHERE received_at <= ?').bind(olderThanMs).run();
  } catch { /* abaikan jika tabel belum dimigrasi */ }
}

export const MAX_ACCOUNT_ST_KEYS = 2;

const accountStSchemaReady = new WeakSet();
async function ensureAccountStKeysSchema() {
  const cur = db();
  if (accountStSchemaReady.has(cur)) return;
  try {
    await cur.prepare(
      `CREATE TABLE IF NOT EXISTS account_st_keys (
        athhj_id    TEXT PRIMARY KEY,
        st_key_enc  TEXT NOT NULL,
        st_key_hint TEXT NOT NULL,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      )`
    ).run();
    await cur.prepare(
      `CREATE TABLE IF NOT EXISTS account_st_key_slots (
        athhj_id    TEXT NOT NULL,
        slot        INTEGER NOT NULL CHECK (slot IN (1, 2)),
        label       TEXT NOT NULL DEFAULT 'Key Utama',
        st_key_enc  TEXT NOT NULL,
        st_key_hint TEXT NOT NULL,
        is_active   INTEGER NOT NULL DEFAULT 0,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL,
        PRIMARY KEY (athhj_id, slot)
      )`
    ).run();
    accountStSchemaReady.add(cur);
  } catch { /* abaikan error sementara */ }
}

function formatStHint(cleanKey) {
  return cleanKey.length > 14 ? cleanKey.slice(0, 10) + '...' + cleanKey.slice(-4) : cleanKey;
}

function cleanSlotLabel(raw, slot = 1) {
  const trimmed = String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 28);
  if (trimmed) return trimmed;
  return slot === 2 ? 'Key Cadangan' : 'Key Utama';
}

async function syncLegacyAccountStKey(athhjId, encKey, hint, now = Date.now()) {
  await db()
    .prepare(
      `INSERT INTO account_st_keys (athhj_id, st_key_enc, st_key_hint, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?4)
       ON CONFLICT(athhj_id) DO UPDATE SET
         st_key_enc = excluded.st_key_enc,
         st_key_hint = excluded.st_key_hint,
         updated_at = excluded.updated_at`
    )
    .bind(String(athhjId), encKey, hint, now)
    .run();
}

async function migrateLegacySlotIfNeeded(athhjId) {
  const id = String(athhjId);
  const existing = await db()
    .prepare('SELECT COUNT(*) AS n FROM account_st_key_slots WHERE athhj_id = ?')
    .bind(id)
    .first();
  if (Number(existing && existing.n) > 0) return;
  const legacy = await db()
    .prepare('SELECT athhj_id, st_key_enc, st_key_hint, created_at, updated_at FROM account_st_keys WHERE athhj_id = ?')
    .bind(id)
    .first();
  if (!legacy || !legacy.st_key_enc) return;
  await db()
    .prepare(
      `INSERT OR IGNORE INTO account_st_key_slots
        (athhj_id, slot, label, st_key_enc, st_key_hint, is_active, created_at, updated_at)
       VALUES (?1, 1, 'Key Utama', ?2, ?3, 1, ?4, ?5)`
    )
    .bind(id, legacy.st_key_enc, legacy.st_key_hint, Number(legacy.created_at) || Date.now(), Number(legacy.updated_at) || Date.now())
    .run();
}

export async function listAccountStKeySlots(athhjId) {
  if (!athhjId) return [];
  await ensureAccountStKeysSchema();
  const id = String(athhjId);
  await migrateLegacySlotIfNeeded(id);
  const { results } = await db()
    .prepare(
      `SELECT athhj_id, slot, label, st_key_enc, st_key_hint, is_active, created_at, updated_at
       FROM account_st_key_slots
       WHERE athhj_id = ?
       ORDER BY slot ASC`
    )
    .bind(id)
    .all();
  const out = [];
  for (const r of results || []) {
    if (!r || !r.st_key_enc) continue;
    try {
      const key = await decryptStock(r.st_key_enc);
      out.push({
        athhjId: r.athhj_id,
        slot: Number(r.slot),
        label: cleanSlotLabel(r.label, Number(r.slot)),
        key,
        hint: r.st_key_hint,
        active: Boolean(Number(r.is_active)),
        createdAt: Number(r.created_at) || 0,
        updatedAt: Number(r.updated_at) || 0,
      });
    } catch (e) {
      console.error('listAccountStKeySlots decrypt error:', e && e.message);
    }
  }
  if (out.length && !out.some((x) => x.active)) {
    out[0].active = true;
  }
  return out;
}

export async function getActiveAccountStKeySlot(athhjId) {
  const slots = await listAccountStKeySlots(athhjId);
  if (!slots.length) return null;
  return slots.find((s) => s.active) || slots[0];
}

export async function getAccountStKey(athhjId) {
  if (!athhjId) return null;
  const active = await getActiveAccountStKeySlot(athhjId);
  if (active) return active;
  const row = await db()
    .prepare('SELECT athhj_id, st_key_enc, st_key_hint, created_at, updated_at FROM account_st_keys WHERE athhj_id = ?')
    .bind(String(athhjId))
    .first();
  if (!row || !row.st_key_enc) return null;
  try {
    const key = await decryptStock(row.st_key_enc);
    return {
      athhjId: row.athhj_id,
      slot: 1,
      label: 'Key Utama',
      key,
      hint: row.st_key_hint,
      active: true,
      createdAt: Number(row.created_at) || 0,
      updatedAt: Number(row.updated_at) || 0,
    };
  } catch (e) {
    console.error('getAccountStKey decrypt error:', e && e.message);
    return null;
  }
}

export async function bindAccountStKey(athhjId, rawKey, now = Date.now(), label = 'Key Utama') {
  if (!athhjId || !rawKey) return null;
  await ensureAccountStKeysSchema();
  const id = String(athhjId);
  await migrateLegacySlotIfNeeded(id);
  const existing = await listAccountStKeySlots(id);
  if (existing.length) return existing.find((s) => s.active) || existing[0];
  const cleanKey = String(rawKey).trim();
  const hint = formatStHint(cleanKey);
  const encKey = await encryptStock(cleanKey);
  const cleanLabel = cleanSlotLabel(label, 1);
  await db()
    .prepare(
      `INSERT OR IGNORE INTO account_st_key_slots
        (athhj_id, slot, label, st_key_enc, st_key_hint, is_active, created_at, updated_at)
       VALUES (?1, 1, ?2, ?3, ?4, 1, ?5, ?5)`
    )
    .bind(id, cleanLabel, encKey, hint, now)
    .run();
  await syncLegacyAccountStKey(id, encKey, hint, now);
  return getAccountStKey(id);
}

export async function createAccountStKeySlot(athhjId, rawKey, labelInput = '', now = Date.now()) {
  if (!athhjId || !rawKey) return { ok: false, reason: 'invalid' };
  await ensureAccountStKeysSchema();
  const id = String(athhjId);
  const current = await listAccountStKeySlots(id);
  if (current.length >= MAX_ACCOUNT_ST_KEYS) {
    return { ok: false, reason: 'max_keys_reached', slots: current };
  }
  const usedSlots = new Set(current.map((s) => s.slot));
  const nextSlot = !usedSlots.has(1) ? 1 : !usedSlots.has(2) ? 2 : 0;
  if (!nextSlot) return { ok: false, reason: 'max_keys_reached', slots: current };

  const cleanKey = String(rawKey).trim();
  const hint = formatStHint(cleanKey);
  const encKey = await encryptStock(cleanKey);
  const cleanLabel = cleanSlotLabel(labelInput, nextSlot);

  await db().batch([
    db().prepare('UPDATE account_st_key_slots SET is_active = 0 WHERE athhj_id = ?').bind(id),
    db().prepare(
      `INSERT INTO account_st_key_slots
        (athhj_id, slot, label, st_key_enc, st_key_hint, is_active, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?6)`
    ).bind(id, nextSlot, cleanLabel, encKey, hint, now),
  ]);
  await syncLegacyAccountStKey(id, encKey, hint, now);
  const slots = await listAccountStKeySlots(id);
  return { ok: true, slot: nextSlot, slots };
}

export async function switchAccountStKeySlot(athhjId, slotInput, now = Date.now()) {
  const slot = Number(slotInput);
  if (!athhjId || (slot !== 1 && slot !== 2)) return { ok: false, reason: 'invalid_slot' };
  await ensureAccountStKeysSchema();
  const id = String(athhjId);
  const slots = await listAccountStKeySlots(id);
  const target = slots.find((s) => s.slot === slot);
  if (!target) return { ok: false, reason: 'not_found' };

  await db()
    .prepare('UPDATE account_st_key_slots SET is_active = CASE WHEN slot = ?2 THEN 1 ELSE 0 END, updated_at = ?3 WHERE athhj_id = ?1')
    .bind(id, slot, now)
    .run();
  const encKey = await encryptStock(target.key);
  await syncLegacyAccountStKey(id, encKey, target.hint, now);
  const updated = await listAccountStKeySlots(id);
  return { ok: true, activeSlot: slot, slots: updated };
}

export async function renameAccountStKeySlot(athhjId, slotInput, labelInput, now = Date.now()) {
  const slot = Number(slotInput);
  const clean = String(labelInput ?? '').replace(/\s+/g, ' ').trim().slice(0, 28);
  if (!athhjId || (slot !== 1 && slot !== 2)) return { ok: false, reason: 'invalid_slot' };
  if (!clean) return { ok: false, reason: 'invalid_label' };
  await ensureAccountStKeysSchema();
  const id = String(athhjId);
  await migrateLegacySlotIfNeeded(id);
  const res = await db()
    .prepare('UPDATE account_st_key_slots SET label = ?3, updated_at = ?4 WHERE athhj_id = ?1 AND slot = ?2')
    .bind(id, slot, clean, now)
    .run();
  if (Number(res?.meta?.changes || 0) < 1) return { ok: false, reason: 'not_found' };
  const slots = await listAccountStKeySlots(id);
  return { ok: true, slot, label: clean, slots };
}

export async function replaceAccountStKeySlot(athhjId, slotInput, rawKey, now = Date.now()) {
  if (!athhjId || !rawKey) return null;
  const slot = Number(slotInput) === 2 ? 2 : 1;
  await ensureAccountStKeysSchema();
  const id = String(athhjId);
  await migrateLegacySlotIfNeeded(id);
  const cleanKey = String(rawKey).trim();
  const hint = formatStHint(cleanKey);
  const encKey = await encryptStock(cleanKey);

  const existing = await listAccountStKeySlots(id);
  const target = existing.find((s) => s.slot === slot);
  if (target) {
    await db()
      .prepare('UPDATE account_st_key_slots SET st_key_enc = ?3, st_key_hint = ?4, updated_at = ?5 WHERE athhj_id = ?1 AND slot = ?2')
      .bind(id, slot, encKey, hint, now)
      .run();
    if (target.active) await syncLegacyAccountStKey(id, encKey, hint, now);
  } else {
    const isActive = existing.length === 0 ? 1 : 0;
    await db()
      .prepare(
        `INSERT INTO account_st_key_slots
          (athhj_id, slot, label, st_key_enc, st_key_hint, is_active, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)`
      )
      .bind(id, slot, cleanSlotLabel('', slot), encKey, hint, isActive, now)
      .run();
    if (isActive) await syncLegacyAccountStKey(id, encKey, hint, now);
  }
  const slots = await listAccountStKeySlots(id);
  return slots.find((s) => s.slot === slot) || null;
}

export async function replaceAccountStKey(athhjId, rawKey, now = Date.now()) {
  if (!athhjId || !rawKey) return null;
  const active = await getActiveAccountStKeySlot(athhjId);
  const targetSlot = active ? active.slot : 1;
  return replaceAccountStKeySlot(athhjId, targetSlot, rawKey, now);
}

export async function deleteAccountStKey(athhjId) {
  if (!athhjId) return false;
  await ensureAccountStKeysSchema();
  const id = String(athhjId);
  await db().prepare('DELETE FROM account_st_key_slots WHERE athhj_id = ?').bind(id).run();
  const res = await db()
    .prepare('DELETE FROM account_st_keys WHERE athhj_id = ?')
    .bind(id)
    .run();
  return Number(res?.meta?.changes || 0) > 0;
}
