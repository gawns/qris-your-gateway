# Athhj QRIS Listener (Android `.apk`)

Aplikasi Android super ringan buatan sendiri untuk mendengarkan notifikasi pembayaran **GoPay Merchant** dan mengirimkannya ke Cloudflare Worker dengan tanda tangan **HMAC-SHA256**.

## Keamanan & Privasi
- **Whitelist keras:** Hanya memproses notifikasi dari `com.gojek.gopaymerchant` (dan `com.gojek.gobiz`). Semua notifikasi aplikasi lain (WA, SMS, OTP, email, m-banking) diabaikan seketika.
- **Izin minimal:** Hanya `INTERNET`, `ACCESS_NETWORK_STATE`, `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_DATA_SYNC`, `POST_NOTIFICATIONS`, `RECEIVE_BOOT_COMPLETED`, dan `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`. Tanpa akses SMS, Kontak, Lokasi, Kamera, atau File.
- **Antrean retry lokal** (`queue.json`) dan **heartbeat otomatis** setiap 5 menit lengkap dengan persentase baterai.

## Cara Build `.apk` Otomatis di GitHub Actions (Tanpa Android Studio)
1. Push repository ini ke **private GitHub repository** kamu.
2. Buka tab **Actions** → pilih workflow **Build Android QRIS Listener APK** → klik **Run workflow**.
3. Setelah selesai (~2 menit), download artifact **`AthhjQrisListener-apk`** lalu install `app-debug.apk` di HP Android (atau emulator RDP).

## Cara Pakai di HP / Emulator
1. Buka aplikasi **Athhj QRIS Listener**.
2. Isi `Base URL Worker` (`https://athhj.my.id`), `Device ID` (mis. `hp-gopay-01`), dan `PAYMENT_WEBHOOK_SECRET`.
3. Tekan **Simpan Konfigurasi & Mulai Service**.
4. Tekan **Buka Pengaturan Notification Access** → aktifkan **Athhj QRIS Listener**.
5. Tekan **Matikan Penghemat Baterai** → izinkan agar tidak dimatikan sistem saat layar mati.
6. Tekan **Tes Koneksi (Heartbeat)** dan pastikan muncul **Koneksi OK!**.
