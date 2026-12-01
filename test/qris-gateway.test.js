import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const env = globalThis.__ATHHJ_ENV || (globalThis.__ATHHJ_ENV = {});
Object.assign(env, {
  PAYMENT_WEBHOOK_SECRET: 'test-qris-webhook-secret-32-chars!!',
  QRIS_STATIC_PAYLOAD: '00020101021126610014COM.GO-JEK.WWW01189360091430627708820210G0627708820303UMI51440014ID.CO.QRIS.WWW0215ID10264698468890303UMI5204581653033605802ID5921GHKEYAS STORE, Gaming6006SLEMAN61055528562070703A01630402B3',
  QRIS_MERCHANT_NAME: 'GHKEYAS STORE, Gaming',
  CHECKOUT_DISABLED: '0',
  CHECKOUT_MIN_AMOUNT: '0',
  BASE_DOMAIN: 'athhj.my.id',
  SESSION_SECRET: 'test-session-secret-at-least-32-chars!!',
  UPSTREAM_KEY_SECRET: 'test-upstream-secret-at-least-32-chars!',
  STOCK_SECRET: 'test-stock-secret-at-least-32-chars!!!!',
  TELEGRAM_BOT_TOKEN: '123456:TEST-TG-TOKEN',
  TELEGRAM_OWNER_ID: '999000110',
  TELEGRAM_ADMIN_ID: '999000111',
  DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/111/admin-hook',
  ADMIN_DISCORD_IDS: 'dc-admin-1',
});

const TESTER_STATIC_QRIS = env.QRIS_STATIC_PAYLOAD;

const {
  crc16Ccitt,
  parseTlv,
  validateStaticQris,
  buildDynamicQris,
  extractMerchantName,
  parsePaymentNotification,
  signGatewayPayload,
  WEBHOOK_PATH,
  HEARTBEAT_PATH,
} = await import('../src/lib/qris.js');
const D = await import('../src/lib/checkout-db.js');
const { shopCreate, shopCancel, paymentNotify, paymentHeartbeat, shopCron } = await import('../src/checkout.js');

function createQrisMockDb() {
  const state = {
    orders: [],
    stock: [],
    payment_notifications: [],
    gateway_heartbeat: [],
    price_cache: [],
    order_tg_msgs: [],
  };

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
    if (/^UPDATE stock SET status = 'available'.*WHERE status = 'reserved'/i.test(s)) {
      const idSet = new Set(args);
      const expIds = new Set(state.orders.filter((o) => o.status === 'expired' && idSet.has(o.id)).map((o) => o.id));
      let changes = 0;
      for (const st of state.stock) {
        if (st.status === 'reserved' && expIds.has(st.order_id)) { st.status = 'available'; st.order_id = null; changes += 1; }
      }
      return { meta: { changes } };
    }
    if (/^UPDATE orders SET status = 'expired' WHERE id IN/i.test(s)) {
      const now = args[args.length - 1];
      const idSet = new Set(args.slice(0, -1));
      let changes = 0;
      for (const o of state.orders) {
        if (idSet.has(o.id) && o.status === 'pending' && o.expires_at <= now) { o.status = 'expired'; changes += 1; }
      }
      return { meta: { changes } };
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
    if (/^INSERT INTO gateway_heartbeat/i.test(s)) {
      const [device_id, source, last_seen_at, battery_pct, app_version] = args;
      const ex = state.gateway_heartbeat.find((h) => h.device_id === device_id);
      if (ex) {
        ex.source = source;
        ex.last_seen_at = last_seen_at;
        if (battery_pct != null) ex.battery_pct = battery_pct;
        if (app_version != null) ex.app_version = app_version;
        ex.alerted_at = null;
      } else {
        state.gateway_heartbeat.push({ device_id, source, last_seen_at, battery_pct, app_version, alerted_at: null });
      }
      return { meta: { changes: 1 } };
    }
    if (/^UPDATE gateway_heartbeat SET alerted_at/i.test(s)) {
      const [now, device_id] = args;
      const ex = state.gateway_heartbeat.find((h) => h.device_id === device_id);
      if (ex) ex.alerted_at = now;
      return { meta: { changes: ex ? 1 : 0 } };
    }
    if (/^UPDATE orders SET status = 'paid'/i.test(s)) {
      const [now, oid] = args;
      const o = state.orders.find((x) => x.id === oid && x.status !== 'paid');
      if (o) { o.status = 'paid'; o.paid_at = now; }
      return { meta: { changes: o ? 1 : 0 } };
    }
    if (/^UPDATE stock SET status = 'sold'/i.test(s)) {
      return { meta: { changes: 0 } };
    }
    if (/^UPDATE stock SET status = 'reserved', order_id = \?1/i.test(s)) {
      const [oid, pid, qty] = args;
      const avail = state.stock.filter((x) => x.product_id === pid && x.status === 'available').slice(0, qty);
      for (const x of avail) { x.status = 'reserved'; x.order_id = oid; }
      return { meta: { changes: avail.length } };
    }
    if (/^INSERT OR REPLACE INTO order_tg_msgs/i.test(s)) {
      const [order_id, chat_id, message_id, created_at] = args;
      state.order_tg_msgs = state.order_tg_msgs.filter((m) => m.order_id !== order_id);
      state.order_tg_msgs.push({ order_id, chat_id, message_id, created_at });
      return { meta: { changes: 1 } };
    }
    if (/^UPDATE orders SET status = 'cancelled' WHERE id = \? AND status = 'pending'/i.test(s)) {
      const o = state.orders.find((x) => x.id === args[0] && x.status === 'pending');
      if (o) o.status = 'cancelled';
      return { meta: { changes: o ? 1 : 0 } };
    }
    if (/^UPDATE stock SET status = 'available', order_id = NULL WHERE order_id = \?1 AND status = 'reserved'/i.test(s)) {
      const oid = args[0];
      const o = state.orders.find((x) => x.id === oid && x.status === 'cancelled');
      let changes = 0;
      if (o) {
        for (const st of state.stock) {
          if (st.order_id === oid && st.status === 'reserved') { st.status = 'available'; st.order_id = null; changes += 1; }
        }
      }
      return { meta: { changes } };
    }
    if (/^UPDATE orders SET delivered =/i.test(s)) {
      const oid = args[0];
      const o = state.orders.find((x) => x.id === oid);
      if (o) o.delivered = state.stock.filter((x) => x.order_id === oid && x.status === 'sold').length;
      return { meta: { changes: o ? 1 : 0 } };
    }
    return { meta: { changes: 0 } };
  }

  function firstSql(sql, args) {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/^SELECT \* FROM orders WHERE status = 'pending' AND pay_amount = \? AND expires_at > \?/i.test(s)) {
      return state.orders.find((o) => o.status === 'pending' && o.pay_amount === args[0] && o.expires_at > args[1]) || null;
    }
    if (/^SELECT \* FROM orders WHERE status IN \('expired', 'cancelled'\) AND pay_amount = \?/i.test(s)) {
      return state.orders
        .filter((o) => (o.status === 'expired' || o.status === 'cancelled') && o.pay_amount === args[0] && o.created_at >= args[1])
        .sort((a, b) => b.created_at - a.created_at)[0] || null;
    }
    if (/^SELECT delivered FROM orders WHERE id = \?/i.test(s)) {
      const o = state.orders.find((x) => x.id === args[0]);
      return o ? { delivered: o.delivered } : null;
    }
    if (/^SELECT \* FROM price_cache WHERE product_id = \?/i.test(s)) {
      return state.price_cache.find((p) => p.product_id === args[0]) || null;
    }
    if (/^SELECT COUNT\(\*\) AS n FROM orders WHERE ip_hash = \?/i.test(s)) {
      return { n: state.orders.filter((o) => o.ip_hash === args[0] && o.status === 'pending' && o.expires_at > args[1]).length };
    }
    if (/^SELECT \* FROM orders WHERE token_hash = \?/i.test(s)) {
      return state.orders.find((o) => o.token_hash === args[0]) || null;
    }
    if (/^SELECT \* FROM order_tg_msgs WHERE order_id = \?/i.test(s)) {
      return state.order_tg_msgs.find((m) => m.order_id === args[0]) || null;
    }
    return null;
  }

  function allSql(sql, args) {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/^SELECT id FROM orders WHERE status = 'pending' AND expires_at <= \?/i.test(s)) {
      const now = args[0];
      return {
        results: state.orders
          .filter((o) => o.status === 'pending' && o.expires_at <= now)
          .slice(0, 80)
          .map((o) => ({ id: o.id })),
      };
    }
    if (/^SELECT pay_amount FROM orders WHERE status = 'pending'/i.test(s)) {
      const [now, lo, hi] = args;
      return {
        results: state.orders
          .filter((o) => o.status === 'pending' && o.expires_at > now && o.pay_amount >= lo && o.pay_amount <= hi)
          .map((o) => ({ pay_amount: o.pay_amount })),
      };
    }
    if (/^SELECT \* FROM gateway_heartbeat WHERE last_seen_at <= \?1/i.test(s)) {
      const [staleBefore, cooldownBefore] = args;
      return {
        results: state.gateway_heartbeat.filter(
          (h) => h.last_seen_at <= staleBefore && (h.alerted_at == null || h.alerted_at <= cooldownBefore)
        ),
      };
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

test('validateStaticQris & buildDynamicQris produce valid EMVCo dynamic QRIS with CRC16-CCITT', () => {
  const tags = validateStaticQris(TESTER_STATIC_QRIS);
  assert.equal(tags.find((t) => t.tag === '01').value, '11');
  assert.equal(extractMerchantName(TESTER_STATIC_QRIS), 'GHKEYAS STORE, Gaming');

  assert.throws(() => validateStaticQris(TESTER_STATIC_QRIS.slice(0, -4) + 'FFFF'), /Checksum CRC16/);

  const dyn = buildDynamicQris(TESTER_STATIC_QRIS, 15001);
  assert.equal(dyn.merchantName, 'GHKEYAS STORE, Gaming');
  const dynTags = parseTlv(dyn.payload);
  assert.equal(dynTags.find((t) => t.tag === '01').value, '12');
  assert.equal(dynTags.find((t) => t.tag === '54').value, '15001');
  const expectedCrc = crc16Ccitt(dyn.payload.slice(0, -4));
  assert.equal(dyn.payload.slice(-4), expectedCrc);
});

test('parsePaymentNotification accurately parses real GoPay Merchant screenshot format and rejects noise', () => {
  const r1 = parsePaymentNotification({
    packageName: 'com.gojek.gopaymerchant',
    title: 'Pembayaran QRIS statis diterima',
    text: 'Rp 1 di GHKEYAS STORE, Gaming.',
  });
  assert.deepEqual(r1, { ok: true, amount: 1, merchant: 'GHKEYAS STORE, Gaming', provider: 'QRIS GoPay' });

  const r2 = parsePaymentNotification({
    packageName: 'com.gojek.gopaymerchant',
    title: 'Pembayaran QRIS statis diterima',
    text: 'Rp 15.001 di GHKEYAS STORE, Gaming.',
  });
  assert.deepEqual(r2, { ok: true, amount: 15001, merchant: 'GHKEYAS STORE, Gaming', provider: 'QRIS GoPay' });

  const r3 = parsePaymentNotification({
    packageName: 'com.gojek.gopaymerchant',
    title: 'Pembayaran QRIS dinamis diterima',
    text: 'Rp 1.250.003 di GHKEYAS STORE, Gaming.',
  });
  assert.deepEqual(r3, { ok: true, amount: 1250003, merchant: 'GHKEYAS STORE, Gaming', provider: 'QRIS GoPay' });

  assert.equal(parsePaymentNotification({
    packageName: 'com.whatsapp',
    title: 'Pembayaran QRIS statis diterima',
    text: 'Rp 15.001 di GHKEYAS STORE, Gaming.',
  }).ok, false);

  assert.equal(parsePaymentNotification({
    packageName: 'com.gojek.gopaymerchant',
    title: 'Promo spesial GoPay Merchant!',
    text: 'Dapatkan cashback Rp 50.000 sekarang',
  }).ok, false);

  assert.equal(parsePaymentNotification({
    packageName: 'com.gojek.gopaymerchant',
    title: 'Pembayaran QRIS statis diterima',
    text: 'Rp 0 di GHKEYAS STORE, Gaming.',
  }).ok, false);

  // DANA Bisnis (id.dana) incoming QRIS notifications
  const d1 = parsePaymentNotification({
    packageName: 'id.dana',
    title: 'DANA Bisnis',
    text: 'Kamu menerima Rp 15.001 melalui QRIS.',
  });
  assert.deepEqual(d1, { ok: true, amount: 15001, merchant: null, provider: 'QRIS DANA' });

  const d2 = parsePaymentNotification({
    packageName: 'id.dana',
    title: 'Pembayaran QRIS berhasil diterima',
    text: 'Saldo masuk Rp125.002 di Toko Kamu',
  });
  assert.deepEqual(d2, { ok: true, amount: 125002, merchant: null, provider: 'QRIS DANA' });

  // Reject outgoing DANA transfers
  assert.equal(parsePaymentNotification({
    packageName: 'id.dana',
    title: 'DANA',
    text: 'Berhasil mengirim Rp 50.000 melalui QRIS',
  }).ok, false);
});

test('allocateUniqueCode allocates smallest available +1 first and reuses after expiration', async () => {
  const db = createQrisMockDb();
  env.CONVERT_DB = db;
  const now = Date.now();

  const a1 = await D.allocateUniqueCode(15000, now);
  assert.deepEqual(a1, { uniqueCode: 1, payAmount: 15001 });
  await D.insertOrder({
    id: 'o1', productId: 'chatgpt', qty: 1, unitPrice: 15000, mtPrice: 16000, amount: 15000,
    uniqueCode: a1.uniqueCode, payAmount: a1.payAmount, qrisPayload: 'x', paymentMethod: 'QRIS GoPay',
    invoice: 'ATH-1', tokenHash: 'th1', ipHash: 'ip1', createdAt: now, expiresAt: now + 60000,
  });

  const a2 = await D.allocateUniqueCode(15000, now);
  assert.deepEqual(a2, { uniqueCode: 2, payAmount: 15002 });
  await D.insertOrder({
    id: 'o2', productId: 'chatgpt', qty: 1, unitPrice: 15000, mtPrice: 16000, amount: 15000,
    uniqueCode: a2.uniqueCode, payAmount: a2.payAmount, qrisPayload: 'x', paymentMethod: 'QRIS GoPay',
    invoice: 'ATH-2', tokenHash: 'th2', ipHash: 'ip1', createdAt: now, expiresAt: now + 60000,
  });

  // Expire o1, keep o2 active -> +1 is reused first!
  db.state.orders[0].expires_at = now - 1000;
  await D.releaseExpired(now);
  const a3 = await D.allocateUniqueCode(15000, now);
  assert.deepEqual(a3, { uniqueCode: 1, payAmount: 15001 });
});

test('paymentNotify deduplicates repeats, alerts unmatched/expired candidates, and shopCron alerts stale heartbeat', async () => {
  const db = createQrisMockDb();
  env.CONVERT_DB = db;
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  try {
    const now = Date.now();
    db.state.orders.push({
      id: 'o-exp', product_id: 'chatgpt', qty: 1, unit_price: 30000, mt_price: 32000, amount: 30000,
      unique_code: 1, pay_amount: 30001, payment_method: 'QRIS GoPay', invoice_number: 'ATH-EXP-30001',
      status: 'expired', token_hash: 'thexp', ip_hash: 'ip1', created_at: now - 1000000, expires_at: now - 10000,
      delivered: 0,
    });

    const body = JSON.stringify({
      source: 'windows-rdp',
      package_name: 'com.gojek.gopaymerchant',
      title: 'Pembayaran QRIS statis diterima',
      text: 'Rp 30.001 di GHKEYAS STORE, Gaming.',
      posted_at: now,
      notif_id: 'notif-30001',
    });
    const ts = String(now);
    const nonce = 'nonce-dedup-1';
    const sig = await signGatewayPayload(env.PAYMENT_WEBHOOK_SECRET, {
      deviceId: 'rdp-win-01',
      timestamp: ts,
      nonce,
      rawBody: body,
    });

    const pending1 = [];
    const res1 = await paymentNotify(new Request('https://athhj.my.id' + WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'X-Device-Id': 'rdp-win-01', 'X-Timestamp': ts, 'X-Nonce': nonce, 'X-Signature': sig },
      body,
    }), { waitUntil(p) { pending1.push(p); } });
    const j1 = await res1.json();
    assert.equal(j1.status, 'unmatched');
    assert.equal(j1.candidate_invoice, 'ATH-EXP-30001');
    await Promise.all(pending1);
    assert.ok(calls.some((c) => c.url === env.DISCORD_WEBHOOK_URL && c.init.body.includes('/confirm ATH-EXP-30001')));

    // Duplicate notif_id -> status: duplicate, no second Discord alert
    const beforeCalls = calls.length;
    const res2 = await paymentNotify(new Request('https://athhj.my.id' + WEBHOOK_PATH, {
      method: 'POST',
      headers: { 'X-Device-Id': 'rdp-win-01', 'X-Timestamp': ts, 'X-Nonce': 'nonce-dedup-2', 'X-Signature': await signGatewayPayload(env.PAYMENT_WEBHOOK_SECRET, { deviceId: 'rdp-win-01', timestamp: ts, nonce: 'nonce-dedup-2', rawBody: body }) },
      body,
    }), { waitUntil() {} });
    assert.equal((await res2.json()).status, 'duplicate');
    assert.equal(calls.length, beforeCalls);

    // Heartbeat + stale alert via shopCron
    const hbBody = JSON.stringify({ source: 'android-apk', battery_pct: 88, app_version: 'apk-1.0.0' });
    const hbSig = await signGatewayPayload(env.PAYMENT_WEBHOOK_SECRET, { deviceId: 'hp-01', timestamp: ts, nonce: 'hb-nonce-1', rawBody: hbBody });
    const hbRes = await paymentHeartbeat(new Request('https://athhj.my.id' + HEARTBEAT_PATH, {
      method: 'POST',
      headers: { 'X-Device-Id': 'hp-01', 'X-Timestamp': ts, 'X-Nonce': 'hb-nonce-1', 'X-Signature': hbSig },
      body: hbBody,
    }));
    assert.equal(hbRes.status, 200);
    assert.equal(db.state.gateway_heartbeat[0].battery_pct, 88);

    // Simulate 12 minutes later -> shopCron sends offline alert
    await shopCron(now + 12 * 60 * 1000);
    assert.ok(calls.some((c) => c.url === env.DISCORD_WEBHOOK_URL && c.init.body.includes('Listener QRIS Offline')));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('shopCreate sends instant Telegram Admin pending notification with Invoice and cf1 confirm button', async () => {
  const db = createQrisMockDb();
  env.CONVERT_DB = db;
  const now = Date.now();
  db.state.price_cache.push({ product_id: 'chatgpt', price: 20000, price_at: now, checked_at: now, pending_price: null });
  db.state.stock.push({ id: 'stk-pend-1', product_id: 'chatgpt', key_enc: 'enc', status: 'available', order_id: null });

  const tgCalls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    tgCalls.push({ url: String(url), init });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 77 } }), { status: 200 });
  };

  try {
    const pending = [];
    const res = await shopCreate(new Request('https://athhj.my.id/api/shop/checkout', {
      method: 'POST',
      headers: {
        Host: 'athhj.my.id',
        Origin: 'https://athhj.my.id',
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '198.51.100.77',
      },
      body: JSON.stringify({ items: [{ p: 'chatgpt', qty: 1 }] }),
    }), { waitUntil(p) { pending.push(p); } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.match(body.invoice, /^ATH-/);

    await Promise.all(pending);
    const tgAlert = tgCalls.find((c) => c.url.includes('/sendMessage'));
    assert.ok(tgAlert, 'Expected Telegram owner pending order notification');
    const parsed = JSON.parse(tgAlert.init.body);
    assert.equal(String(parsed.chat_id), env.TELEGRAM_OWNER_ID);
    assert.notEqual(String(parsed.chat_id), env.TELEGRAM_ADMIN_ID);
    assert.match(parsed.text, new RegExp(`Pembayaran Pending - ${body.invoice}`));
    assert.equal(parsed.reply_markup.inline_keyboard[0][0].callback_data, `cf1:${body.invoice}`);

    // Cancelling order edits the tracked Telegram message to "Pesanan batal - invoice - harga"
    const cancelPending = [];
    const cancelRes = await shopCancel(new Request('https://athhj.my.id/api/shop/cancel', {
      method: 'POST',
      headers: {
        Host: 'athhj.my.id',
        Origin: 'https://athhj.my.id',
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '198.51.100.77',
      },
      body: JSON.stringify({ t: body.token }),
    }), { waitUntil(p) { cancelPending.push(p); } });
    assert.equal(cancelRes.status, 200);
    await Promise.all(cancelPending);
    const editCall = tgCalls.find((c) => c.url.includes('/editMessageText'));
    assert.ok(editCall, 'Expected shopCancel to edit Telegram pending message');
    const edited = JSON.parse(editCall.init.body);
    assert.equal(edited.message_id, 77);
    assert.match(edited.text, new RegExp(`Pesanan batal - ${body.invoice} - Rp19\\.001`));
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ── ISO/IEC 18004 QR Decoder + Reed-Solomon Syndrome Verifier ──────────────────
const ECC_CODEWORDS = [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28];
const NUM_BLOCKS_M = [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49];

function gfMul(a, b) {
  let r = 0;
  for (let i = 7; i >= 0; i--) {
    r = (r << 1) ^ ((r >>> 7) * 0x11d);
    r ^= ((b >>> i) & 1) * a;
  }
  return r;
}

function gfPow(base, exp) {
  let r = 1;
  for (let i = 0; i < exp; i++) r = gfMul(r, base);
  return r;
}

function evalPoly(poly, x) {
  let y = 0;
  for (let i = 0; i < poly.length; i++) y = gfMul(y, x) ^ poly[i];
  return y;
}

test('public/js/qrcode.js generates valid scannable Version >= 7 QR Code with zero RS syndrome and exact byte round-trip', () => {
  const code = fs.readFileSync(new URL('../public/js/qrcode.js', import.meta.url), 'utf8');
  const sandbox = { globalThis: {} };
  vm.runInNewContext(code, sandbox);
  const QRCodeGen = sandbox.globalThis.QRCodeGen;
  assert.ok(QRCodeGen && typeof QRCodeGen.encode === 'function');

  const { payload } = buildDynamicQris(TESTER_STATIC_QRIS, 15001);
  const qr = QRCodeGen.encode(payload, 'M');
  assert.ok(qr.version >= 7, `Expected QR version >= 7 for ${payload.length} bytes, got v${qr.version}`);

  const ver = qr.version;
  const size = qr.size;
  assert.equal(size, ver * 4 + 17);

  // Build function mask matching ISO 18004
  const isFn = Array.from({ length: size }, () => Array(size).fill(false));
  const markRect = (x0, y0, w, h) => {
    for (let y = y0; y < y0 + h; y++) {
      for (let x = x0; x < x0 + w; x++) {
        if (x >= 0 && x < size && y >= 0 && y < size) isFn[y][x] = true;
      }
    }
  };
  markRect(0, 0, 9, 9);
  markRect(size - 8, 0, 8, 9);
  markRect(0, size - 8, 9, 8);
  for (let i = 0; i < size; i++) { isFn[6][i] = true; isFn[i][6] = true; }
  const numAlign = Math.floor(ver / 7) + 2;
  const step = ver === 32 ? 26 : Math.ceil((ver * 4 + 4) / (numAlign * 2 - 2)) * 2;
  const alignPos = [6];
  for (let p = ver * 4 + 10; alignPos.length < numAlign; p -= step) alignPos.splice(1, 0, p);
  for (let i = 0; i < alignPos.length; i++) {
    for (let j = 0; j < alignPos.length; j++) {
      if (!((i === 0 && j === 0) || (i === 0 && j === alignPos.length - 1) || (i === alignPos.length - 1 && j === 0))) {
        markRect(alignPos[i] - 2, alignPos[j] - 2, 5, 5);
      }
    }
  }
  if (ver >= 7) {
    markRect(size - 11, 0, 3, 6);
    markRect(0, size - 11, 6, 3);
  }

  // Read format bits around top-left finder & verify ECC=M (0) + mask
  let fmtBits = 0;
  for (let i = 0; i <= 5; i++) fmtBits |= (qr.modules[i][8] ? 1 : 0) << i;
  fmtBits |= (qr.modules[7][8] ? 1 : 0) << 6;
  fmtBits |= (qr.modules[8][8] ? 1 : 0) << 7;
  fmtBits |= (qr.modules[8][7] ? 1 : 0) << 8;
  for (let i = 9; i < 15; i++) fmtBits |= (qr.modules[8][14 - i] ? 1 : 0) << i;
  const unmaskedFmt = fmtBits ^ 0x5412;
  const fmtData = unmaskedFmt >>> 10;
  assert.equal((fmtData >>> 3) & 3, 0, 'Format ECC bits should encode M (00)');
  const mask = fmtData & 7;
  assert.equal(mask, qr.mask);

  // Extract raw bits in zigzag order and unmask
  const maskFn = (m, x, y) => {
    switch (m) {
      case 0: return (x + y) % 2 === 0;
      case 1: return y % 2 === 0;
      case 2: return x % 3 === 0;
      case 3: return (x + y) % 3 === 0;
      case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
      case 5: return ((x * y) % 2 + (x * y) % 3) === 0;
      case 6: return ((x * y) % 2 + (x * y) % 3) % 2 === 0;
      case 7: return ((x + y) % 2 + (x * y) % 3) % 2 === 0;
    }
  };
  const bits = [];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!isFn[y][x]) {
          const val = qr.modules[y][x] ^ maskFn(mask, x, y);
          bits.push(val ? 1 : 0);
        }
      }
    }
  }

  const rawBytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    let b = 0;
    for (let k = 0; k < 8; k++) b = (b << 1) | bits[i + k];
    rawBytes.push(b);
  }

  // De-interleave & check Reed-Solomon syndrome on every block
  const numBlocks = NUM_BLOCKS_M[ver];
  const eccLen = ECC_CODEWORDS[ver];
  const shortLen = Math.floor(rawBytes.length / numBlocks);
  const numShort = numBlocks - (rawBytes.length % numBlocks);
  const blocks = Array.from({ length: numBlocks }, () => []);
  let idx = 0;
  for (let i = 0; i < shortLen - eccLen; i++) {
    for (let b = 0; b < numBlocks; b++) blocks[b].push(rawBytes[idx++]);
  }
  for (let b = numShort; b < numBlocks; b++) blocks[b].push(rawBytes[idx++]);
  for (let i = 0; i < eccLen; i++) {
    for (let b = 0; b < numBlocks; b++) blocks[b].push(rawBytes[idx++]);
  }
  assert.equal(idx, rawBytes.length);

  for (let b = 0; b < numBlocks; b++) {
    for (let rootExp = 0; rootExp < eccLen; rootExp++) {
      assert.equal(evalPoly(blocks[b], gfPow(2, rootExp)), 0, `Non-zero RS syndrome in block ${b} root ${rootExp}`);
    }
  }

  // Reassemble data bytes & decode Byte-mode payload
  const dataBytes = [];
  for (let b = 0; b < numBlocks; b++) {
    dataBytes.push(...blocks[b].slice(0, blocks[b].length - eccLen));
  }
  const dataBits = [];
  for (const byte of dataBytes) {
    for (let k = 7; k >= 0; k--) dataBits.push((byte >>> k) & 1);
  }
  const readInt = (pos, len) => {
    let v = 0;
    for (let i = 0; i < len; i++) v = (v << 1) | dataBits[pos + i];
    return v;
  };
  assert.equal(readInt(0, 4), 4, 'Expected Byte mode indicator 0100');
  const ccLen = ver <= 9 ? 8 : 16;
  const byteLen = readInt(4, ccLen);
  const outBytes = new Uint8Array(byteLen);
  for (let i = 0; i < byteLen; i++) outBytes[i] = readInt(4 + ccLen + i * 8, 8);
  const decoded = new TextDecoder().decode(outBytes);
  assert.equal(decoded, payload);
});
