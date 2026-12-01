// Harga dinamis: harga MasTumbas di-fetch dan di-cache 1 jam di D1 (tabel price_cache), harga situs = -5%.
// Dibaca oleh /api/products (tampilan kartu) DAN oleh checkout (tagihan), jadi keduanya selalu sama.
//
// Aturan pengaman:
//   - harga belum pernah dimuat / 0 / bukan angka  -> Checkout ditutup
//   - fetch gagal                                  -> harga valid terakhir dipakai sampai PRICE_STALE_MAX_MS, lewat itu ditutup + alert
//   - harga loncat > PRICE_JUMP_MAX                -> ditutup + alert; dibuka lagi kalau pengambilan berikutnya menunjukkan harga baru yang sama
import { env } from 'cloudflare:workers';
import { PRODUCTS, PRICE_TTL_MS, PRICE_STALE_MAX_MS, PRICE_JUMP_MAX, ALERT_COOLDOWN_MS, discounted, rupiah } from './shop-config.js';
import { sendEmbed, COLOR } from './discord.js';

const db = () => {
  if (!env.CONVERT_DB) throw new Error('CONVERT_DB binding missing');
  return env.CONVERT_DB;
};

const memo = new Map();     // product_id -> { at, res }, supaya satu isolate tidak membaca D1 di setiap request
const MEMO_MS = 20000;
const alerted = new Map();  // product_id -> waktu alert terakhir (per isolate)

const okRes = (mt, stale) => ({ ok: true, mt, unit: discounted(mt), stale: !!stale });
const closedRes = (reason) => ({ ok: false, reason });

export function extractLivePrice(j, cfg) {
  if (cfg && cfg.variantMatch) {
    const list = Array.isArray(j && j.variants) ? j.variants : [];
    const kw = cfg.variantMatch.toLowerCase();
    const hit = list.find((v) => v && v.active !== false && v.isActive !== false && typeof v.name === 'string' && v.name.toLowerCase().includes(kw));
    const vp = Number(hit && hit.price);
    return Number.isFinite(vp) && vp > 1 ? Math.round(vp) : null;
  }
  const p = Number(j && j.price);
  return Number.isFinite(p) && p > 0 ? Math.round(p) : null;
}

async function fetchLive(cfg) {
  const r = await fetch('https://mastumbas.id/api/products/' + encodeURIComponent(cfg.slug), {
    headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (compatible; router-thhj-price/1.0)' },
    signal: AbortSignal.timeout(4000),
  });
  if (!r.ok) return null;
  const j = await r.json().catch(() => null);
  return extractLivePrice(j, cfg);
}

async function alertOnce(id, text, fields) {
  const now = Date.now();
  if (now - (alerted.get(id) || 0) < ALERT_COOLDOWN_MS) return;
  alerted.set(id, now);
  await sendEmbed({
    title: 'Harga Checkout bermasalah',
    description: text,
    color: COLOR.warn,
    mention: true,
    fields: [['Produk', PRODUCTS[id].title], ...(fields || [])],
  });
}

async function load(id) {
  const cfg = PRODUCTS[id];
  const now = Date.now();
  const row = await db().prepare('SELECT * FROM price_cache WHERE product_id = ?').bind(id).first();

  if (row && now - row.checked_at < PRICE_TTL_MS) {
    return row.pending_price ? closedRes('suspect') : okRes(row.price, false);
  }

  let live = null;
  try { live = await fetchLive(cfg); } catch { /* ditangani di bawah */ }

  if (live === null) {
    if (row) await db().prepare('UPDATE price_cache SET checked_at = ? WHERE product_id = ?').bind(now - PRICE_TTL_MS + 60000, id).run(); // coba lagi sekitar 1 menit
    if (row && !row.pending_price && now - row.price_at < PRICE_STALE_MAX_MS) return okRes(row.price, true);
    await alertOnce(id, 'Harga MasTumbas tidak bisa diambil dan harga tersimpan sudah terlalu lama. Checkout ditutup sementara.');
    return closedRes('stale');
  }

  if (!row) {
    await db().prepare('INSERT OR REPLACE INTO price_cache (product_id, price, price_at, checked_at, pending_price) VALUES (?, ?, ?, ?, NULL)').bind(id, live, now, now).run();
    return okRes(live, false);
  }

  const jump = Math.abs(live - row.price) / row.price;
  const accept = live === row.price || jump <= PRICE_JUMP_MAX || row.pending_price === live;
  if (accept) {
    await db().prepare('UPDATE price_cache SET price = ?, price_at = ?, checked_at = ?, pending_price = NULL WHERE product_id = ?').bind(live, now, now, id).run();
    return okRes(live, false);
  }

  // Loncatan tidak wajar: tahan harga lama, tutup Checkout, minta konfirmasi lewat pengambilan berikutnya.
  await db().prepare('UPDATE price_cache SET pending_price = ?, checked_at = ? WHERE product_id = ?').bind(live, now, id).run();
  await alertOnce(id, 'Harga MasTumbas berubah drastis. Checkout ditutup sampai harga baru terkonfirmasi di pengambilan berikutnya (sekitar 1 jam).', [
    ['Harga sebelumnya', rupiah(row.price)],
    ['Harga baru', rupiah(live)],
    ['Perubahan', Math.round(jump * 100) + '%'],
  ]);
  return closedRes('suspect');
}

// -> { ok:true, mt, unit, stale } | { ok:false, reason }
export async function getPrice(id) {
  const cfg = PRODUCTS[id];
  if (!cfg) return closedRes('unknown');
  if (cfg.fixedPrice > 0) {
    return { ok: true, mt: cfg.fixedPrice, unit: cfg.fixedPrice, stale: false, fixed: true };
  }
  const m = memo.get(id);
  if (m && Date.now() - m.at < MEMO_MS) return m.res;
  let res;
  try { res = await load(id); } catch (e) {
    console.error('getPrice error:', e && e.message);
    res = closedRes('error');
  }
  memo.set(id, { at: Date.now(), res });
  return res;
}
