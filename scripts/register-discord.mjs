// Mendaftarkan perintah Discord ke bot Discord. Jalankan SEKALI dari komputermu (bukan di Worker):
//   DISCORD_APP_ID=... DISCORD_BOT_TOKEN=... node scripts/register-discord.mjs
// Setelah itu isi "Interactions Endpoint URL" di Discord Developer Portal dengan https://athhj.my.id/api/discord
const appId = process.env.DISCORD_APP_ID;
const token = process.env.DISCORD_BOT_TOKEN;
if (!appId || !token) {
  console.error('Isi DISCORD_APP_ID dan DISCORD_BOT_TOKEN.');
  process.exit(1);
}

const inputCommand = {
  name: 'input',
  description: 'Tambah stok key dari file .txt (satu key per baris)',
  default_member_permissions: '0',
  dm_permission: false,
  options: [
    { type: 11, name: 'key', description: 'File .txt berisi key murni, satu per baris', required: true },
    { type: 4, name: 'count', description: 'Jumlah key di file (harus sama dengan jumlah baris)', required: true, min_value: 1, max_value: 5000 },
    {
      type: 3, name: 'produk', description: 'Produk tujuan', required: true,
      choices: [
        { name: 'OpenAI Family $2', value: 'chatgpt' },
        { name: 'OpenAI Family $0.2', value: 'chatgpt-01' },
        { name: 'Anthropic Family $2', value: 'anthropic' },
        { name: 'Anthropic Family $0.1', value: 'anthropic-01' },
        { name: '100$ Claude', value: 'anthropic-100' },
        { name: '200$ ChatGPT', value: 'chatgpt-200' },
      ],
    },
    { type: 3, name: 'batch-name', description: 'Nama batch (untuk catatan)', required: true, max_length: 60 },
  ],
};

const removeCommand = {
  name: 'remove',
  description: 'Lihat semua batch stok dan hapus batch (khusus admin)',
  default_member_permissions: '0',
  dm_permission: false,
};

const revokeCommand = {
  name: 'revoke',
  description: 'Cabut atau ganti key bermasalah milik customer/invoice (khusus admin)',
  default_member_permissions: '0',
  dm_permission: false,
  options: [
    { type: 3, name: 'target', description: 'Nomor invoice (ATH-...) atau key yang bermasalah', required: true, min_length: 8, max_length: 400 },
    { type: 3, name: 'pengganti', description: 'Key pengganti manual (opsional, kosongkan untuk ambil dari stok)', required: false, min_length: 8, max_length: 400 },
  ],
};

const whoCommand = {
  name: 'who',
  description: 'Cek athhj ID (#XXXX), platform tertaut, dan waktu Auth since',
};

const orderCommand = {
  name: 'order',
  description: 'Lihat riwayat transaksi (Berhasil, Pending, Gagal) & tombol Ambil Keys',
};

const putusAksesCommand = {
  name: 'putusakses',
  description: 'Putuskan tautan akun Discord & Telegram dari website athhj.my.id',
};

const cekorderCommand = {
  name: 'cekorder',
  description: 'Lihat detail order ID siapa pun (termasuk restricted) & download all keys (khusus admin)',
  default_member_permissions: '0',
  options: [
    { type: 3, name: 'invoice', description: 'Nomor invoice / Order ID (contoh: ATH-...)', required: true, min_length: 8, max_length: 64 },
    { type: 5, name: 'download', description: 'Langsung kirim semua file .txt keys sekarang (opsional)', required: false },
  ],
};

const helpCommand = {
  name: 'help',
  description: 'Tampilkan panduan perintah dan tautan Admin Telegram (@athhjRouter_Bot)',
};

const keysCommand = {
  name: 'keys',
  description: 'Panduan ambil keys invoice secara privat lewat DM (verifikasi OTP lintas aplikasi)',
  options: [
    { type: 3, name: 'invoice', description: 'Khusus Admin: nomor invoice untuk unduh cepat', required: false, min_length: 8, max_length: 64 },
  ],
};

const generateCommand = {
  name: 'generate',
  description: 'Generate kupon token ST bebas (1M–10B, RPM 1–300, khusus admin)',
  default_member_permissions: '0',
  dm_permission: false,
  options: [
    {
      type: 3,
      name: 'paket',
      description: 'Jumlah token bebas (contoh: 1m, 2m, 4m, 50m, 10b)',
      required: true,
    },
    { type: 4, name: 'jumlah', description: 'Jumlah kupon (1-500, Admin maks total 50M/hari)', required: false, min_value: 1, max_value: 500 },
    { type: 4, name: 'rpm', description: 'Rate limit RPM per key (1-300, default 20)', required: false, min_value: 1, max_value: 300 },
  ],
};

const kuponCommand = {
  name: 'kupon',
  description: 'Kelola kupon dan API key ST Token (khusus admin)',
  default_member_permissions: '0',
  dm_permission: false,
  options: [
    { type: 1, name: 'stok', description: 'Lihat ringkasan stok kupon & key ST aktif' },
    {
      type: 1, name: 'list', description: 'Daftar kupon ST terbaru',
      options: [
        { type: 3, name: 'status', description: 'Filter status', required: false, choices: [
          { name: 'unused', value: 'unused' }, { name: 'used', value: 'used' },
          { name: 'expired', value: 'expired' }, { name: 'revoked', value: 'revoked' },
        ] },
        { type: 3, name: 'batch', description: 'ID batch', required: false },
        { type: 3, name: 'paket', description: 'Filter paket (3m..1b)', required: false },
      ],
    },
    {
      type: 1, name: 'lookup', description: 'Cek detail kupon SOTO atau key sk-st-',
      options: [{ type: 3, name: 'target', description: 'Kode kupon atau API key', required: true }],
    },
    {
      type: 1, name: 'revoke', description: 'Cabut kupon SOTO, key sk-st-, atau batch',
      options: [
        { type: 3, name: 'target', description: 'Kode kupon atau sk-st- key', required: false },
        { type: 3, name: 'batch', description: 'Atau batch ID yang dicabut', required: false },
      ],
    },
    {
      type: 1, name: 'extend', description: 'Perpanjang batas redeem batch kupon',
      options: [
        { type: 3, name: 'batch', description: 'Batch ID', required: true },
        { type: 4, name: 'hari', description: 'Jumlah hari tambahan (1-365)', required: true, min_value: 1, max_value: 365 },
      ],
    },
  ],
};

const res = await fetch('https://discord.com/api/v10/applications/' + appId + '/commands', {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bot ' + token },
  body: JSON.stringify([inputCommand, removeCommand, revokeCommand, cekorderCommand, generateCommand, kuponCommand, whoCommand, orderCommand, keysCommand, putusAksesCommand, helpCommand]),
});
console.log(res.status, await res.text());
