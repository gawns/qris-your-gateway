// Konfigurasi toko (checkout QRIS mandiri). Semua angka yang mungkin ingin diubah ada di sini.

// Enam produk key yang punya tombol Checkout. `title` dipakai di halaman bayar dan Discord.
// `mtProductId` adalah UUID produk di MasTumbas Seller API v1 (dapat diperbarui otomatis oleh syncMtProducts).
export const PRODUCTS = {
  'chatgpt':       { slug: 'api-key-chatgpt',     mtProductId: '59682cf9-ee55-4cdc-9c2d-7002b7344755', filePrefix: 'gpt-2',      title: 'OpenAI Family $2',     usdPrice: 2 },
  'chatgpt-01':    { slug: 'api-key-0-1-chatgpt', mtProductId: 'fc019b35-45c2-4ef3-b98e-3cbaee9a3159', filePrefix: 'gpt-0.2',    title: 'OpenAI Family $0.2',   usdPrice: 0.2 },
  'anthropic':     { slug: 'api-key-anthropic',   mtProductId: '899afdfa-505a-4c03-a85f-32c7e2020bd5', filePrefix: 'claude-2',   title: 'Anthropic Family $2',  usdPrice: 2 },
  'anthropic-01':  { slug: 'api-key-0-1-claude',  mtProductId: '83628213-f73d-4ab9-86f4-a07949b8ad4a', filePrefix: 'claude-0.1', title: 'Anthropic Family $0.1', usdPrice: 0.1 },
  'anthropic-100': { slug: 'unlimited-key',       mtProductId: 'e145684b-6480-4a98-ba4e-0745d83e7548', variantMatch: 'claude', filePrefix: 'claude-100', title: '100$ Claude',  usdPrice: 100 },
  'chatgpt-200':   { slug: 'unlimited-key',       mtProductId: 'e145684b-6480-4a98-ba4e-0745d83e7548', variantMatch: 'gpt',    filePrefix: 'claude-200', title: '200$ ChatGPT', usdPrice: 200 },
  'st-3m':         { isStToken: true, tokens: 3_000_000,     fixedPrice: 600,    filePrefix: 'st-3m',   title: 'ST Token 3M' },
  'st-10m':        { isStToken: true, tokens: 10_000_000,    fixedPrice: 2000,   filePrefix: 'st-10m',  title: 'ST Token 10M' },
  'st-20m':        { isStToken: true, tokens: 20_000_000,    fixedPrice: 4000,   filePrefix: 'st-20m',  title: 'ST Token 20M' },
  'st-40m':        { isStToken: true, tokens: 40_000_000,    fixedPrice: 8000,   filePrefix: 'st-40m',  title: 'ST Token 40M' },
  'st-100m':       { isStToken: true, tokens: 100_000_000,   fixedPrice: 15000,  filePrefix: 'st-100m', title: 'ST Token 100M' },
  'st-200m':       { isStToken: true, tokens: 200_000_000,   fixedPrice: 35000,  filePrefix: 'st-200m', title: 'ST Token 200M' },
  'st-400m':       { isStToken: true, tokens: 400_000_000,   fixedPrice: 70000,  filePrefix: 'st-400m', title: 'ST Token 400M' },
  'st-1b':         { isStToken: true, tokens: 1_000_000_000, fixedPrice: 180000, filePrefix: 'st-1b',   title: 'ST Token 1B' },
};
export const PRODUCT_IDS = Object.keys(PRODUCTS);
export const MT_PRODUCT_IDS = PRODUCT_IDS.filter((id) => !PRODUCTS[id].isStToken);
export const ST_TOKEN_PRODUCT_IDS = PRODUCT_IDS.filter((id) => !!PRODUCTS[id].isStToken);

export const DEFAULT_USD_IDR_RATE = 17000;
export const MIN_USD_IDR_RATE = 1000;
export const MAX_USD_IDR_RATE = 100000;
export const LN_MARKUP_PCT = 20;
export const LOCAL_PAYMENT_METHOD = 'QRIS DANA';
export const LN_PAYMENT_METHOD = 'QRIS Cross-Border (USD)';

export const SUPPORT_TG = 'gawns';                  // admin Telegram (t.me/<nama>), dipakai di pesan invoice bot
export const DISCOUNT_PCT = 5;                       // harga situs = harga MasTumbas - 5%
export const MAX_QTY = 500;                          // maksimal key per order
export const BIG_ORDER_QTY = 50;                     // di atas ini: wajib Authorize Discord, key + invoice dikirim bot lewat DM
export const ORDER_TTL_MIN = 15;                     // jatuh tempo QRIS dan masa key ditahan
export const ORDER_TTL_MS = ORDER_TTL_MIN * 60 * 1000;
export const MAX_PENDING_PER_IP = 2;                 // order belum dibayar per IP / Discord

export const PRICE_TTL_MS = 60 * 60 * 1000;          // harga MasTumbas di-fetch ulang tiap 1 jam
export const PRICE_STALE_MAX_MS = 6 * 60 * 60 * 1000; // kalau fetch gagal, harga lama masih dipakai sampai 6 jam
export const PRICE_JUMP_MAX = 0.3;                   // loncat > 30% dianggap tidak wajar: Checkout ditutup + alert Discord
export const ALERT_COOLDOWN_MS = 3 * 60 * 60 * 1000; // jeda antar alert harga yang sama

// Rumus harga. Math.round(66.5) = 67, jadi Rp70 -> Rp67.
export const discounted = (mtPrice) => Math.round((mtPrice * (100 - DISCOUNT_PCT)) / 100);
export const rupiah = (n) => 'Rp' + Number(n).toLocaleString('id-ID');
export const usdToIdr = (usd, rate = DEFAULT_USD_IDR_RATE) => Math.max(1, Math.round(Number(usd) * Number(rate)));
export const lnPriceIdr = (indoUnitPrice) => Math.max(1, Math.round((Number(indoUnitPrice) * (100 + LN_MARKUP_PCT)) / 100));
export const idrToUsd = (idrAmount, rate = DEFAULT_USD_IDR_RATE) => {
  const r = Number(rate) || DEFAULT_USD_IDR_RATE;
  const v = Number(idrAmount) / r;
  if (!Number.isFinite(v) || v <= 0) return 0;
  return v < 0.01 ? Number(v.toFixed(4)) : Number(v.toFixed(2));
};
export const formatUsd = (n) => {
  const num = Number(n) || 0;
  if (num > 0 && num < 0.01) {
    return '$' + num.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  }
  const isInt = Math.abs(num - Math.round(num)) < 1e-9;
  return '$' + num.toLocaleString('en-US', {
    minimumFractionDigits: isInt ? 0 : 2,
    maximumFractionDigits: 2,
  });
};

export function resolveGrosirPrice(baseUnitPrice, qty, tiers) {
  const q = Number(qty);
  if (!Array.isArray(tiers) || !tiers.length || !Number.isFinite(q) || q < 1) {
    return { applied: false, unit: baseUnitPrice, min_qty: null, base_unit: baseUnitPrice };
  }
  let best = null;
  for (const t of tiers) {
    const minQty = Number(t && t.min_qty);
    const price = Number(t && t.price);
    if (!Number.isInteger(minQty) || minQty < 2 || !Number.isFinite(price) || price < 1) continue;
    if (q >= minQty && (!best || minQty > best.min_qty)) {
      best = { min_qty: minQty, price: Math.round(price) };
    }
  }
  if (!best) {
    return { applied: false, unit: baseUnitPrice, min_qty: null, base_unit: baseUnitPrice };
  }
  return { applied: true, unit: best.price, min_qty: best.min_qty, base_unit: baseUnitPrice };
}
