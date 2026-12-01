// Daftarkan menu slash command Telegram (publik untuk semua user, /input & /revoke khusus chat admin)
// serta tombol Menu Mini App (/bayar).
// Jalankan sekali dari lokal:
//   TELEGRAM_BOT_TOKEN=... TELEGRAM_ADMIN_ID=... node scripts/register-telegram.mjs
import { syncTelegramCommands, miniAppUrl } from '../src/lib/telegram.js';

if (!process.env.TELEGRAM_BOT_TOKEN) {
  console.error('Isi TELEGRAM_BOT_TOKEN.');
  process.exit(1);
}

const ok = await syncTelegramCommands(process.env);
console.log('syncTelegramCommands + MenuButton:', ok ? 'OK' : 'FAILED', '| MiniApp URL:', miniAppUrl(process.env));
if (!ok) process.exit(1);
