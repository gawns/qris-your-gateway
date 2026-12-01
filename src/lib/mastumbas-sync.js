// Sinkronisasi MasTumbas Seller API v1 (Jalur 1):
//   - syncMtProducts(): auto-map UUID produk & varian (termasuk unlimited-key) + cache stok live
//   - syncMtSales(): initial full backfill seluruh halaman (chunked aman Free plan) + incremental sync
//   - pullStockFromMastumbas(): ambil & hapus kredensial dari MasTumbas saat order web lunas (anti double-sell)
//   - pushStockToMastumbas(): dorong stok baru ke MasTumbas + simpan salinan ke mt_vault D1 (tanpa tabrakan suffix4)
//   - handleMastumbasWebhook(): POST /api/mastumbas/webhook (verifikasi HMAC-SHA256 + idempotensi)
//   - runMastumbasCron(): sinkron berkala ramah Free plan
import { PRODUCTS, PRODUCT_IDS } from './shop-config.js';
import { send } from './http.js';
import {
  isMtConfigured,
  mtWebhookSecret,
  mtGetProducts,
  mtGetProductDetail,
  mtGetSales,
  mtGetStock,
  mtAddStock,
  mtDeleteStockSingle,
  mtDeleteStockBatch,
  extractPreviewSuffix4,
  keySuffix4,
  verifyMastumbasSignature,
} from './mastumbas-api.js';
import * as D from './checkout-db.js';

const CRON_SYNC_INTERVAL_MS = 25 * 60 * 1000;
const WEBHOOK_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const PULL_MAX_WAVES = 3;
const PUSH_CHUNK_MAX = 500;

const parseIsoMs = (iso, fallback = Date.now()) => {
  if (typeof iso === 'number' && Number.isFinite(iso)) return iso;
  const ms = Date.parse(String(iso || ''));
  return Number.isFinite(ms) ? ms : fallback;
};

// Petakan produk/varian MasTumbas ke product_id lokal di PRODUCTS.
export function resolveLocalProductId({ mtProductId = null, slug = null, productName = '', variantId = null, variantName = '', cacheRows = null } = {}) {
  const pid = String(mtProductId || '').trim();
  const sl = String(slug || '').trim().toLowerCase();
  const vid = String(variantId || '').trim();
  const text = `${variantName || ''} ${productName || ''}`.toLowerCase();

  if (Array.isArray(cacheRows) && cacheRows.length) {
    if (vid) {
      const hitV = cacheRows.find((r) => r.mt_variant_id && r.mt_variant_id === vid);
      if (hitV) return hitV.product_id;
    }
    if (pid) {
      const sameProd = cacheRows.filter((r) => r.mt_product_id === pid);
      if (sameProd.length === 1) return sameProd[0].product_id;
      if (sameProd.length > 1) {
        const hitText = sameProd.find((r) => {
          const cfg = PRODUCTS[r.product_id];
          return cfg && cfg.variantMatch && text.includes(cfg.variantMatch.toLowerCase());
        });
        if (hitText) return hitText.product_id;
      }
    }
  }

  // Pencocokan langsung berdasar konfigurasi PRODUCTS (slug / mtProductId / variantMatch)
  const candidates = PRODUCT_IDS.filter((id) => {
    const cfg = PRODUCTS[id];
    if (pid && cfg.mtProductId && cfg.mtProductId === pid) return true;
    if (sl && cfg.slug === sl) return true;
    return false;
  });

  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1) {
    const hit = candidates.find((id) => {
      const kw = PRODUCTS[id].variantMatch;
      return kw && text.includes(kw.toLowerCase());
    });
    if (hit) return hit;
  }

  // Fallback nama produk dari /sales (kadang /sales tidak mengirim slug/variantId)
  if (text.includes('100$') || text.includes('200$')) {
    if (text.includes('claude') || text.includes('anthropic')) return 'anthropic-100';
    if (text.includes('gpt') || text.includes('chatgpt') || text.includes('openai')) return 'chatgpt-200';
  }
  return null;
}

function variantLabelOf(v) {
  if (!v || typeof v !== 'object') return '';
  return String(v.name || [v.option1, v.option2].filter(Boolean).join(' ') || '').trim();
}

function variantQtyOf(v) {
  if (!v || typeof v !== 'object') return 0;
  const raw = v.availableQty ?? v.stock ?? 0;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : 0;
}

// ── 1. Sync daftar produk, UUID, varian, dan stok live ─────────────────────────

function sameMtCache(prev, next) {
  if (!prev) return false;
  return (
    String(prev.mt_product_id || '') === String(next.mtProductId || '') &&
    (prev.mt_variant_id || null) === (next.mtVariantId || null) &&
    (prev.mt_variant_name || null) === (next.mtVariantName || null) &&
    String(prev.mt_slug || '') === String(next.mtSlug || '') &&
    Number(prev.available_qty || 0) === Number(next.availableQty || 0)
  );
}

export async function syncMtProducts(now = Date.now()) {
  if (!isMtConfigured()) return { ok: false, reason: 'unconfigured', synced: 0 };

  const [res, existingMap] = await Promise.all([
    mtGetProducts({ limit: 50, offset: 0 }),
    D.getMtProductCacheMap(),
  ]);
  if (!res.ok || !res.data || !Array.isArray(res.data.items)) {
    return { ok: false, reason: res.error?.code || 'fetch_failed', message: res.error?.message || '' };
  }

  const synced = [];
  let changed = 0;
  for (const item of res.data.items) {
    if (!item || !item.id) continue;
    const sl = String(item.slug || '').trim().toLowerCase();
    const matchedIds = PRODUCT_IDS.filter((id) => PRODUCTS[id].slug === sl || (PRODUCTS[id].mtProductId && PRODUCTS[id].mtProductId === item.id));
    if (!matchedIds.length) continue;

    if (item.hasVariants || matchedIds.length > 1) {
      const det = await mtGetProductDetail(item.id);
      const variants = (det.ok && det.data && Array.isArray(det.data.variants)) ? det.data.variants : [];
      for (const localId of matchedIds) {
        const cfg = PRODUCTS[localId];
        const kw = String(cfg.variantMatch || '').toLowerCase();
        const vHit = variants.find((v) => v && v.active !== false && variantLabelOf(v).toLowerCase().includes(kw));
        const nextRow = {
          productId: localId,
          mtProductId: item.id,
          mtVariantId: vHit && vHit.id ? String(vHit.id) : null,
          mtVariantName: vHit ? variantLabelOf(vHit) : null,
          mtSlug: sl || cfg.slug,
          availableQty: vHit ? variantQtyOf(vHit) : 0,
          reservedQty: 0,
          deliveredQty: 0,
          now,
        };
        if (!sameMtCache(existingMap[localId], nextRow)) {
          await D.upsertMtProductCache(nextRow);
          changed += 1;
        }
        synced.push({ productId: localId, mtProductId: item.id, mtVariantId: vHit?.id || null, availableQty: nextRow.availableQty });
      }
      continue;
    }

    const localId = matchedIds[0];
    const qty = Math.max(0, Math.round(Number(item.availableQty) || 0));
    const nextRow = {
      productId: localId,
      mtProductId: item.id,
      mtVariantId: null,
      mtVariantName: null,
      mtSlug: sl || PRODUCTS[localId].slug,
      availableQty: qty,
      reservedQty: 0,
      deliveredQty: 0,
      now,
    };
    if (!sameMtCache(existingMap[localId], nextRow)) {
      await D.upsertMtProductCache(nextRow);
      changed += 1;
    }
    synced.push({ productId: localId, mtProductId: item.id, availableQty: qty });
  }

  if (changed > 0) {
    await D.setShopConfig('mt_products_synced_at', String(now), now);
  }
  return { ok: true, synced: synced.length, changed, items: synced };
}

// ── 2. Sync riwayat penjualan (initial full backfill + incremental) ────────────

function mapMtSaleRow(it, cacheRows, now) {
  const qty = Math.max(1, Math.round(Number(it.quantity) || 1));
  const unitPrice = Math.max(0, Math.round(Number(it.unitPrice) || 0));
  const gross = Math.max(0, Math.round(Number(it.gross != null ? it.gross : qty * unitPrice) || 0));
  const net = Math.max(0, Math.round(Number(it.net != null ? it.net : gross) || 0));
  const productName = String(it.productName || '').trim();
  const variantName = String(it.variantName || '').trim();
  const localPid = resolveLocalProductId({
    mtProductId: it.productId,
    slug: it.productSlug,
    productName,
    variantId: it.variantId,
    variantName,
    cacheRows,
  });
  return {
    itemId: String(it.itemId || it.id || '').trim(),
    orderNo: String(it.orderNo || '').trim(),
    productId: localPid,
    mtProductId: it.productId ? String(it.productId) : null,
    productName: productName || null,
    variantName: variantName || null,
    buyerName: it.buyerName != null ? String(it.buyerName).trim() : null,
    quantity: qty,
    unitPrice,
    gross,
    net,
    status: String(it.status || 'completed').trim(),
    complaint: it.complaint ? 1 : 0,
    paidAt: parseIsoMs(it.paidAt || it.createdAt, now),
    syncedAt: now,
  };
}

export async function syncMtSales({ maxPages = 5, forceFull = false, now = Date.now() } = {}) {
  if (!isMtConfigured()) return { ok: false, reason: 'unconfigured', upserted: 0, pages: 0 };

  const [doneCfg, offsetCfg, cacheRows] = await Promise.all([
    D.getShopConfig('mt_sales_backfill_done'),
    D.getShopConfig('mt_sales_backfill_offset'),
    D.listMtProductCache(),
  ]);

  const isBackfill = forceFull || String(doneCfg?.value || '') !== '1';
  const pageSize = isBackfill ? 100 : 25;
  let offset = isBackfill ? (forceFull ? 0 : Math.max(0, Math.round(Number(offsetCfg?.value) || 0))) : 0;
  let pages = 0;
  let upserted = 0;
  let totalReported = null;
  let summary = null;
  let completedBackfill = !isBackfill;

  while (pages < maxPages) {
    const res = await mtGetSales({ limit: pageSize, offset });
    if (!res.ok || !res.data || !Array.isArray(res.data.items)) {
      return {
        ok: false,
        reason: res.error?.code || 'fetch_failed',
        message: res.error?.message || '',
        pages,
        upserted,
        mode: isBackfill ? 'backfill' : 'incremental',
      };
    }

    pages += 1;
    const rawItems = res.data.items;
    if (res.data.total != null && Number.isFinite(Number(res.data.total))) {
      totalReported = Math.round(Number(res.data.total));
    }
    if (res.data.summary && typeof res.data.summary === 'object') {
      summary = res.data.summary;
    }

    const mapped = rawItems.map((it) => mapMtSaleRow(it, cacheRows, now)).filter((r) => r.itemId && r.orderNo);

    let allExisting = false;
    let toUpsert = mapped;
    if (!isBackfill && mapped.length) {
      const existingMap = await D.existingMtSaleMap(mapped.map((m) => m.itemId));
      allExisting = mapped.every((m) => existingMap.has(m.itemId));
      toUpsert = mapped.filter((m) => {
        const ex = existingMap.get(m.itemId);
        if (!ex) return true;
        return (
          (Boolean(m.buyerName) && !ex.buyer_name) ||
          ex.status !== m.status ||
          Number(ex.complaint || 0) !== Number(m.complaint || 0) ||
          Number(ex.net || 0) !== Number(m.net || 0)
        );
      });
    }

    if (toUpsert.length) {
      await D.upsertMtSales(toUpsert);
      upserted += toUpsert.length;
    }

    offset += rawItems.length;

    if (rawItems.length < pageSize || (totalReported !== null && offset >= totalReported)) {
      if (isBackfill) completedBackfill = true;
      break;
    }

    if (!isBackfill && allExisting) {
      break;
    }
  }

  if (isBackfill) {
    if (completedBackfill) {
      await D.setShopConfig('mt_sales_backfill_done', '1', now);
      await D.setShopConfig('mt_sales_backfill_offset', '0', now);
    } else {
      await D.setShopConfig('mt_sales_backfill_offset', String(offset), now);
    }
  }
  await D.setShopConfig('mt_sales_synced_at', String(now), now);
  if (summary && (isBackfill || upserted > 0)) {
    await D.setShopConfig('mt_sales_summary', JSON.stringify(summary), now).catch(() => {});
  }

  return {
    ok: true,
    mode: isBackfill ? 'backfill' : 'incremental',
    backfillDone: completedBackfill,
    nextOffset: completedBackfill ? 0 : offset,
    pages,
    upserted,
    totalReported,
    summary,
  };
}

// ── 3. Pull & Delete stok MasTumbas saat order web lunas (Jalur 1) ─────────────

function itemMatchesVariant(mtItem, cacheRow, cfg) {
  if (!cfg || !cfg.variantMatch) return true;
  if (cacheRow && cacheRow.mt_variant_id && mtItem.variantId) {
    return String(mtItem.variantId) === String(cacheRow.mt_variant_id);
  }
  const vName = String(mtItem.variantName || mtItem.variant || '').toLowerCase();
  if (vName) return vName.includes(cfg.variantMatch.toLowerCase());
  // Jika produk bervarian tapi respons API tidak menyertakan identitas varian sama sekali, tolak agar tidak tertukar.
  return false;
}

export async function pullStockFromMastumbas(order, shortages, now = Date.now()) {
  if (!isMtConfigured() || !order || !Array.isArray(shortages) || !shortages.length) {
    return { ok: true, pulledTotal: 0, perProduct: {} };
  }

  const cacheMap = await D.getMtProductCacheMap();
  let pulledTotal = 0;
  const perProduct = {};

  for (const sh of shortages) {
    const productId = sh.p;
    let remaining = Math.max(0, Math.round(Number(sh.need) || 0));
    if (!productId || remaining <= 0) continue;

    const cfg = PRODUCTS[productId];
    const cacheRow = cacheMap[productId] || null;
    const mtProductId = (cacheRow && cacheRow.mt_product_id) || (cfg && cfg.mtProductId) || null;
    if (!mtProductId) {
      perProduct[productId] = { pulled: 0, requested: remaining, reason: 'no_mt_mapping' };
      continue;
    }

    const vaultCutoffAt = cacheRow && cacheRow.vault_cutoff_at != null ? Number(cacheRow.vault_cutoff_at) : null;
    let pulledForProd = 0;
    const skipMtIds = new Set();

    for (let wave = 0; wave < PULL_MAX_WAVES && remaining > 0; wave += 1) {
      const stockRes = await mtGetStock(mtProductId, { limit: 500 });
      if (!stockRes.ok || !stockRes.data || !Array.isArray(stockRes.data.items)) {
        break;
      }

      // Update cache stok live sesuai summary MasTumbas (khusus produk non-varian)
      if (!cfg?.variantMatch && stockRes.data.summary && typeof stockRes.data.summary.available === 'number') {
        await D.setMtCachedStock(productId, stockRes.data.summary.available, now).catch(() => {});
      }

      const candidates = [];
      for (const it of stockRes.data.items) {
        if (!it || !it.id || it.status !== 'available') continue;
        if (skipMtIds.has(it.id)) continue;
        if (!itemMatchesVariant(it, cacheRow, cfg)) continue;
        const suffix4 = extractPreviewSuffix4(it.preview);
        if (!suffix4) continue;
        candidates.push({
          mtStockId: String(it.id),
          label: it.label ? String(it.label) : null,
          suffix4,
          createdAtMs: parseIsoMs(it.createdAt, now),
        });
      }

      if (!candidates.length) break;

      const matched = await D.findUnambiguousMtVaultMatches(productId, candidates, vaultCutoffAt, remaining);
      if (!matched.length) break;

      const batch = matched.slice(0, Math.min(remaining, 500));
      let confirmed = [];

      if (batch.length === 1) {
        const del = await mtDeleteStockSingle(mtProductId, batch[0].mtStockId);
        if (del.ok) {
          confirmed = batch;
        } else if (del.status === 404 || del.status === 409) {
          // Baru saja terjual / ditahan di MasTumbas -> lewati dan cari kandidat lain di gelombang berikutnya
          skipMtIds.add(batch[0].mtStockId);
          continue;
        } else {
          break;
        }
      } else {
        const ids = batch.map((m) => m.mtStockId);
        const del = await mtDeleteStockBatch(mtProductId, ids);
        if (!del.ok) break;
        const deletedCount = Math.max(0, Math.round(Number(del.data && del.data.deleted) || 0));
        if (deletedCount === batch.length) {
          confirmed = batch;
        } else if (deletedCount > 0) {
          // Partial delete: verifikasi ulang ke MasTumbas item mana yang masih eksis (tidak terhapus) -> kecualikan!
          const verify = await mtGetStock(mtProductId, { limit: 500 });
          if (verify.ok && verify.data && Array.isArray(verify.data.items)) {
            const stillThere = new Set(verify.data.items.map((x) => String(x && x.id)));
            const gone = batch.filter((m) => !stillThere.has(m.mtStockId));
            // Konservatif mutlak: hanya klaim bila jumlah yang hilang PERSIS sama dengan deletedCount.
            if (gone.length === deletedCount) {
              confirmed = gone;
            }
          }
          for (const m of batch) {
            if (!confirmed.some((c) => c.mtStockId === m.mtStockId)) skipMtIds.add(m.mtStockId);
          }
        } else {
          for (const m of batch) skipMtIds.add(m.mtStockId);
          continue;
        }
      }

      if (!confirmed.length) break;

      const claimed = await D.claimMtVaultKeysAsSold(order.id, confirmed, now);
      pulledForProd += claimed;
      pulledTotal += claimed;
      remaining -= claimed;

      if (claimed > 0) {
        await D.adjustMtCachedStock(productId, -claimed, now).catch(() => {});
        await D.adjustMtVaultUsable(productId, -claimed, now).catch(() => {});
      }
      if (claimed < batch.length) break;
    }

    perProduct[productId] = { pulled: pulledForProd, requested: sh.need };
  }

  return { ok: true, pulledTotal, perProduct };
}

// ── 4. Dorong stok baru 1 pintu ke MasTumbas + mt_vault D1 (tanpa tabrakan suffix4) ─

export function splitKeysUniqueSuffix4(keys, maxPerChunk = PUSH_CHUNK_MAX) {
  const chunks = [];
  for (const raw of keys) {
    const k = String(raw || '').trim();
    if (!k) continue;
    const s4 = keySuffix4(k);
    let placed = false;
    for (const ch of chunks) {
      if (ch.keys.length < maxPerChunk && (!s4 || !ch.seen.has(s4))) {
        ch.keys.push(k);
        if (s4) ch.seen.add(s4);
        placed = true;
        break;
      }
    }
    if (!placed) {
      const seen = new Set();
      if (s4) seen.add(s4);
      chunks.push({ keys: [k], seen });
    }
  }
  return chunks.map((c) => c.keys);
}

export async function pushStockToMastumbas({ productId, batchLabel, keys, now = Date.now() }) {
  if (!isMtConfigured()) return { ok: false, reason: 'unconfigured', message: 'MASTUMBAS_API_KEY belum dikonfigurasi.' };
  const cfg = PRODUCTS[productId];
  if (!cfg) return { ok: false, reason: 'unknown_product', message: 'Produk tidak dikenal.' };

  let cacheRow = (await D.getMtProductCacheMap())[productId] || null;
  if (!cacheRow || (cfg.variantMatch && !cacheRow.mt_variant_id)) {
    await syncMtProducts(now);
    cacheRow = (await D.getMtProductCacheMap())[productId] || null;
  }
  const mtProductId = (cacheRow && cacheRow.mt_product_id) || cfg.mtProductId;
  if (!mtProductId) return { ok: false, reason: 'no_mt_mapping', message: 'UUID produk MasTumbas belum terpetakan.' };
  if (cfg.variantMatch && !(cacheRow && cacheRow.mt_variant_id)) {
    return { ok: false, reason: 'no_variant_id', message: `Variant ID MasTumbas untuk ${productId} belum ditemukan.` };
  }

  // Saring duplikat yang sudah pernah ada di D1 sebelum dikirim ke MasTumbas
  const freshKeys = await D.filterNewKeysNotInStock(keys);
  if (!freshKeys.length) {
    return { ok: true, addedMt: 0, insertedVault: 0, duplicates: keys.length, chunks: 0 };
  }

  const baseLabel = String(batchLabel || `w-${new Date(now).toISOString().slice(0, 10)}`).replace(/\s+/g, '-').slice(0, 48);
  const chunks = splitKeysUniqueSuffix4(freshKeys, PUSH_CHUNK_MAX);
  let addedMt = 0;
  let insertedVault = 0;

  for (let i = 0; i < chunks.length; i += 1) {
    const label = chunks.length === 1 ? baseLabel : `${baseLabel}-${i + 1}`;
    const res = await mtAddStock(mtProductId, {
      credentials: chunks[i],
      label,
      variantId: cfg.variantMatch ? cacheRow.mt_variant_id : null,
    });
    if (!res.ok) {
      return {
        ok: false,
        reason: res.error?.code || 'mt_push_failed',
        message: `Gagal kirim ke MasTumbas di chunk ${i + 1}/${chunks.length}: ${res.error?.message || res.status}`,
        addedMt,
        insertedVault,
      };
    }
    const added = Math.max(0, Math.round(Number(res.data && res.data.added) || chunks[i].length));
    addedMt += added;
    const saved = await D.addMtVaultStock({ productId, mtLabel: label, keys: chunks[i], now });
    insertedVault += saved.inserted;
  }

  if (addedMt > 0) {
    await D.adjustMtCachedStock(productId, addedMt, now).catch(() => {});
  }

  return {
    ok: true,
    addedMt,
    insertedVault,
    duplicates: keys.length - freshKeys.length,
    chunks: chunks.length,
  };
}

// ── 5. Webhook MasTumbas (POST /api/mastumbas/webhook) ─────────────────────────

export async function handleMastumbasWebhook(request, env, ctx) {
  if (request.method !== 'POST') return send(405, { ok: false }, { Allow: 'POST' });

  const secret = mtWebhookSecret();
  if (!secret) return send(503, { ok: false, reason: 'webhook_unconfigured' });

  const rawBody = await request.text();
  const sigHeader = request.headers.get('X-MasTumbas-Signature') || '';
  const sig = await verifyMastumbasSignature(sigHeader, rawBody, secret);
  if (!sig.ok) return send(401, { ok: false, reason: sig.reason });

  let payload;
  try { payload = JSON.parse(rawBody); } catch { return send(400, { ok: false, reason: 'invalid_json' }); }
  if (!payload || typeof payload !== 'object') return send(400, { ok: false, reason: 'invalid_json' });

  const event = String(request.headers.get('X-MasTumbas-Event') || payload.event || '').trim();
  const modeHeader = String(request.headers.get('X-MasTumbas-Mode') || '').trim().toLowerCase();
  const livemode = payload.livemode === true && modeHeader !== 'test' && !(payload.data && payload.data.test === true);
  const deliveryId = String(request.headers.get('X-MasTumbas-Delivery') || payload.id || '').trim();

  // Event sandbox atau ping: selalu balas 200 tanpa menyentuh data live
  if (!livemode || event === 'ping') {
    return send(200, { ok: true, mode: livemode ? 'live' : 'test_ignored', event });
  }

  const now = Date.now();
  if (deliveryId) {
    const fresh = await D.recordMtWebhookDelivery(deliveryId, event, 1, now);
    if (!fresh) return send(200, { ok: true, duplicate: true });
  }

  if (event === 'order.paid' && payload.data && typeof payload.data === 'object') {
    const d = payload.data;
    const cacheRows = await D.listMtProductCache().catch(() => []);
    const qty = Math.max(1, Math.round(Number(d.quantity) || 1));
    const unitPrice = Math.max(0, Math.round(Number(d.unitPrice) || 0));
    const gross = qty * unitPrice;
    const localPid = resolveLocalProductId({
      mtProductId: d.productId,
      slug: d.productSlug,
      productName: d.productName,
      variantId: d.variantId,
      variantName: d.variantName,
      cacheRows,
    });

    if (d.itemId && d.orderNo) {
      await D.upsertMtSales([{
        itemId: String(d.itemId),
        orderNo: String(d.orderNo),
        productId: localPid,
        mtProductId: d.productId ? String(d.productId) : null,
        productName: d.productName ? String(d.productName) : null,
        variantName: d.variantName ? String(d.variantName) : null,
        buyerName: null, // dilengkapi oleh GET /sales di background agar akurat
        quantity: qty,
        unitPrice,
        gross,
        net: gross,      // nilai awal sebelum diganti net akurat dari GET /sales
        status: String(d.status || 'completed'),
        complaint: 0,
        paidAt: parseIsoMs(d.paidAt || payload.createdAt, now),
        syncedAt: now,
        preliminary: true,
      }]).catch((e) => console.error('mt webhook upsert:', e && e.message));
    }

    if (localPid) {
      await D.adjustMtCachedStock(localPid, -qty, now).catch(() => {});
    }

    // Jawab 200 cepat, lalu lengkapi buyerName + net akurat + refresh stok di background
    const bgWork = Promise.all([
      syncMtSales({ maxPages: 1, now }).catch((e) => console.error('mt webhook syncSales:', e && e.message)),
      syncMtProducts(now).catch((e) => console.error('mt webhook syncProducts:', e && e.message)),
    ]);
    if (ctx && ctx.waitUntil) ctx.waitUntil(bgWork);
    else await bgWork;
  }

  return send(200, { ok: true, event });
}

// ── 6. Cron sinkron berkala (hemat D1: fallback 30 menit, real-time tetap lewat webhook) ─

export async function runMastumbasCron(now = Date.now(), { runCleanup = true } = {}) {
  if (!isMtConfigured()) return { skipped: true, reason: 'unconfigured' };

  const [doneCfg, lastSalesCfg] = await Promise.all([
    D.getShopConfig('mt_sales_backfill_done'),
    D.getShopConfig('mt_sales_synced_at'),
  ]);

  const backfillDone = String(doneCfg?.value || '') === '1';
  const lastSync = Number(lastSalesCfg?.value || 0);

  // Jika backfill belum tuntas, langsung jalankan (maks 5 halaman/tick).
  // Setelah tuntas, webhook menangani update real-time; cron hanya jaring pengaman berkala.
  if (backfillDone && now - lastSync < CRON_SYNC_INTERVAL_MS) {
    return { skipped: true, reason: 'fresh' };
  }

  const [prodRes, salesRes] = await Promise.all([
    syncMtProducts(now).catch((e) => ({ ok: false, error: e && e.message })),
    syncMtSales({ maxPages: backfillDone ? 2 : 5, now }).catch((e) => ({ ok: false, error: e && e.message })),
  ]);
  if (runCleanup) {
    await D.cleanupOldMtWebhookDeliveries(now - WEBHOOK_RETENTION_MS).catch(() => {});
  }

  return { skipped: false, products: prodRes, sales: salesRes };
}
