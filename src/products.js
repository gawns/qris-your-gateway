// GET /api/products
// Mengambil data produk mastumbas.id dari endpoint JSON publik /api/products/{slug}
// (stok = availableQty), dengan scraping halaman produk sebagai cadangan.
// Cache edge 5 detik: berapa pun pengunjungnya, mastumbas.id hanya dibuka ~1x per 5 detik.

import { env } from 'cloudflare:workers';
import { edgeCached } from './lib/cache.js';
import { shopSnapshot } from './checkout.js';
import { DISCOUNT_PCT, PRODUCTS, ST_TOKEN_PRODUCT_IDS } from './lib/shop-config.js';

// Endpoint JSON publik mastumbas.id (tanpa login). {slug} diganti slug produk.
// Env API_URL_* OPSIONAL: hanya dipakai kalau mau menimpa URL default ini.
const STOCK_API = 'https://mastumbas.id/api/products/{slug}';

const getProducts = () => [
  // originalPrice = harga coret tetap (Rp). Kalau diisi, menggantikan comparePrice dari API / tebakan dari halaman.
  { id: 'chatgpt', url: 'https://mastumbas.id/product/api-key-chatgpt', slug: 'api-key-chatgpt',
    apiUrl: env.API_URL_CHATGPT || STOCK_API, originalPrice: 1000 },
  // Varian ChatGPT $0.1 (switch $1 / $0.1 di kartu ChatGPT).
  { id: 'chatgpt-01', url: 'https://mastumbas.id/product/api-key-0-1-chatgpt', slug: 'api-key-0-1-chatgpt',
    apiUrl: env.API_URL_CHATGPT_01 || STOCK_API },
  { id: 'anthropic', url: 'https://mastumbas.id/product/api-key-anthropic', slug: 'api-key-anthropic',
    apiUrl: env.API_URL_ANTHROPIC || STOCK_API, originalPrice: 1000 },
  // Varian Anthropic $0.1 (switch $1 / $0.1 di kartu Anthropic).
  { id: 'anthropic-01', url: 'https://mastumbas.id/product/api-key-0-1-claude', slug: 'api-key-0-1-claude',
    apiUrl: env.API_URL_ANTHROPIC_01 || STOCK_API },
  // Unlimited Tokens (kartu kanan). Harga dikunci di index.html (fixedPrice), jadi tanpa originalPrice di sini.
  { id: 'unlimited', url: 'https://mastumbas.id/product/unlimited-key', slug: 'unlimited-key',
    apiUrl: env.API_URL_UNLIMITED || STOCK_API },
];

const FETCH_TIMEOUT_MS = 4000;
const lastGood = {}; // cadangan di memori instance, dipakai kalau pengambilan gagal

function toInt(s) {
  const n = parseInt(String(s).replace(/[^\d]/g, ''), 10);
  return Number.isFinite(n) ? n : null;
}

function htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function readJsonLd(html) {
  const out = [];
  const re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    try { out.push(JSON.parse(m[1])); } catch (e) { /* abaikan */ }
  }
  return out;
}

function walk(node, fn) {
  if (!node || typeof node !== 'object') return;
  fn(node);
  (Array.isArray(node) ? node : Object.values(node)).forEach((c) => walk(c, fn));
}

const LABELS = ['Pengiriman', 'Delivery', 'Kredit', 'Credit', 'Batas', 'Limit', 'Masa berlaku', 'Kedaluwarsa', 'Expiry', 'Expires', 'Stok', 'Stock', 'Garansi', 'Warranty', 'Rating', 'Harga', 'Price', 'Deskripsi', 'Description', 'Terjual', 'Sold'];
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const STOP_RE = new RegExp('\\s(?:' + LABELS.map(esc).join('|') + ')\\b', 'i');

// Ambil teks yang mengikuti sebuah label, berhenti di label berikutnya.
function field(text, names) {
  const m = text.match(new RegExp('(?:' + names.map(esc).join('|') + ')\\s*[:\\-]?\\s*(.{2,80})', 'i'));
  if (!m) return null;
  const v = m[1].split(STOP_RE)[0].replace(/^[:\-\s]+|[\s.]+$/g, '');
  return v && v.length <= 60 ? v : null;
}

const GPT_SUFFIX_STOP = new Set(['Token', 'Plan', 'Api', 'Key', 'Family', 'Router', 'Mulai', 'Dari', 'Per', 'Dan', 'The', 'With', 'Model', 'Models']);

export function parseModels(text, id) {
  if (id.indexOf('anthropic') === 0) { // anthropic dan anthropic-01 sama-sama keluarga Claude
    const ids = [...new Set((text.match(/claude-[a-z]+-\d+(?:-\d+)*/gi) || []).map((s) => s.toLowerCase()))];
    const groups = {};
    ids.forEach((m) => {
      const f = m.split('-')[1];
      const g = f.charAt(0).toUpperCase() + f.slice(1);
      (groups[g] = groups[g] || []).push(m);
    });
    return Object.keys(groups).sort().map((g) => ({ g, items: groups[g].sort((a, b) => a.localeCompare(b, 'en', { numeric: true })) }));
  }
  if (id === 'unlimited') { // daftar di deskripsi produk: "Available Models:" lalu heading "(Claude)"/"(ChatGPT)" dan baris "- nama-model" sampai "//"
    const sec = String(text).split(/Available Models:?/i)[1];
    if (!sec) return [];
    const part = sec.split(/\/\/|Cara Pakai|Cara Redeem/i)[0];
    const FAM = { gemini: 'Gemini', gpt: 'ChatGPT', deepseek: 'DeepSeek', claude: 'Claude', tencent: 'Tencent', minimax: 'MiniMax' };
    const groups = {};
    const addItem = (g, raw) => {
      const cleaned = raw.replace(/\s+/g, ' ').replace(/-+$/, '').trim();
      const val = /^claude-/i.test(cleaned) ? cleaned.toLowerCase() : cleaned;
      if (!val) return;
      const arr = (groups[g] = groups[g] || []);
      if (!arr.includes(val)) arr.push(val);
    };
    if (/\r?\n/.test(part)) {
      let curGroup = '';
      for (const rawLine of part.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const gm = /^\(([^)]+)\)$/.exec(line);
        if (gm) { curGroup = gm[1].trim(); continue; }
        const im = /^[-•]\s*([a-z0-9][a-z0-9._\s-]*[a-z0-9])$/i.exec(line);
        if (!im) continue;
        const raw = im[1].trim();
        const first = raw.split(/[\s-]+/)[0].toLowerCase();
        const g = curGroup || FAM[first] || (first.charAt(0).toUpperCase() + first.slice(1));
        addItem(g, raw);
      }
    } else {
      for (const m of part.match(/claude-[a-z]+-\d+(?:-\d+)*/gi) || []) addItem('Claude', m);
      const reGpt = /\bGPT[ -](\d+(?:\.\d+)?)(?: ([A-Z][a-z]+))?/g;
      let gm;
      while ((gm = reGpt.exec(part))) addItem('ChatGPT', 'GPT ' + gm[1] + (gm[2] ? ' ' + gm[2] : ''));
      if (!Object.keys(groups).length) {
        const re = /(?:^|[\s>])-\s*([a-z0-9][a-z0-9._-]*)/gi;
        let m;
        while ((m = re.exec(part))) {
          const name = m[1].replace(/-+$/, '').toLowerCase();
          const f = name.split('-')[0];
          addItem(FAM[f] || (f.charAt(0).toUpperCase() + f.slice(1)), name);
        }
      }
    }
    return Object.keys(groups).map((g) => ({ g, items: groups[g] }));
  }
  if (id.indexOf('chatgpt') === 0) { // chatgpt dan chatgpt-01 sama-sama keluarga GPT
    const items = [];
    const re = /\bGPT[ -](\d+(?:\.\d+)?)(?: ([A-Z][a-z]+))?/g;
    let m;
    while ((m = re.exec(text))) {
      const suffix = m[2] && !GPT_SUFFIX_STOP.has(m[2]) ? ' ' + m[2] : '';
      const name = 'GPT ' + m[1] + suffix;
      if (items.indexOf(name) === -1) items.push(name);
    }
    return items.length ? [{ g: 'GPT', items }] : [];
  }
  return [];
}

function parseProduct(html, id) {
  const text = htmlToText(html);
  const res = { price: null, originalPrice: null, sold: null, rating: null, reviews: null, stock: null, stockCount: null };
  const how = {};

  // 1) JSON-LD (paling stabil kalau ada)
  readJsonLd(html).forEach((doc) => walk(doc, (n) => {
    if (n.offers && res.price === null) {
      const offer = Array.isArray(n.offers) ? n.offers[0] : n.offers;
      const p = Number(offer && (offer.price ?? offer.lowPrice));
      if (Number.isFinite(p) && p > 0) { res.price = Math.round(p); how.price = 'json-ld'; }
      const av = String((offer && offer.availability) || '');
      if (/InStock/i.test(av)) res.stock = 'Tersedia';
      else if (/OutOfStock|SoldOut/i.test(av)) res.stock = 'Habis';
      const lvl = offer && offer.inventoryLevel;
      const lv = Number(lvl && typeof lvl === 'object' ? lvl.value : lvl);
      if (lvl !== undefined && lvl !== null && Number.isFinite(lv) && lv >= 0) { res.stockCount = Math.round(lv); how.stockCount = 'json-ld'; }
    }
    if (n.aggregateRating && res.rating === null) {
      const r = Number(n.aggregateRating.ratingValue);
      const c = Number(n.aggregateRating.reviewCount ?? n.aggregateRating.ratingCount);
      if (Number.isFinite(r)) { res.rating = r; res.reviews = Number.isFinite(c) ? c : 0; how.rating = 'json-ld'; }
    }
  }));

  // 2) Cadangan: pola teks (Indonesia / Inggris)
  const prices = [];
  const reRp = /Rp\s?([\d.]+)/g;
  let mm;
  while ((mm = reRp.exec(text)) && prices.length < 2) { const v = toInt(mm[1]); if (v) prices.push(v); }
  if (res.price === null && prices.length) {
    res.price = Math.min.apply(null, prices);
    how.price = 'text';
  }
  if (res.price !== null) {
    // harga coret = angka Rp terbesar di dua harga pertama yang >= harga jual
    const above = prices.filter((v) => v >= res.price);
    res.originalPrice = above.length ? Math.max.apply(null, above) : res.price;
  }

  let m = text.match(/(\d[\d.,]*)\s*(?:terjual|sold)\b/i) || text.match(/\b(?:terjual|sold)\s*[:\-]?\s*(\d[\d.,]*)/i);
  if (m) { res.sold = toInt(m[1]); how.sold = 'text'; }

  if (res.rating === null) {
    m = text.match(/(\d(?:[.,]\d)?)\s*\/\s*5\b/);
    if (m) {
      res.rating = parseFloat(m[1].replace(',', '.'));
      const rv = text.match(/(\d[\d.,]*)\s*(?:ulasan|reviews?|penilaian)/i);
      res.reviews = rv ? toInt(rv[1]) : 0;
      how.rating = 'text';
    } else if (/(belum ada (ulasan|penilaian|rating)|no reviews yet|no ratings yet)/i.test(text)) {
      res.rating = 0; res.reviews = 0; how.rating = 'none';
    }
  }

  if (res.stock === null) {
    if (/(stok\s*habis|habis terjual|sold out|out of stock)/i.test(text)) res.stock = 'Habis';
    else if (/(tersedia|in stock|ready)/i.test(text)) res.stock = 'Tersedia';
  }

  // Jumlah stok dari halaman (hanya cadangan; API availableQty selalu menimpa ini)
  if (res.stockCount === null) {
    const sm = text.match(/\b(?:stok|stock)(?:\s+(?:tersisa|tersedia|saat ini))?\s*[:\-]?\s*(\d[\d.,]*)/i)
      || text.match(/(\d[\d.,]*)\s*(?:stok|stock|tersisa|in stock)\b/i);
    if (sm) { res.stockCount = toInt(sm[1]); how.stockCount = 'text'; }
  }

  // Fallback: state JSON tertanam di HTML (mis. "stock":2510)
  if (res.stockCount === null) {
    const jm = html.match(/"(?:stock|stok|stockCount|quantity|inventory|available)[A-Za-z_]*"\s*:\s*"?(\d+)"?/i);
    if (jm) { res.stockCount = parseInt(jm[1], 10); how.stockCount = 'embedded-json'; }
  }

  res.delivery = field(text, ['Pengiriman', 'Delivery']);
  res.credit = field(text, ['Kredit', 'Credit']);
  res.limit = field(text, ['Batas', 'Limit']);
  res.expires = field(text, ['Masa berlaku', 'Expiry', 'Expires']);
  const models = parseModels(text, id);
  res.models = models.length ? models : null;
  how.models = models.reduce((a, g) => a + g.items.length, 0);

  return { data: res, how, text };
}

// ---------- API JSON mastumbas.id ----------

const numOrNull = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

// Petakan JSON dari https://mastumbas.id/api/products/{slug} ke bentuk data kita.
// Hanya membaca field level atas (availableQty, price, ...), BUKAN array "related" (produk toko lain).
export function apiToData(j, id) {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
  const models = parseModels(String(j.description || ''), id);
  const qty = numOrNull(j.availableQty);
  const sla = numOrNull(j.deliverySlaMinutes);
  const variants = [];
  if (Array.isArray(j.variants)) {
    for (const v of j.variants) {
      if (!v || v.active === false || typeof v.name !== 'string') continue;
      const vp = numOrNull(v.price);
      const np = numOrNull(v.normalPrice) ?? numOrNull(v.comparePrice);
      const vq = numOrNull(v.availableQty);
      variants.push({
        name: v.name.trim(),
        price: vp,
        originalPrice: np && vp && np > vp ? np : vp,
        stockCount: vq === null ? 0 : Math.max(0, Math.round(vq)),
      });
    }
  }
  const paidVariants = variants.filter((v) => v.price !== null && v.price > 1);
  const inStockPaid = paidVariants.filter((v) => v.stockCount > 0);
  const pool = inStockPaid.length ? inStockPaid : paidVariants;
  const best = pool.length ? pool.reduce((a, b) => (b.price < a.price ? b : a), pool[0]) : null;
  return {
    price: best ? best.price : numOrNull(j.price),
    originalPrice: best ? best.originalPrice : numOrNull(j.comparePrice),
    sold: numOrNull(j.soldCount),
    rating: numOrNull(j.ratingAverage),
    reviews: numOrNull(j.ratingCount),
    stockCount: qty === null ? null : Math.max(0, Math.round(qty)),
    delivery: sla ? sla + ' menit' : null,
    models: models.length ? models : null,
    variants: variants.length ? variants : null,
  };
}

async function fetchApi(p, signal, headers) {
  if (!p.apiUrl) return { data: null, note: 'apiUrl belum diisi' };
  const url = p.apiUrl.replace('{slug}', p.slug || '');
  const r = await fetch(url, { signal, headers: Object.assign({}, headers, { accept: 'application/json' }) });
  if (!r.ok) return { data: null, note: 'API HTTP ' + r.status };
  const data = apiToData(await r.json(), p.id);
  if (!data) return { data: null, note: 'respons API bukan objek JSON' };
  return { data, note: data.stockCount === null ? 'availableQty tidak ada di respons' : 'ok' };
}

async function fetchOne(p) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  const ua = { 'user-agent': 'Mozilla/5.0 (compatible; router-thhj-status/1.0)', 'accept-language': 'id,en;q=0.8' };
  try {
    // halaman & API jalan bersamaan; salah satu gagal tidak membatalkan yang lain
    const pagePromise = (async () => {
      const r = await fetch(p.url + '?lang=id', {
        signal: ctrl.signal,
        headers: Object.assign({}, ua, { accept: 'text/html,application/xhtml+xml' }),
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const html = await r.text();
      return Object.assign({ html }, parseProduct(html, p.id));
    })().catch((error) => ({ error }));

    const apiPromise = fetchApi(p, ctrl.signal, Object.assign({}, ua, { referer: p.url }))
      .catch((e) => ({ data: null, note: 'API error: ' + String((e && e.message) || e) }));

    const [pg, api] = await Promise.all([pagePromise, apiPromise]);

    // dasar = hasil scraping HTML (kalau ada), lalu ditimpa field yang tersedia dari API
    const data = Object.assign(
      { price: null, originalPrice: null, sold: null, rating: null, reviews: null, stock: null, stockCount: null,
        delivery: null, credit: null, limit: null, expires: null, models: null, variants: null },
      pg.error ? {} : pg.data
    );
    const how = pg.error ? {} : Object.assign({}, pg.how);
    if (api.data) {
      Object.keys(api.data).forEach((k) => {
        const v = api.data[k];
        if (v === null || v === undefined) return;
        if (k === 'delivery' && data.delivery) return; // teks pengiriman dari halaman toko dipertahankan
        data[k] = v;
        how[k] = 'api';
      });
    }

    if (data.price === null && data.sold === null && data.stockCount === null) {
      throw pg.error || new Error('data tidak ditemukan di halaman maupun API');
    }
    // harga coret tetap dari konfigurasi produk (mis. $1 = Rp1000) menang atas comparePrice API
    if (p.originalPrice && data.price !== null) data.originalPrice = p.originalPrice;

    if (data.stockCount === null && data.stock === 'Habis') data.stockCount = 0; // habis tapi API tak kirim angka -> 0
    if (data.stockCount === 0) data.stock = 'Habis';
    else if (data.stockCount > 0 && data.stock !== 'Habis') data.stock = 'Tersedia';

    const out = Object.assign({ id: p.id }, data);
    lastGood[p.id] = out;

    // Petunjuk untuk mode debug: potongan teks di sekitar kata stok/stock/tersisa/sisa
    const stockHint = [];
    if (!pg.error) {
      const hre = /(?:stok|stock|tersisa|sisa)/gi;
      let hm;
      while ((hm = hre.exec(pg.text)) && stockHint.length < 4) stockHint.push(pg.text.slice(Math.max(0, hm.index - 40), hm.index + 80));
    }
    return {
      out,
      debug: {
        how, apiNote: api.note, pageError: pg.error ? String(pg.error.message || pg.error) : null,
        bytes: pg.html ? pg.html.length : 0, textStart: pg.text ? pg.text.slice(0, 600) : '', stockHint,
      },
    };
  } catch (e) {
    const msg = e && e.name === 'AbortError' ? 'timeout' : String((e && e.message) || e);
    if (lastGood[p.id]) return { out: Object.assign({ stale: true }, lastGood[p.id]), debug: { error: msg } };
    return { out: { id: p.id, error: msg }, debug: { error: msg } };
  } finally {
    clearTimeout(t);
  }
}

async function build(request) {
  const products = getProducts();
  const results = await Promise.all(products.map(fetchOne));

  // Empat produk key + varian unlimited: harga situs = harga MasTumbas - 5% (dari lib/pricing.js, SAMA dengan yang ditagih checkout),
  // harga MasTumbas jadi harga coret, dan stok tampil = gabungan 1 angka (stok web D1 + stok MasTumbas live).
  // Kalau D1 / harga tidak tersedia, kartu tetap tampil seperti biasa tanpa tombol Checkout.
  let snap = {};
  try { snap = await shopSnapshot(); } catch (e) { console.error('shopSnapshot:', e && e.message); }
  results.forEach((r) => {
    if (r.out.error) return;
    if (r.out.id === 'unlimited') {
      const sv = {};
      ['anthropic-100', 'chatgpt-200'].forEach((pid) => {
        const vs = snap[pid];
        if (vs) sv[pid] = { open: vs.open, stock: vs.stock, unit: vs.unit, mt: vs.mt, discountPct: DISCOUNT_PCT };
      });
      if (Object.keys(sv).length) r.out.shopVariants = sv;
      if (Array.isArray(r.out.variants)) {
        let sumPaid = 0;
        r.out.variants.forEach((v) => {
          const vn = String(v.name || '').toLowerCase();
          const pid = vn.includes('claude') ? 'anthropic-100' : (vn.includes('gpt') ? 'chatgpt-200' : null);
          const vs = pid ? snap[pid] : null;
          if (vs) {
            const mtLive = v.stockCount != null ? Math.max(0, Number(v.stockCount) || 0) : (vs.mtStock || 0);
            const webOnly = Math.max(0, Number(vs.webStock) || 0);
            v.stockCount = webOnly + mtLive;
            sumPaid += v.stockCount;
          }
        });
        if (sumPaid > 0 || r.out.stockCount === 0) {
          r.out.stockCount = sumPaid;
          r.out.stock = sumPaid > 0 ? 'Tersedia' : 'Habis';
        }
      }
      return;
    }
    const s = snap[r.out.id];
    if (!s) return;
    if (s.unit) {
      r.out.price = s.unit;
      r.out.originalPrice = s.mt;
      r.out.discountPct = DISCOUNT_PCT;
    }
    const mtLive = r.out.stockCount != null ? Math.max(0, Number(r.out.stockCount) || 0) : Math.max(0, Number(s.mtStock) || 0);
    const webOnly = Math.max(0, Number(s.webStock) || 0);
    const totalDisplay = webOnly + mtLive;
    r.out.stockCount = totalDisplay;
    r.out.stock = totalDisplay > 0 ? 'Tersedia' : 'Habis';
    r.out.shop = { open: s.open, stock: s.stock };
  });

  const stTokens = {};
  ST_TOKEN_PRODUCT_IDS.forEach((pid) => {
    const s = snap[pid];
    const cfg = PRODUCTS[pid];
    stTokens[pid] = {
      id: pid,
      title: cfg.title,
      tokens: cfg.tokens,
      open: s ? !!s.open : true,
      stock: s && Number(s.stock) > 0 ? Math.max(1001, Number(s.stock)) : 1001,
      unit: s && s.unit ? s.unit : cfg.fixedPrice,
      fixed: true,
    };
  });

  const body = { updatedAt: new Date().toISOString(), products: results.map((r) => r.out), stTokens };
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=60',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    },
  });
}

export const handleProducts = (request, ctx) => {
  if (request.method !== 'GET') {
    return new Response(JSON.stringify({ error: { message: 'Method not allowed', code: 405 } }), {
      status: 405,
      headers: {
        Allow: 'GET',
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }
  return edgeCached(request, ctx, () => build(request));
};