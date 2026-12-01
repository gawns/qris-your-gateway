// Helper Telegram Bot API: kirim pesan, kirim dokumen .txt (sendDocument), jawab callback, unduh file, dan cek admin.
// Tidak pernah melempar error pada operasi kirim agar webhook dan notifikasi tetap stabil.

const TG_API = 'https://api.telegram.org';

const botToken = (env) => String(env?.TELEGRAM_BOT_TOKEN || '').trim();

export function telegramBotUsername(env) {
  return String(env?.TELEGRAM_BOT_USERNAME || 'athhjRouter_Bot').trim().replace(/^@/, '') || 'athhjRouter_Bot';
}

export function miniAppUrl(env) {
  const explicit = String(env?.TELEGRAM_MINIAPP_URL || '').trim();
  if (/^https:\/\//i.test(explicit)) return explicit;
  const site = String(env?.SITE_URL || '').trim().replace(/\/+$/, '');
  if (/^https:\/\//i.test(site)) return `${site}/bayar`;
  const base = String(env?.BASE_DOMAIN || 'athhj.my.id').trim().toLowerCase().replace(/^\.+|\.+$/g, '') || 'athhj.my.id';
  const sub = String(env?.SITE_SUBDOMAIN || '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  const host = sub ? `${sub}.${base}` : base;
  return `https://${host}/bayar`;
}

export function isTelegramOwner(env, chatId) {
  const raw = String(env?.TELEGRAM_OWNER_ID || '').trim();
  const target = String(chatId || '').trim();
  if (!raw || !target) return false;
  return raw.split(',').map((s) => s.trim()).filter(Boolean).includes(target);
}

export function isTelegramAdmin(env, chatId) {
  const raw = String(env?.TELEGRAM_ADMIN_ID || '').trim();
  const target = String(chatId || '').trim();
  if (!raw || !target) return false;
  return raw.split(',').map((s) => s.trim()).filter(Boolean).includes(target);
}

export function isTelegramStaff(env, chatId) {
  return isTelegramOwner(env, chatId) || isTelegramAdmin(env, chatId);
}

export async function sendTelegramMessage(env, chatId, text, extra = {}) {
  const token = botToken(env);
  if (!token || !chatId) return { ok: false, status: 0, description: 'TELEGRAM_BOT_TOKEN atau chatId kosong' };
  const payload = {
    chat_id: String(chatId),
    text: String(text || '').slice(0, 4096),
    disable_web_page_preview: true,
    ...extra,
  };
  try {
    const r = await fetch(`${TG_API}/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) {
      console.error('telegram sendMessage failed:', r.status, j.description || '');
      return { ok: false, status: r.status, result: null, description: j.description || '' };
    }
    return { ok: true, status: r.status, result: j.result || null, description: '' };
  } catch (e) {
    console.error('telegram sendMessage error:', e && e.message);
    return { ok: false, status: 0, result: null, description: (e && e.message) || 'network_error' };
  }
}

export async function editTelegramMessage(env, chatId, messageId, text, extra = {}) {
  const token = botToken(env);
  if (!token || !chatId || !messageId) return { ok: false, status: 0, description: 'parameter kosong' };
  const payload = {
    chat_id: String(chatId),
    message_id: Number(messageId),
    text: String(text || '').slice(0, 4096),
    disable_web_page_preview: true,
    ...extra,
  };
  try {
    const r = await fetch(`${TG_API}/bot${token}/editMessageText`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) {
      console.error('telegram editMessageText failed:', r.status, j.description || '');
      return { ok: false, status: r.status, result: null, description: j.description || '' };
    }
    return { ok: true, status: r.status, result: j.result || null, description: '' };
  } catch (e) {
    console.error('telegram editMessageText error:', e && e.message);
    return { ok: false, status: 0, result: null, description: (e && e.message) || 'network_error' };
  }
}

export async function sendTelegramDocument(env, chatId, filename, content, caption = '') {
  const token = botToken(env);
  if (!token || !chatId) return { ok: false, status: 0, description: 'TELEGRAM_BOT_TOKEN atau chatId kosong' };
  const safeName = String(filename || 'keys.txt').trim() || 'keys.txt';
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('document', new Blob([String(content || '')], { type: 'text/plain; charset=utf-8' }), safeName);
  if (caption) form.append('caption', String(caption).slice(0, 1024));
  try {
    const r = await fetch(`${TG_API}/bot${token}/sendDocument`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(15000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) {
      console.error('telegram sendDocument failed:', r.status, j.description || '');
      return { ok: false, status: r.status, result: null, description: j.description || '' };
    }
    return { ok: true, status: r.status, result: j.result || null, description: '' };
  } catch (e) {
    console.error('telegram sendDocument error:', e && e.message);
    return { ok: false, status: 0, result: null, description: (e && e.message) || 'network_error' };
  }
}

export async function answerTelegramCallback(env, callbackQueryId, text = '', showAlert = false) {
  const token = botToken(env);
  if (!token || !callbackQueryId) return false;
  try {
    const payload = { callback_query_id: String(callbackQueryId) };
    if (text) payload.text = String(text).slice(0, 200);
    if (showAlert) payload.show_alert = true;
    const r = await fetch(`${TG_API}/bot${token}/answerCallbackQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });
    return r.ok;
  } catch {
    return false;
  }
}

export async function downloadTelegramFile(env, fileId, maxBytes = 2_000_000) {
  const token = botToken(env);
  if (!token || !fileId) return { ok: false, reason: 'missing_token' };
  try {
    const metaRes = await fetch(`${TG_API}/bot${token}/getFile?file_id=${encodeURIComponent(String(fileId))}`, {
      signal: AbortSignal.timeout(8000),
    });
    const meta = await metaRes.json().catch(() => ({}));
    if (!metaRes.ok || !meta.ok || !meta.result || !meta.result.file_path) {
      return { ok: false, reason: 'get_file_failed' };
    }
    if (meta.result.file_size && Number(meta.result.file_size) > maxBytes) {
      return { ok: false, reason: 'too_large' };
    }
    const fileRes = await fetch(`${TG_API}/file/bot${token}/${meta.result.file_path}`, {
      signal: AbortSignal.timeout(15000),
    });
    if (!fileRes.ok) return { ok: false, reason: 'download_failed' };
    const text = (await fileRes.text()).replace(/^\uFEFF/, '');
    if (text.length > maxBytes) return { ok: false, reason: 'too_large' };
    return { ok: true, text };
  } catch (e) {
    console.error('telegram downloadFile error:', e && e.message);
    return { ok: false, reason: 'network_error' };
  }
}

const PUBLIC_TG_COMMANDS = [
  { command: 'who', description: 'Cek athhj ID (#XXXX) dan status tautan akun' },
  { command: 'order', description: 'Lihat riwayat transaksi & tombol Ambil Keys' },
  { command: 'keys', description: 'Unduh file .txt keys (tertaut Discord + Telegram)' },
  { command: 'putusakses', description: 'Putuskan tautan akun dari athhj.my.id' },
  { command: 'help', description: 'Panduan perintah & kontak admin' },
];

const ADMIN_TG_COMMANDS = [
  ...PUBLIC_TG_COMMANDS,
  { command: 'generate', description: 'Admin: buat kupon token (maks 10M, maks 3x/hari)' },
  { command: 'stok', description: 'Admin: cek ringkasan kupon & key ST Token' },
  { command: 'list', description: 'Admin: daftar batch/kupon terbaru' },
  { command: 'lookup', description: 'Admin: cek status kupon atau key ST Token' },
  { command: 'input', description: 'Admin: tambah stok key (teks atau file .txt)' },
  { command: 'config', description: 'Admin: atur kurs USD->IDR pembayaran LN' },
  { command: 'grosir', description: 'Admin: atur harga grosir (minbeli & harga)' },
];

const OWNER_TG_COMMANDS = [
  ...ADMIN_TG_COMMANDS.filter((c) => c.command !== 'generate'),
  { command: 'generate', description: 'Owner: buat kupon token 3M-1B tanpa batas' },
  { command: 'extend', description: 'Owner: tambah kuota token ke key/kupon' },
  { command: 'cekorder', description: 'Owner: cek detail order ID siapa pun & unduh all keys' },
  { command: 'revoke', description: 'Owner: cabut kupon/key redeem atau invoice ATH' },
  { command: 'confirm', description: 'Owner: lunaskan manual invoice (darurat)' },
];

export async function syncTelegramMenuButton(env) {
  const token = botToken(env);
  if (!token) return false;
  try {
    const r = await fetch(`${TG_API}/bot${token}/setChatMenuButton`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        menu_button: {
          type: 'web_app',
          text: 'Beli Key',
          web_app: { url: miniAppUrl(env) },
        },
      }),
      signal: AbortSignal.timeout(8000),
    });
    return r.ok;
  } catch (e) {
    console.error('syncTelegramMenuButton error:', e && e.message);
    return false;
  }
}

export async function syncTelegramCommands(env) {
  const token = botToken(env);
  if (!token) return false;
  try {
    const pushForIds = (rawIds, commands) =>
      String(rawIds || '')
        .split(',')
        .map((s) => s.trim())
        .filter((s) => /^-?\d+$/.test(s))
        .map((id) =>
          fetch(`${TG_API}/bot${token}/setMyCommands`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ commands, scope: { type: 'chat', chat_id: Number(id) } }),
            signal: AbortSignal.timeout(8000),
          }).catch(() => null)
        );

    const p1 = fetch(`${TG_API}/bot${token}/setMyCommands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commands: PUBLIC_TG_COMMANDS, scope: { type: 'default' } }),
      signal: AbortSignal.timeout(8000),
    });
    const adminCalls = pushForIds(env?.TELEGRAM_ADMIN_ID, ADMIN_TG_COMMANDS);
    const ownerCalls = pushForIds(env?.TELEGRAM_OWNER_ID, OWNER_TG_COMMANDS);
    const p3 = syncTelegramMenuButton(env);
    const [r1] = await Promise.all([p1, ...adminCalls, ...ownerCalls, p3]);
    return !!(r1 && r1.ok);
  } catch (e) {
    console.error('syncTelegramCommands error:', e && e.message);
    return false;
  }
}
