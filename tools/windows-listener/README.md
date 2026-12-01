# Athhj QRIS Listener (Windows RDP `.exe`)

Listener native C# (.NET Framework 4.x) untuk membaca notifikasi **GoPay Merchant** dari emulator Android (LDPlayer, BlueStacks, Nox, MuMu) atau HP Android via ADB di Windows RDP, lalu meneruskannya ke Cloudflare Worker dengan tanda tangan **HMAC-SHA256**.

## Keamanan
- Hanya membaca notifikasi dari package whitelist (`com.gojek.gopaymerchant`, `com.gojek.gobiz`). Notifikasi aplikasi lain (WA, OTP, SMS, bank) langsung diabaikan.
- Mengirim request bertanda tangan `X-Device-Id`, `X-Timestamp`, `X-Nonce`, `X-Signature` (HMAC-SHA256).
- Menyimpan antrean retry lokal (`queue.json`) jika koneksi terputus sementara.

## Cara Pakai di RDP Windows
1. Salin `dist\AthhjQrisListener.exe` dan `dist\config.example.json` ke satu folder di RDP.
2. Ubah nama `config.example.json` menjadi `config.json` lalu isi `webhook_secret` sesuai secret `PAYMENT_WEBHOOK_SECRET` di Cloudflare Worker.
3. Aktifkan ADB Debugging di emulator RDP (atau colok HP via USB dengan USB Debugging aktif).
4. Tes koneksi heartbeat ke server:
   ```powershell
   .\AthhjQrisListener.exe --test
   ```
5. Jalankan listener utama (biarkan console terbuka atau jalankan via Task Scheduler saat startup):
   ```powershell
   .\AthhjQrisListener.exe
   ```

## Build Ulang dari Source
```powershell
powershell -ExecutionPolicy Bypass -File .\build.ps1
```
