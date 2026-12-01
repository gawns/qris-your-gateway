/**
 * Example Aplikasi End-to-End: QRIS DANA Payment Gateway
 * Jalankan: npm run example
 *
 * Menjalankan flow lengkap dari nol sampai lunas menggunakan modul asli di src/:
 *   1. Checkout (/api/shop/checkout) -> buat order, kode unik (+1), QRIS DANA dinamis, notif Pending ke Admin Telegram
 *   2. Simulasi Notifikasi DANA Bisnis (id.dana) -> HMAC-SHA256 -> POST /api/payment/notify -> Auto-Approve!
 *   3. Verifikasi notif Webhook Discord Admin + Edit Pesan Telegram Admin menjadi Lunas
 *   4. Ambil status order (/api/shop/order) & keys (/api/shop/keys)
 *   5. Demo Manual Approve via Admin Bot Telegram (cf1 -> cf2 callback)
 */
import assert from 'node:assert/strict';

// 1. Siapkan environment demo sebelum mengimpor modul Worker
const env = globalThis.__ATHHJ_ENV || (globalThis.__ATHHJ_ENV = {});
const { crc16Ccitt } = await import('../src/lib/qris.js');

// Bangun contoh QRIS Statis DANA yang valid checksum CRC16-CCITT-nya
const sampleBody =
  '00020101021126570011ID.DANA.WWW011893600915000123456702091234567890303UMI' +
  '51440014ID.CO.QRIS.WWW0215ID10250000000010303UMI5204581653033605802ID' +
  '5917DANA BISNIS STORE6007JAKARTA61051234562070703A016304';
const SAMPLE_DANA_STATIC_QRIS = sampleBody + crc16Ccitt(sampleBody);

Object.assign(env, {
  BASE_DOMAIN: 'example.com',
  ALLOW_LOCAL_DEV_ORIGIN: '1',
  PAYMENT_WEBHOOK_SECRET: 'demo-hmac-webhook-secret-min-32-chars!!',
  SESSION_SECRET: 'demo-session-secret-min-32-characters!!',
  STOCK_SECRET: 'demo-stock-secret-min-32-characters!!!!',
  QRIS_STATIC_PAYLOAD: SAMPLE_DANA_STATIC_QRIS,
  QRIS_MERCHANT_NAME: 'DANA BISNIS STORE',
  QRIS_ALLOWED_PACKAGES: 'id.dana,com.gojek.gopaymerchant,com.gojek.gobiz',
  CHECKOUT_DISABLED: '0',
  CHECKOUT_MIN_AMOUNT: '0',
  TELEGRAM_BOT_TOKEN: '123456:DEMO-TELEGRAM-BOT-TOKEN',
  TELEGRAM_OWNER_ID: '777000111',
  TELEGRAM_ADMIN_ID: '777000222',
  DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/123456789/demo-hook',
  ADMIN_DISCORD_IDS: '999888777',
});

const { signGatewayPayload, WEBHOOK_PATH } = await import('../src/lib/qris.js');
const { encryptStock, sha256Hex } = await import('../src/lib/shop-crypto.js');
const { shopCreate, shopOrder, shopKeys, paymentNotify } = await import('../src/checkout.js');
const { handleTelegramWebhook } = await import('../src/webhook.js');

// 2. Mock D1 Database minimal untuk demo E2E
function createDemoDb() {
  const state = { orders: [], stock: [], payment_notifications: [], price_cache: [], order_tg_msgs: [], shop_config: [] };

  function runSql(sql, args) {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/^INSERT INTO orders/i.test(s)) {
      const [id, product_id, qty, unit_price, mt_price, amount, invoice_number, token_hash, ip_hash, created_at, expires_at, buyer_hash, discord_id, items, athhj_id, unique_code, pay_amount, qris_payload, payment_method] = args;
      state.orders.push({
        id, product_id, qty, unit_price, mt_price, amount, invoice_number,
        status: 'pending', token_hash, ip_hash, created_at, expires_at,
        buyer_hash, discord_id, items, athhj_id, unique_code, pay_amount, qris_payload, payment_method,
        delivered: 0, paid_at: null, deleted_at: null,
      });
      return { meta: { changes: 1 } };
    }
    if (/^UPDATE stock SET status = 'reserved'/i.test(s)) {
      const [oid, pid, qty] = args;
      const avail = state.stock.filter((x) => x.product_id === pid && x.status === 'available').slice(0, qty);
      for (const x of avail) { x.status = 'reserved'; x.order_id = oid; }
      return { meta: { changes: avail.length } };
    }
    if (/^UPDATE orders SET status = 'paid'/i.test(s)) {
      const [now, oid] = args;
      const o = state.orders.find((x) => x.id === oid && x.status !== 'paid');
      if (o) { o.status = 'paid'; o.paid_at = now; }
      return { meta: { changes: o ? 1 : 0 } };
    }
    if (/^UPDATE stock SET status = 'sold'.*status = 'reserved'/i.test(s)) {
      const [now, oid] = args;
      let changes = 0;
      for (const st of state.stock) {
        if (st.order_id === oid && st.status === 'reserved') { st.status = 'sold'; st.sold_at = now; changes += 1; }
      }
      return { meta: { changes } };
    }
    if (/^UPDATE orders SET delivered =/i.test(s)) {
      const oid = args[0];
      const o = state.orders.find((x) => x.id === oid);
      if (o) o.delivered = state.stock.filter((x) => x.order_id === oid && x.status === 'sold').length;
      return { meta: { changes: o ? 1 : 0 } };
    }
    if (/^INSERT OR IGNORE INTO payment_notifications/i.test(s)) {
      const [id, notif_hash, device_id, source, package_name, title, body, parsed_amount, matched_order_id, status, received_at] = args;
      if (state.payment_notifications.some((n) => n.notif_hash === notif_hash)) return { meta: { changes: 0 } };
      state.payment_notifications.push({ id, notif_hash, device_id, source, package_name, title, body, parsed_amount, matched_order_id, status, received_at });
      return { meta: { changes: 1 } };
    }
    if (/^UPDATE payment_notifications SET matched_order_id/i.test(s)) {
      const [matched_order_id, status, id] = args;
      const n = state.payment_notifications.find((x) => x.id === id);
      if (n) { n.matched_order_id = matched_order_id; n.status = status; }
      return { meta: { changes: n ? 1 : 0 } };
    }
    if (/^INSERT OR REPLACE INTO order_tg_msgs/i.test(s)) {
      const [order_id, chat_id, message_id, created_at] = args;
      state.order_tg_msgs = state.order_tg_msgs.filter((m) => m.order_id !== order_id);
      state.order_tg_msgs.push({ order_id, chat_id, message_id, created_at });
      return { meta: { changes: 1 } };
    }
    return { meta: { changes: 0 } };
  }

  function firstSql(sql, args) {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/^SELECT \* FROM price_cache WHERE product_id = \?/i.test(s)) return state.price_cache.find((p) => p.product_id === args[0]) || null;
    if (/^SELECT COUNT\(\*\) AS n FROM orders WHERE ip_hash = \?/i.test(s)) {
      return { n: state.orders.filter((o) => o.ip_hash === args[0] && o.status === 'pending' && o.expires_at > args[1]).length };
    }
    if (/^SELECT \* FROM orders WHERE status = 'pending' AND pay_amount = \?/i.test(s)) {
      return state.orders.find((o) => o.status === 'pending' && o.pay_amount === args[0] && o.expires_at > args[1]) || null;
    }
    if (/^SELECT \* FROM orders WHERE token_hash = \?/i.test(s)) return state.orders.find((o) => o.token_hash === args[0]) || null;
    if (/^SELECT \* FROM orders WHERE invoice_number = \?/i.test(s)) return state.orders.find((o) => o.invoice_number === args[0]) || null;
    if (/^SELECT delivered FROM orders WHERE id = \?/i.test(s)) {
      const o = state.orders.find((x) => x.id === args[0]);
      return o ? { delivered: o.delivered } : null;
    }
    if (/^SELECT \* FROM order_tg_msgs WHERE order_id = \?/i.test(s)) return state.order_tg_msgs.find((m) => m.order_id === args[0]) || null;
    if (/^SELECT value FROM shop_config/i.test(s)) return null;
    return null;
  }

  function allSql(sql, args) {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/^SELECT product_id, COUNT\(\*\) AS n FROM stock WHERE status = 'available'/i.test(s)) {
      const counts = {};
      for (const st of state.stock) if (st.status === 'available') counts[st.product_id] = (counts[st.product_id] || 0) + 1;
      return { results: Object.entries(counts).map(([product_id, n]) => ({ product_id, n })) };
    }
    if (/^SELECT pay_amount FROM orders WHERE status = 'pending'/i.test(s)) {
      const [now, lo, hi] = args;
      return { results: state.orders.filter((o) => o.status === 'pending' && o.expires_at > now && o.pay_amount >= lo && o.pay_amount <= hi).map((o) => ({ pay_amount: o.pay_amount })) };
    }
    if (/^SELECT product_id, key_enc FROM stock WHERE order_id = \? AND status = 'sold'/i.test(s)) {
      return { results: state.stock.filter((x) => x.order_id === args[0] && x.status === 'sold') };
    }
    return { results: [] };
  }

  return {
    state,
    prepare(sql) {
      const bound = (args) => ({
        async run() { return runSql(sql, args); },
        async first() { return firstSql(sql, args); },
        async all() { return allSql(sql, args); },
      });
      return { bind: (...args) => bound(args), ...bound([]) };
    },
    async batch(stmts) {
      const out = [];
      for (const st of stmts) out.push(await st.run());
      return out;
    },
  };
}

const db = createDemoDb();
env.CONVERT_DB = db;

const now = Date.now();
db.state.price_cache.push({ product_id: 'chatgpt', price: 20000, price_at: now, checked_at: now, pending_price: null });
db.state.stock.push(
  { id: 's1', product_id: 'chatgpt', key_enc: await encryptStock('sk-demo-key-0001'), key_hash: await sha256Hex('stock:sk-demo-key-0001'), hint: 'sk-d...0001', status: 'available', order_id: null },
  { id: 's2', product_id: 'chatgpt', key_enc: await encryptStock('sk-demo-key-0002'), key_hash: await sha256Hex('stock:sk-demo-key-0002'), hint: 'sk-d...0002', status: 'available', order_id: null },
);

// 3. Intercept fetch ke Telegram Bot API & Discord Webhook agar output terlihat jelas di terminal
let tgMsgSeq = 100;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  const body = init.body ? JSON.parse(init.body) : {};
  if (u.includes('api.telegram.org')) {
    const method = u.split('/').pop();
    if (method === 'sendMessage') {
      tgMsgSeq += 1;
      console.log(`\n[TELEGRAM BOT -> Owner ${body.chat_id}] (msg_id=${tgMsgSeq}):\n${body.text}`);
      if (body.reply_markup) console.log('  Inline Buttons:', JSON.stringify(body.reply_markup.inline_keyboard));
      return new Response(JSON.stringify({ ok: true, result: { message_id: tgMsgSeq } }), { status: 200 });
    }
    if (method === 'editMessageText') {
      console.log(`\n[TELEGRAM BOT EDIT msg_id=${body.message_id}]:\n${body.text}`);
      return new Response(JSON.stringify({ ok: true, result: { message_id: body.message_id } }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }
  if (u === env.DISCORD_WEBHOOK_URL) {
    const emb = body.embeds && body.embeds[0];
    console.log(`\n[DISCORD WEBHOOK -> Admin Channel]: ${emb?.title}`);
    for (const f of emb?.fields || []) console.log(`  - ${f.name}: ${f.value}`);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }
  return new Response(JSON.stringify({ ok: true }), { status: 200 });
};

const waitBg = [];
const ctx = { waitUntil(p) { waitBg.push(p); } };

console.log('=== STEP 1: Pembeli Checkout (QRIS DANA) ===');
const coRes = await shopCreate(new Request('http://localhost/api/shop/checkout', {
  method: 'POST',
  headers: { Host: 'localhost', Origin: 'http://localhost', 'Content-Type': 'application/json', 'CF-Connecting-IP': '127.0.0.1' },
  body: JSON.stringify({ items: [{ p: 'chatgpt', qty: 1 }] }),
}), ctx);
const co = await coRes.json();
await Promise.all(waitBg.splice(0));
assert.equal(co.ok, true);
console.log('Invoice      :', co.invoice);
console.log('Metode       :', co.payment_method);
console.log('Nominal Bayar:', co.pay_amount, `(harga ${co.amount} + kode unik ${co.unique_code})`);
console.log('QRIS Payload :', co.qris_payload.slice(0, 60) + '...');

console.log('\n=== STEP 2: Simulasi Listener HP/RDP DANA Bisnis (Auto-Approve) ===');
const notifBody = JSON.stringify({
  source: 'android-apk',
  package_name: 'id.dana',
  title: 'DANA Bisnis',
  text: `Kamu menerima Rp ${co.pay_amount.toLocaleString('id-ID')} melalui QRIS.`,
  posted_at: Date.now(),
  notif_id: 'dana-demo-001',
});
const ts = String(Date.now());
const nonce = 'nonce-demo-dana-01';
const sig = await signGatewayPayload(env.PAYMENT_WEBHOOK_SECRET, {
  deviceId: 'hp-dana-01',
  timestamp: ts,
  nonce,
  rawBody: notifBody,
});
const notifyRes = await paymentNotify(new Request('http://localhost' + WEBHOOK_PATH, {
  method: 'POST',
  headers: { 'X-Device-Id': 'hp-dana-01', 'X-Timestamp': ts, 'X-Nonce': nonce, 'X-Signature': sig },
  body: notifBody,
}), ctx);
const notifyJson = await notifyRes.json();
await Promise.all(waitBg.splice(0));
console.log('Webhook /api/payment/notify response:', notifyJson);
assert.equal(notifyJson.status, 'matched');

console.log('\n=== STEP 3: Halaman /bayar Polling Status & Ambil Keys ===');
const ordRes = await shopOrder(new Request('http://localhost/api/shop/order', {
  method: 'POST',
  headers: { Host: 'localhost', Origin: 'http://localhost', 'Content-Type': 'application/json', 'CF-Connecting-IP': '127.0.0.1' },
  body: JSON.stringify({ t: co.token }),
}));
const ord = await ordRes.json();
const keysRes = await shopKeys(new Request('http://localhost/api/shop/keys', {
  method: 'POST',
  headers: { Host: 'localhost', Origin: 'http://localhost', 'Content-Type': 'application/json', 'CF-Connecting-IP': '127.0.0.1' },
  body: JSON.stringify({ t: co.token }),
}));
const keysJson = await keysRes.json();
console.log('Order Status :', ord.order.status);
console.log('Delivered Key:', keysJson.keys);
assert.equal(ord.order.status, 'paid');
assert.deepEqual(keysJson.keys, ['sk-demo-key-0001']);

console.log('\n=== STEP 4: Demo Manual Approve via Admin Bot Telegram (cf1 -> cf2) ===');
const co2Res = await shopCreate(new Request('http://localhost/api/shop/checkout', {
  method: 'POST',
  headers: { Host: 'localhost', Origin: 'http://localhost', 'Content-Type': 'application/json', 'CF-Connecting-IP': '127.0.0.1' },
  body: JSON.stringify({ items: [{ p: 'chatgpt', qty: 1 }] }),
}), ctx);
const co2 = await co2Res.json();
await Promise.all(waitBg.splice(0));

for (const step of [`cf1:${co2.invoice}`, `cf2:${co2.invoice}`]) {
  await handleTelegramWebhook(new Request('http://localhost/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      callback_query: {
        id: 'cb-' + step,
        from: { id: Number(env.TELEGRAM_OWNER_ID) },
        message: { chat: { id: Number(env.TELEGRAM_OWNER_ID), type: 'private' }, message_id: tgMsgSeq },
        data: step,
      },
    }),
  }), env, ctx);
  await Promise.all(waitBg.splice(0));
}

const ord2Res = await shopOrder(new Request('http://localhost/api/shop/order', {
  method: 'POST',
  headers: { Host: 'localhost', Origin: 'http://localhost', 'Content-Type': 'application/json', 'CF-Connecting-IP': '127.0.0.1' },
  body: JSON.stringify({ t: co2.token }),
}));
const ord2 = await ord2Res.json();
console.log('Order 2 Status (Manual Confirm TG):', ord2.order.status);
assert.equal(ord2.order.status, 'paid');
console.log('\n✅ Semua alur QRIS DANA E2E berhasil dijalankan!');
