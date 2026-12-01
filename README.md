# QRIS DANA Payment Gateway + Auto Approve + Telegram Admin Bot + Discord Webhook

Salinan lengkap ("rangka-rangka") sistem **Payment Gateway QRIS Mandiri (default DANA Bisnis `id.dana`)** berbasis **Cloudflare Workers + D1**, lengkap dengan:

- **Checkout & QRIS Dinamis EMVCo (CRC16-CCITT)** + kode unik terkecil otomatis (`+1 .. +999`)
- **Halaman Bayar (`/bayar`)** dengan render QR code canvas, timer 15 menit, polling otomatis, unduh PNG QRIS, dan ambil/salin key
- **Auto-Approve Listener** (Android APK `NotificationListenerService` & Windows RDP C# `.exe` via ADB) dengan tanda tangan **HMAC-SHA256** ke `POST /api/payment/notify` & heartbeat ke `POST /api/payment/heartbeat`
- **Admin Bot Telegram (`/webhook`)**:
  - Notifikasi instan order pending ke Owner (`TELEGRAM_OWNER_ID`) dengan tombol inline `✅ Confirm` (`cf1` -> `cf2` konfirmasi 2x)
  - Auto-edit pesan pending di Telegram saat order **Lunas** (via auto-approve maupun manual) atau **Batal**
  - Perintah admin/owner: `/confirm`, `/cekorder`, `/input`, `/revoke`, `/config`, `/grosir`, `/order`, `/keys`
- **Discord Webhook & Bot**:
  - Notifikasi embed otomatis ke `DISCORD_WEBHOOK_URL` saat pembayaran lunas (`Pembayaran Masuk / Lunas`), pembayaran tanpa order aktif (`unmatched`), stok kurang, atau listener offline (`Listener QRIS Offline`)
- **Example Aplikasi**:
  - Storefront demo web: [`public/index.html`](public/index.html) -> `/bayar` ([`public/payment.html`](public/payment.html))
  - Script E2E runnable: [`example/demo-e2e-dana.mjs`](example/demo-e2e-dana.mjs)

---

## Struktur File Penting

- **Entry & Routing Worker**: `src/index.js`, `src/config.js`, `wrangler.jsonc`, `.dev.vars.example`
- **Payment Gateway & Auto-Approve**:
  - `src/checkout.js` — quote, buat order QRIS dinamis, status polling, cancel, `notifyAdminPendingOrder`, `editAdminOrderMessage`, `fulfill`, `paymentNotify`, `paymentHeartbeat`, `confirmOrderManual`, `shopCron`
  - `src/lib/qris.js` — TLV parser, CRC16-CCITT, `buildDynamicQris`, `parsePaymentNotification` (`id.dana` / DANA Bisnis & GoPay), `signGatewayPayload`, `verifyGatewayRequest`
  - `src/lib/checkout-db.js` — query D1 (orders, `allocateUniqueCode`, `payment_notifications`, `gateway_heartbeat`, `order_tg_msgs`, stock, dll.)
  - `src/lib/shop-config.js`, `src/lib/shop-crypto.js`, `src/lib/pricing.js`, `src/lib/invoice-msg.js`, `src/lib/http.js`
- **Notifikasi Telegram & Discord**:
  - `src/webhook.js` + `src/lib/telegram.js` — Bot Telegram webhook & API helper
  - `src/lib/discord.js` + `src/discord-bot.js` + `src/discord-link.js` — Discord Webhook embed, DM delivery, OAuth2 linking, Slash commands
  - `src/lib/athhj-sync.js` — OTP lintas aplikasi, revoke admin, riwayat order
- **Frontend & QR Generator**:
  - `public/index.html` — Example Storefront Aplikasi
  - `public/payment.html` — Halaman `/bayar`
  - `public/js/qrcode.js` — Generator QR Code murni JS
- **Aplikasi Listener Auto-Approve**:
  - `tools/android-listener/` — Source Android APK (Kotlin, `id.dana` sudah aktif di `ConfigStore.kt`)
  - `tools/windows-listener/` — Source C# & `dist/AthhjQrisListener.exe` (`id.dana` sudah di `Program.cs` & `config.example.json`)
- **Database Migrations**: `migrations/0001_*.sql` s.d. `migrations/0014_*.sql`

---

## Cara Menjalankan Test & Example Aplikasi (Lokal)

```bash
# Jalankan unit & integration test (termasuk DANA QRIS parser & QR decoder)
npm test

# Jalankan example aplikasi E2E (Checkout -> QRIS DANA -> Auto-Approve -> Webhook Discord & Telegram)
npm run example
```

---

## Cara Deploy ke Cloudflare Workers

1. Buat database D1 baru & salin `database_id` ke `wrangler.jsonc`:
   ```bash
   npx wrangler d1 create qris-gateway-db
   ```
2. Jalankan migrasi SQL ke D1:
   ```bash
   npx wrangler d1 migrations apply qris-gateway-db --remote
   ```
   *(atau eksekusi file `migrations/*.sql` satu per satu secara berurutan).*
3. Isi secret wajib di Cloudflare Worker:
   ```bash
   npx wrangler secret put SESSION_SECRET
   npx wrangler secret put STOCK_SECRET
   npx wrangler secret put PAYMENT_WEBHOOK_SECRET
   npx wrangler secret put QRIS_STATIC_PAYLOAD
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put TELEGRAM_OWNER_ID
   npx wrangler secret put DISCORD_WEBHOOK_URL
   ```
4. Deploy Worker:
   ```bash
   npm run deploy
   ```
5. Daftarkan webhook Telegram ke `https://<domain-kamu>/webhook`:
   ```bash
   curl -X POST "https://api.telegram.org/bot<TOKEN>/setWebhook" -d "url=https://<domain-kamu>/webhook"
   ```
   Lalu jalankan `npm run register:telegram` untuk mendaftarkan menu perintah bot.
6. Pasang Listener DANA (`tools/android-listener` atau `tools/windows-listener`) dengan `webhook_secret` yang sama dengan `PAYMENT_WEBHOOK_SECRET`, lalu pastikan `id.dana` ada di whitelist package.
