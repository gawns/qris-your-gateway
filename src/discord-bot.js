// POST /api/discord: endpoint interaksi bot Discord.
//   Publik: /who, /order (tombol Ambil Keys -> kirim .txt langsung tanpa OTP), /putusakses, /help
//   Admin (ADMIN_DISCORD_IDS): /input, /remove, /revoke
// Tanda tangan Ed25519 selalu diverifikasi. Balasan user bersifat permanen (non-ephemeral) dengan Embed rapi.
import { env } from 'cloudflare:workers';
import { verifyInteraction, isDiscordAdmin, isDiscordOwner, sendEmbed, sendDm, notifyAdminStockInput, COLOR, wibShort } from './lib/discord.js';
import { PRODUCT_IDS, MT_PRODUCT_IDS, PRODUCTS } from './lib/shop-config.js';
import { stCall } from './lib/st-client.js';
import {
  addStock, stockCounts, fillShortOrders, listBatches, countBatchAvailable, removeBatch,
  getAccountByDiscord, getOrdersByAthhjId, getOrderByInvoice, isAccountOrderOwner, keysByProductForOrder, itemsOf,
} from './lib/checkout-db.js';
import { limit } from './lib/http.js';
import { buildInvoiceDm, supportLine } from './lib/invoice-msg.js';
import { telegramBotUsername, sendTelegramMessage } from './lib/telegram.js';
import {
  UNLINKED_MSG,
  formatAthhjId,
  isDualLinked,
  formatOrderCompact,
  disconnectUserAccess,
  categorizeOrders,
  startCrossAppOtp,
  verifyCrossAppOtp,
  executeAdminRevoke,
  inspectOrderForAdmin,
  buildAdminOrderFields,
} from './lib/athhj-sync.js';

const MAX_KEYS = 5000;
const MAX_BYTES = 2_000_000;
const json = (body) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json; charset=utf-8' } });
const reply = (content, ephemeral = true) => json({ type: 4, data: { content, flags: ephemeral ? 64 : 0 } });
const replyEmbed = (embed, ephemeral = false, components) => json({
  type: 4,
  data: { embeds: [embed], flags: ephemeral ? 64 : 0, ...(components ? { components } : {}) },
});
const deferReply = (ephemeral = true) => json(ephemeral ? { type: 5, data: { flags: 64 } } : { type: 5 });

function makeEmbed({ title, description, color = COLOR.info, fields, footer = 'athhj.my.id · router.thhj' }) {
  return {
    author: { name: 'athhj.my.id · router.thhj' },
    title: String(title || '').slice(0, 250),
    ...(description ? { description: String(description).slice(0, 3800) } : {}),
    color,
    ...(fields && fields.length ? { fields } : {}),
    footer: { text: footer },
    timestamp: new Date().toISOString(),
  };
}

const runBg = (ctx, promise) => {
  const p = Promise.resolve(promise).catch((e) => console.error('discord bg error:', e && e.message));
  if (ctx && ctx.waitUntil) ctx.waitUntil(p);
  return p;
};

async function followup(token, payload) {
  try {
    const r = await fetch('https://discord.com/api/v10/webhooks/' + env.DISCORD_APP_ID + '/' + token + '/messages/@original', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) console.error('discord followup HTTP', r.status);
  } catch (e) { console.error('discord followup error:', e && e.message); }
}

async function runInput(i, opts, att, uid) {
  const token = i.token;
  try {
    const u = new URL(att.url);
    if (!/(^|\.)discordapp\.(com|net)$/.test(u.hostname)) return followup(token, { content: 'Lampiran harus berasal dari Discord.' });
    const res = await fetch(att.url, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) return followup(token, { content: 'Gagal mengunduh lampiran (HTTP ' + res.status + ').' });
    const text = (await res.text()).replace(/^\uFEFF/, '');
    if (text.length > MAX_BYTES) return followup(token, { content: 'File terlalu besar.' });

    const lines = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (!lines.length) return followup(token, { content: 'File kosong.' });
    if (lines.length > MAX_KEYS) return followup(token, { content: 'Maksimal ' + MAX_KEYS + ' key per /input. File ini berisi ' + lines.length + ' baris.' });
    if (lines.length !== opts.count) return followup(token, { content: '`count` = ' + opts.count + ' tetapi file berisi ' + lines.length + ' baris. Tidak ada yang dimasukkan.' });
    const bad = lines.findIndex((k) => /\s/.test(k) || k.length < 8 || k.length > 400);
    if (bad >= 0) return followup(token, { content: 'Baris ' + (bad + 1) + ' bukan key yang valid (tanpa spasi, 8 sampai 400 karakter). Tidak ada yang dimasukkan.' });

    const unique = Array.from(new Set(lines));
    const dupInFile = lines.length - unique.length;
    const r = await addStock({ productId: opts.produk, batch: opts['batch-name'], keys: unique });
    const filled = await fillShortOrders(opts.produk);
    const left = (await stockCounts())[opts.produk] || 0;
    const duplicates = r.duplicates + dupInFile;
    const prodTitle = PRODUCTS[opts.produk].title;

    const parts = [
      '**' + prodTitle + '** · batch `' + opts['batch-name'] + '`',
      'Masuk: **' + r.inserted + '**',
      'Duplikat dilewati: **' + duplicates + '**',
      'Sisa stok: **' + left + '**',
    ];
    if (filled) parts.push('Melengkapi order lunas yang kekurangan key: **' + filled + '** key');
    await followup(token, { content: parts.join('\n') });
    await notifyAdminStockInput({
      product: prodTitle,
      batch: opts['batch-name'],
      inserted: r.inserted,
      duplicates,
      remaining: left,
      filled,
      platform: 'Discord',
      adminLabel: `<@${uid}>`,
    });
    if (filled) await sendEmbed({ title: 'Order yang kekurangan key sudah dilengkapi', color: COLOR.ok, fields: [['Produk', prodTitle], ['Key terkirim', String(filled)]] });
  } catch (e) {
    console.error('discord /input error:', e && e.message);
    await followup(token, { content: 'Terjadi kesalahan saat memasukkan key. Cek log Worker.' });
  }
}

// Kirim file .txt sebagai pesan lanjutan setelah embed utama agar embed tampil lebih dulu.
async function followupPostFiles(token, files, { ephemeral = false } = {}) {
  const list = Array.isArray(files) ? files.filter(Boolean) : (files ? [files] : []);
  if (!list.length) return true;
  let allOk = true;
  for (let start = 0; start < list.length; start += 10) {
    const chunk = list.slice(start, start + 10);
    try {
      const form = new FormData();
      form.append('payload_json', JSON.stringify({
        attachments: chunk.map((f, idx) => ({ id: idx, filename: f.name })),
        allowed_mentions: { parse: [] },
        ...(ephemeral ? { flags: 64 } : {}),
      }));
      chunk.forEach((f, idx) => {
        form.append(`files[${idx}]`, new Blob([f.text], { type: 'text/plain' }), f.name);
      });
      const r = await fetch('https://discord.com/api/v10/webhooks/' + env.DISCORD_APP_ID + '/' + token, {
        method: 'POST', body: form, signal: AbortSignal.timeout(15000),
      });
      if (!r.ok) {
        console.error('discord followup post file HTTP', r.status);
        allOk = false;
      }
    } catch (e) {
      console.error('discord followup post file error:', e && e.message);
      allOk = false;
    }
  }
  return allOk;
}

const card = (title, desc, color, fields) => ({
  embeds: [makeEmbed({ title, description: desc + '\n\n' + supportLine(), color, fields })],
});

// ── /who, /help, /putusakses, /order, Ambil Keys langsung ─────────────────────

function buildHelpEmbed() {
  const botUser = telegramBotUsername(env);
  return makeEmbed({
    title: 'Panduan Perintah',
    color: COLOR.info,
    description: 'Daftar perintah yang tersedia untuk mengelola akun dan pesanan kamu.',
    fields: [
      { name: '/who', value: 'Cek `athhj ID (#XXXX)`, platform tertaut, dan waktu *Auth since*.', inline: false },
      { name: '/order', value: 'Lihat riwayat transaksi (**Berhasil**, **Pending**, **Gagal**) dan unduh file `.txt` keys langsung.', inline: false },
      { name: '/keys (Telegram · Opsional)', value: 'Jika menautkan Telegram, `/order` dan `/keys` di bot Telegram memakai verifikasi OTP 4 huruf ke DM Discord.', inline: false },
      { name: '/putusakses', value: 'Putuskan tautan sesi Discord & Telegram dari website athhj.my.id.', inline: false },
      { name: 'Admin Telegram', value: `[@${botUser}](<https://t.me/${botUser}>)`, inline: false },
    ],
  });
}

async function runWho(token, uid) {
  try {
    const acc = await getAccountByDiscord(uid);
    if (!acc || (!acc.discord_id && !acc.telegram_id)) {
      return followup(token, {
        embeds: [makeEmbed({ title: 'Akun Belum Terhubung', description: UNLINKED_MSG, color: COLOR.warn })],
      });
    }
    const hasDc = Boolean(acc.discord_id);
    const hasTg = Boolean(acc.telegram_id);
    const linkedVal = hasDc && hasTg
      ? 'Discord & Telegram'
      : hasTg ? 'Telegram *(Discord belum ditautkan)*' : 'Discord *(Telegram belum ditautkan — opsional)*';
    await followup(token, {
      embeds: [makeEmbed({
        title: `Identitas Akun · ${formatAthhjId(acc.athhj_id)}`,
        color: COLOR.ok,
        fields: [
          { name: 'athhj ID', value: `\`${formatAthhjId(acc.athhj_id)}\``, inline: true },
          { name: 'Linked', value: linkedVal, inline: true },
          { name: 'Auth since', value: wibShort(acc.auth_since || Date.now()), inline: true },
        ],
      })],
    });
  } catch (e) {
    console.error('discord /who error:', e && e.message);
    await followup(token, { embeds: [makeEmbed({ title: 'Terjadi Kesalahan', description: 'Gagal memeriksa status akun. Coba lagi sebentar.', color: COLOR.bad })] });
  }
}

async function runPutusAkses(token, uid, ctx) {
  try {
    const acc = await getAccountByDiscord(uid);
    if (!acc) {
      return followup(token, { embeds: [makeEmbed({ title: 'Akun Belum Terhubung', description: UNLINKED_MSG, color: COLOR.warn })] });
    }
    const res = await disconnectUserAccess({ account: acc, triggeredBy: 'Discord', env, ctx });
    await followup(token, {
      embeds: [makeEmbed({
        title: 'Security Alert — Akses Diputuskan',
        description: res.alertText,
        color: COLOR.warn,
      })],
    });
  } catch (e) {
    console.error('discord /putusakses error:', e && e.message);
    await followup(token, { embeds: [makeEmbed({ title: 'Terjadi Kesalahan', description: 'Gagal memutuskan akses. Coba lagi sebentar.', color: COLOR.bad })] });
  }
}

function buildDiscordOrderMessage(acc, orders, tab = 'paid') {
  const { berhasil, pending, gagal } = categorizeOrders(orders);
  const active = tab === 'pending' || tab === 'cancel' ? tab : 'paid';
  const meta = active === 'pending'
    ? { label: 'Pending', icon: '⏳', list: pending, color: COLOR.warn }
    : active === 'cancel'
      ? { label: 'Cancel', icon: '❌', list: gagal, color: COLOR.bad }
      : { label: 'Selesai', icon: '✅', list: berhasil, color: COLOR.ok };

  const lines = [`**${meta.icon} ${meta.label} (${meta.list.length})**`, ''];
  if (meta.list.length) {
    lines.push(...meta.list.slice(0, 10).map((o) => formatOrderCompact(o, { markdown: true })));
  } else {
    lines.push('Belum ada transaksi pada kategori ini.');
  }

  const components = [{
    type: 1,
    components: [
      { type: 2, style: active === 'paid' ? 3 : 2, label: `Selesai (${berhasil.length})`, custom_id: 'oh:paid' },
      { type: 2, style: active === 'pending' ? 1 : 2, label: `Pending (${pending.length})`, custom_id: 'oh:pending' },
      { type: 2, style: active === 'cancel' ? 4 : 2, label: `Cancel (${gagal.length})`, custom_id: 'oh:cancel' },
    ],
  }];

  if (active === 'paid') {
    const paidShown = berhasil.filter((o) => !o.deleted_at).slice(0, 5);
    if (paidShown.length) {
      components.push({
        type: 1,
        components: paidShown.map((o) => ({
          type: 2,
          style: 3,
          label: (`🔑 ${o.invoice_number}`).slice(0, 80),
          custom_id: `ak:${o.invoice_number}`,
        })),
      });
    }
  }

  return {
    embeds: [makeEmbed({
      title: `Riwayat Transaksi · ${formatAthhjId(acc.athhj_id)}`,
      description: lines.join('\n'),
      color: meta.color,
    })],
    components,
  };
}

async function runOrder(token, uid) {
  try {
    const acc = await getAccountByDiscord(uid);
    if (!acc) {
      return followup(token, { embeds: [makeEmbed({ title: 'Akun Belum Terhubung', description: UNLINKED_MSG, color: COLOR.warn })] });
    }
    const orders = await getOrdersByAthhjId(acc.athhj_id, acc.discord_id || uid, null, 30);
    if (!orders.length) {
      return followup(token, {
        embeds: [makeEmbed({
          title: `Riwayat Transaksi · ${formatAthhjId(acc.athhj_id)}`,
          description: 'Belum ada riwayat transaksi di akun ini.',
          color: COLOR.info,
        })],
      });
    }
    await followup(token, buildDiscordOrderMessage(acc, orders, 'paid'));
  } catch (e) {
    console.error('discord /order error:', e && e.message);
    await followup(token, { embeds: [makeEmbed({ title: 'Terjadi Kesalahan', description: 'Gagal memuat riwayat transaksi.', color: COLOR.bad })] });
  }
}

// Pengiriman file .txt keys secara privat ke DM user; jika akun dual-link (Discord + Telegram), tetap pakai Cross-App OTP 4 huruf.
async function runDeliverKeys(i, uid, invoice) {
  const token = i.token;
  const inGuild = Boolean(i.guild_id);
  try {
    const acc = await getAccountByDiscord(uid);
    if (!acc) {
      return followup(token, { embeds: [makeEmbed({ title: 'Akun Belum Terhubung', description: UNLINKED_MSG, color: COLOR.warn })] });
    }
    const inv = String(invoice || '').trim().toUpperCase();
    const order = await getOrderByInvoice(inv);
    if (!order || !(await isAccountOrderOwner(order, acc))) {
      return followup(token, card('Invoice Tidak Ditemukan', `Invoice \`${inv}\` tidak ditemukan pada athhj ID \`${formatAthhjId(acc.athhj_id)}\`.`, COLOR.bad));
    }
    if (order.status !== 'paid') {
      return followup(token, card('Belum Lunas', `Invoice \`${order.invoice_number}\` berstatus **${order.status}**. Keys hanya tersedia untuk pesanan lunas.`, COLOR.warn));
    }
    if (order.deleted_at) {
      return followup(token, card('Key Sudah Dihapus', `Keys untuk invoice \`${order.invoice_number}\` sudah dihapus dari server.`, COLOR.warn));
    }
    const keyEntries = await keysByProductForOrder(order.id);
    if (!keyEntries.length || keyEntries.length < order.qty) {
      return followup(token, card('Key Belum Lengkap', `Baru ${keyEntries.length} dari ${order.qty} key tersedia. Coba lagi sebentar.`, COLOR.warn));
    }

    if (isDualLinked(acc)) {
      const otpRes = await startCrossAppOtp({
        account: acc,
        invoice: order.invoice_number,
        channel: 'discord',
        targetId: uid,
        env,
      });
      if (!otpRes.ok) {
        return followup(token, card('Verifikasi OTP Gagal', otpRes.message, COLOR.warn));
      }
      const otpEmbed = makeEmbed({
        title: 'Verifikasi OTP Ambil Keys',
        description: `Kode OTP 4 huruf untuk invoice \`${otpRes.invoice}\` telah dikirim ke bot **Telegram** kamu.\n\nTekan tombol di bawah untuk memasukkan 4 huruf kode OTP (berlaku **3 menit**).`,
        color: COLOR.info,
      });
      const otpComponents = [{
        type: 1,
        components: [{
          type: 2,
          style: 1,
          label: '🔐 Masukkan Kode OTP (4 Huruf)',
          custom_id: `otp_open:${otpRes.challengeId}`,
        }],
      }];

      if (inGuild) {
        const dmPrompt = await sendDm(uid, { embed: otpEmbed, components: otpComponents });
        if (dmPrompt.ok) {
          return followup(token, card(
            'Lanjutkan di DM Discord',
            `🔒 Demi privasi, permintaan keys untuk \`${otpRes.invoice}\` dipindahkan ke **DM Discord** kamu.\n\nKode OTP 4 huruf sudah dikirim ke bot **Telegram**. Buka DM Discord kamu untuk memasukkan kode OTP.`,
            COLOR.info,
          ));
        }
        return followup(token, {
          embeds: [makeEmbed({
            title: 'Verifikasi OTP Ambil Keys (DM Tertutup)',
            description: `Kode OTP 4 huruf untuk \`${otpRes.invoice}\` sudah dikirim ke bot **Telegram**.\n\nDM Discord kamu tampak tertutup. Kamu tetap bisa klik tombol di bawah (hanya terlihat olehmu), atau aktifkan DM server agar keys terkirim ke DM.`,
            color: COLOR.info,
          })],
          components: otpComponents,
        });
      }

      return followup(token, { embeds: [otpEmbed], components: otpComponents });
    }

    const msg = buildInvoiceDm(order, keyEntries);
    if (inGuild) {
      const dm = await sendDm(uid, msg);
      if (dm.ok) {
        return followup(token, card('Terkirim ke DM', `🔒 Demi privasi, invoice \`${order.invoice_number}\` beserta ${msg.files.length > 1 ? msg.files.length + ' file' : 'file'} \`.txt\` keys telah dikirim ke **DM Discord** kamu.`, COLOR.ok));
      }
      return followup(token, card('DM Discord Tertutup', '🔒 Demi privasi, keys tidak dikirim ke channel publik. Aktifkan DM dari anggota server atau ketik `/order` langsung di DM bot.', COLOR.warn));
    }
    await followup(token, { content: msg.content, allowed_mentions: { parse: [] }, embeds: [makeEmbed({ ...msg.embed })] });
    await followupPostFiles(token, msg.files);
  } catch (e) {
    console.error('discord ak deliver error:', e && e.message);
    await followup(token, { embeds: [makeEmbed({ title: 'Terjadi Kesalahan', description: 'Gagal mengambil file keys. Coba lagi sebentar.', color: COLOR.bad })] });
  }
}

async function runVerifyDiscordOtp(i, uid, challengeId, rawCode, ctx) {
  const token = i.token;
  const inGuild = Boolean(i.guild_id);
  try {
    const res = await verifyCrossAppOtp({
      challengeId,
      channel: 'discord',
      targetId: uid,
      rawCode,
    });
    if (!res.ok) {
      return followup(token, card('Verifikasi OTP Gagal', res.message, COLOR.warn));
    }
    const msg = buildInvoiceDm(res.order, res.keyEntries || res.keys);
    const acc = await getAccountByDiscord(uid);
    if (acc && acc.telegram_id) {
      runBg(ctx, sendTelegramMessage(
        env,
        acc.telegram_id,
        `✅ Verifikasi OTP berhasil di Discord.\nKeys untuk invoice ${res.order.invoice_number} telah dikirim ke DM Discord kamu.`
      ));
    }
    if (inGuild) {
      const dm = await sendDm(uid, msg);
      if (dm.ok) {
        return followup(token, card('OTP Terverifikasi · Terkirim ke DM', `✅ Invoice \`${res.order.invoice_number}\` dan ${msg.files.length > 1 ? msg.files.length + ' file' : 'file'} \`.txt\` keys telah dikirim ke **DM Discord** kamu.`, COLOR.ok));
      }
      return followup(token, card('DM Discord Tertutup', 'OTP valid, namun bot gagal mengirim file keys karena DM Discord kamu tertutup. Aktifkan DM lalu ulangi dari DM bot.', COLOR.warn));
    }
    await followup(token, { content: msg.content, allowed_mentions: { parse: [] }, embeds: [makeEmbed({ ...msg.embed })] });
    await followupPostFiles(token, msg.files);
  } catch (e) {
    console.error('discord otp verify error:', e && e.message);
    await followup(token, { embeds: [makeEmbed({ title: 'Terjadi Kesalahan', description: 'Gagal memverifikasi kode OTP. Coba lagi sebentar.', color: COLOR.bad })] });
  }
}

async function runAdminOrderInspect(token, rawInvoice, { autoDownload = false } = {}) {
  try {
    const info = await inspectOrderForAdmin(rawInvoice);
    if (!info.ok) {
      await followup(token, { embeds: [makeEmbed({ title: 'Order Tidak Ditemukan', description: info.message, color: COLOR.bad })] });
      return;
    }
    const descParts = [];
    if (info.restrictions.length) {
      descParts.push(`⚠️ **Restricted:** ${info.restrictions.join(' · ')}`);
    } else {
      descParts.push('Order aktif tanpa restriksi khusus.');
    }
    if (info.counts.downloadable > 0) {
      descParts.push(`Tersedia **${info.counts.downloadable} key** dalam **${info.files.length} file** \`.txt\`.`);
    } else {
      descParts.push('Tidak ada key mentah tersisa di database untuk diunduh.');
    }

    const embed = makeEmbed({
      title: `Admin Order Lookup · ${info.order.invoice_number}`,
      description: descParts.join('\n'),
      color: info.effStatus === 'paid' ? COLOR.ok : COLOR.warn,
      fields: buildAdminOrderFields(info),
    });
    const components = info.counts.downloadable > 0
      ? [{
          type: 1,
          components: [{
            type: 2,
            style: 3,
            label: `📥 Download All Keys (${info.counts.downloadable} key)`.slice(0, 80),
            custom_id: `adk:${info.order.invoice_number}`,
          }],
        }]
      : [];

    await followup(token, { embeds: [embed], components });
    if (autoDownload && info.files.length > 0) {
      await followupPostFiles(token, info.files, { ephemeral: true });
    }
  } catch (e) {
    console.error('discord admin order inspect error:', e && e.message);
    await followup(token, { embeds: [makeEmbed({ title: 'Terjadi Kesalahan', description: 'Gagal memeriksa detail order.', color: COLOR.bad })] });
  }
}

async function runAdminDownloadKeys(token, rawInvoice) {
  try {
    const info = await inspectOrderForAdmin(rawInvoice);
    if (!info.ok) {
      await followup(token, { embeds: [makeEmbed({ title: 'Order Tidak Ditemukan', description: info.message, color: COLOR.bad })] });
      return;
    }
    if (!info.files.length) {
      const notes = ['Tidak ada key mentah tersisa di database untuk diunduh.'];
      if (info.counts.decryptErrors > 0) notes.push(`Catatan: ${info.counts.decryptErrors} key gagal didekripsi.`);
      if (info.hints.length) notes.push(`Jejak Hint: ${info.hints.slice(0, 15).join(', ')}`);
      await followup(token, {
        embeds: [makeEmbed({ title: `Keys Tidak Tersedia · ${info.order.invoice_number}`, description: notes.join('\n'), color: COLOR.warn })],
      });
      return;
    }
    await followup(token, {
      embeds: [makeEmbed({
        title: `All Keys · ${info.order.invoice_number}`,
        description: `Mengirim **${info.counts.downloadable} key** dalam **${info.files.length} file** \`.txt\` (hanya terlihat oleh Admin).`,
        color: COLOR.ok,
        fields: buildAdminOrderFields(info).slice(0, 4),
      })],
    });
    await followupPostFiles(token, info.files, { ephemeral: true });
  } catch (e) {
    console.error('discord admin download keys error:', e && e.message);
    await followup(token, { embeds: [makeEmbed({ title: 'Terjadi Kesalahan', description: 'Gagal mengunduh file keys.', color: COLOR.bad })] });
  }
}

async function runRevoke(token, uid, opts, ctx) {
  try {
    const cleanTarget = String(opts.target || '').trim();
    if (/^(?:SOTO[A-Z0-9-]{4,}|sk-st-[A-Za-z0-9]{10,})$/i.test(cleanTarget)) {
      const r = await stCall('/internal/admin', {
        action: 'revoke',
        role: 'owner',
        actor: 'dc:' + uid,
        target: cleanTarget,
      });
      await followup(token, {
        embeds: [makeEmbed({
          title: r.ok && r.data && r.data.ok ? 'Revoke ST Selesai' : 'Revoke ST Gagal',
          description: (r.data && (r.data.content || r.data.message)) || 'Gagal memanggil ST Gateway.',
          color: r.ok && r.data && r.data.ok ? COLOR.ok : COLOR.warn,
        })],
      });
      return;
    }

    let stKeysToRevoke = [];
    if (/^ATH-[A-Z0-9-]{4,64}$/i.test(cleanTarget)) {
      const ord = await getOrderByInvoice(cleanTarget.toUpperCase()).catch(() => null);
      if (ord && itemsOf(ord).some((i) => PRODUCTS[i.p]?.isStToken && !i.recharge)) {
        const entries = await keysByProductForOrder(ord.id).catch(() => []);
        stKeysToRevoke = entries
          .filter((e) => PRODUCTS[e.product_id]?.isStToken && /^sk-st-/i.test(e.key || ''))
          .map((e) => e.key);
      }
    }

    const res = await executeAdminRevoke({
      target: opts.target,
      replacementKey: opts.pengganti || null,
      platform: 'Discord',
      adminLabel: `<@${uid}>`,
      ctx,
    });
    let desc = res.message;
    if (stKeysToRevoke.length) {
      for (const sk of stKeysToRevoke) {
        const r = await stCall('/internal/admin', { action: 'revoke', role: 'owner', actor: 'dc:' + uid, target: sk });
        desc += `\n${r.ok ? '✅' : '⚠️'} ${sk.slice(0, 12)}...`;
      }
    }
    await followup(token, { embeds: [makeEmbed({ title: res.ok ? 'Revoke Selesai' : 'Revoke Gagal', description: desc, color: res.ok ? COLOR.ok : COLOR.warn })] });
  } catch (e) {
    console.error('discord /revoke error:', e && e.message);
    await followup(token, { content: 'Gagal menjalankan /revoke. Cek log Worker.' });
  }
}

async function runGenerate(token, uid, opts, i = null) {
  try {
    const tier = String(opts.paket || opts.tier || '10m').trim();
    const qty = Number(opts.jumlah ?? opts.qty ?? 1);
    const rpm = Number(opts.rpm ?? 20);
    if (!Number.isInteger(rpm) || rpm < 1 || rpm > 300) {
      await followup(token, {
        embeds: [makeEmbed({
          title: 'Generate Kupon Gagal',
          description: 'RPM harus bilangan bulat antara 1 sampai 300 (default 20).',
          color: COLOR.warn,
        })],
      });
      return;
    }
    const role = isDiscordOwner(i) ? 'owner' : 'admin';
    const r = await stCall('/internal/admin', {
      action: 'generate',
      role,
      actor: 'dc:' + uid,
      tier,
      qty,
      rpm,
    });
    if (!r.ok || !r.data || !r.data.ok) {
      await followup(token, {
        embeds: [makeEmbed({
          title: 'Generate Kupon Gagal',
          description: (r.data && r.data.message) || `Gagal memanggil ST Gateway (${r.reason || 'error'}).`,
          color: COLOR.warn,
        })],
      });
      return;
    }
    const d = r.data;
    const remM = d.admin_quota && Number.isFinite(d.admin_quota.remaining)
      ? `\nSisa kuota Admin: **${Math.floor(d.admin_quota.remaining / 1_000_000)}M** / 50M hari ini`
      : '';
    const summary = `Paket: **${d.label}** · **${d.rpm} RPM**\nBatch: \`${d.batch}\`\nRedeem sebelum: **${d.redeem_before_wib} WIB**${remM}`;
    if (d.codes.length <= 20) {
      await followup(token, {
        embeds: [makeEmbed({
          title: `🎟️ ${d.codes.length} Kupon ST Token Dibuat`,
          description: `${summary}\n\n\`\`\`\n${d.codes.join('\n')}\n\`\`\``,
          color: COLOR.ok,
        })],
      });
    } else {
      await followup(token, {
        embeds: [makeEmbed({
          title: `🎟️ ${d.codes.length} Kupon ST Token Dibuat`,
          description: `${summary}\nFile \`.txt\` dikirim di bawah ini.`,
          color: COLOR.ok,
        })],
      });
      const txt = d.codes.join('\n') + '\n';
      await followupPostFiles(token, [{ filename: `kupon-${d.batch}.txt`, name: `kupon-${d.batch}.txt`, text: txt, content: txt }], { ephemeral: true });
    }
  } catch (e) {
    console.error('discord /generate error:', e && e.message);
    await followup(token, { content: 'Gagal menjalankan /generate. Cek log Worker.' });
  }
}

async function runKupon(token, uid, sub, opts) {
  try {
    if (sub === 'lookup' && /^sk-st-[A-Za-z0-9]{20,}$/.test(String(opts.target || '').trim())) {
      const r = await stCall('/internal/status', { key: String(opts.target).trim(), ip: 'dc:' + uid });
      if (!r.ok || !r.data || !r.data.ok) {
        await followup(token, { embeds: [makeEmbed({ title: 'Key Tidak Ditemukan', description: (r.data && r.data.message) || 'Key tidak ditemukan.', color: COLOR.warn })] });
        return;
      }
      const d = r.data;
      await followup(token, {
        embeds: [makeEmbed({
          title: `🔑 Key ${d.hint} (${d.state})`,
          description: `Sisa token: **${d.tokens_remaining_text}** / ${d.tokens_total_text}\nTerpakai: ${d.tokens_used} (In: ${d.input_tokens}, Out: ${d.output_tokens}, Cached: ${d.cached_tokens})\nTotal requests: **${d.requests}** · **${d.rpm} RPM**`,
          color: d.state === 'active' ? COLOR.ok : COLOR.warn,
        })],
      });
      return;
    }

    const payload = {
      action: sub === 'stock' ? 'stok' : sub,
      role: 'owner',
      actor: 'dc:' + uid,
      ...(sub === 'lookup' ? { coupon: opts.target } : {}),
      ...(sub === 'list' ? { batch: opts.batch, status: opts.status, tier: opts.paket, kode: opts.target } : {}),
      ...(sub === 'revoke' ? { target: opts.target, batch: opts.batch } : {}),
      ...(sub === 'extend' ? { batch: opts.batch, days: opts.hari } : {}),
    };
    const r = await stCall('/internal/admin', payload);
    if (!r.ok || !r.data || !r.data.ok) {
      await followup(token, {
        embeds: [makeEmbed({
          title: `Kupon ${sub} Gagal`,
          description: (r.data && r.data.message) || `Gagal memanggil ST Gateway (${r.reason || 'error'}).`,
          color: COLOR.warn,
        })],
      });
      return;
    }
    const d = r.data;
    if (payload.action === 'stok') {
      const lines = (d.rows || []).map((row) => `• **${row.label}**: tersedia ${row.unused} | dipakai ${row.used} | exp ${row.expired} | dicabut ${row.revoked}`);
      await followup(token, {
        embeds: [makeEmbed({
          title: `📊 Stok ST Token (Key aktif: ${d.active_keys ?? 0})`,
          description: lines.length ? lines.join('\n') : 'Belum ada kupon.',
          color: COLOR.info,
        })],
      });
      return;
    }
    if (payload.action === 'lookup') {
      await followup(token, {
        embeds: [makeEmbed({
          title: `🎟️ Kupon ${d.code || d.hint} (${d.status})`,
          description: `Paket: **${d.label}** · ${d.rpm} RPM\nBatch: \`${d.batch}\`\nDibuat: ${d.created_wib} WIB\nBatas redeem: ${d.redeem_before_wib} WIB${d.key_hint ? `\nKey: \`${d.key_hint}\` (${d.key_state}, sisa ${d.key_remaining})` : ''}`,
          color: COLOR.info,
        })],
      });
      return;
    }
    if (payload.action === 'extend') {
      await followup(token, {
        embeds: [makeEmbed({
          title: 'Batch Kupon Diperpanjang',
          description: `**${d.updated}** kupon diperpanjang hingga **${d.until_wib} WIB**.`,
          color: COLOR.ok,
        })],
      });
      return;
    }
    await followup(token, {
      embeds: [makeEmbed({
        title: `ST Kupon · ${sub}`,
        description: d.content || d.message || 'Selesai.',
        color: COLOR.ok,
      })],
    });
    const fileText = d.file && (d.file.text || d.file.content);
    if (fileText) {
      await followupPostFiles(token, [{ filename: d.file.name || 'kupon.txt', name: d.file.name || 'kupon.txt', text: fileText, content: fileText }], { ephemeral: true });
    }
  } catch (e) {
    console.error('discord /kupon error:', e && e.message);
    await followup(token, { content: 'Gagal menjalankan /kupon. Cek log Worker.' });
  }
}

// ── /remove: daftar batch + tombol hapus (khusus admin) ────────────────────────
const prodTitle = (id) => (PRODUCTS[id] ? PRODUCTS[id].title : id);
const update = (data) => json({ type: 7, data });

async function batchView(note) {
  const rows = await listBatches(26);
  const more = rows.length > 25;
  const shown = rows.slice(0, 25);
  if (!shown.length) return { content: note || '', embeds: [{ title: 'Batch stok', description: 'Belum ada batch. Tambahkan lewat `/input`.', color: COLOR.info }], components: [] };
  const lines = shown.map((r, n) => (n + 1) + '. **' + r.batch + '** · ' + prodTitle(r.product_id) + '\n   tersedia **' + r.avail + '** · ditahan ' + r.reserved + ' · terjual ' + r.sold);
  const components = [];
  for (let k = 0; k < shown.length; k += 5) {
    components.push({
      type: 1,
      components: shown.slice(k, k + 5).map((r, j) => ({
        type: 2, style: 4, disabled: r.avail < 1,
        label: ('Hapus ' + (k + j + 1) + ' · ' + r.batch).slice(0, 80),
        custom_id: 'rm:' + r.product_id + ':' + r.batch,
      })),
    });
  }
  return {
    content: note || '',
    embeds: [{
      title: 'Batch stok',
      description: lines.join('\n').slice(0, 4000) + (more ? '\n\n_Menampilkan 25 batch terbaru._' : ''),
      footer: { text: 'Hapus hanya membuang key yang masih tersedia. Key yang sudah terjual atau sedang ditahan order tidak disentuh.' },
      color: COLOR.info,
    }],
    components,
  };
}

async function handleRemoveComponent(i, ctx) {
  const id = String((i.data && i.data.custom_id) || '');
  if (id === 'rx') return update(await batchView());
  const m = id.match(/^(rm|rc):([^:]+):([\s\S]+)$/);
  if (!m || !PRODUCT_IDS.includes(m[2])) return update({ content: 'Tombol tidak dikenal.', embeds: [], components: [] });
  const [, kind, produk, batch] = m;
  if (kind === 'rm') {
    const n = await countBatchAvailable(produk, batch);
    return update({
      content: 'Hapus **' + n + '** key yang masih tersedia dari batch **' + batch + '** (' + prodTitle(produk) + ')? Tindakan ini permanen. Key yang sudah terjual atau sedang ditahan tidak ikut terhapus.',
      embeds: [],
      components: [{ type: 1, components: [
        { type: 2, style: 4, label: 'Ya, hapus', custom_id: 'rc:' + produk + ':' + batch, disabled: n < 1 },
        { type: 2, style: 2, label: 'Batal', custom_id: 'rx' },
      ] }],
    });
  }
  const removed = await removeBatch(produk, batch);
  const adminId = String((i.member && i.member.user && i.member.user.id) || (i.user && i.user.id) || '');
  const log = sendEmbed({ title: 'Batch stok dihapus', color: COLOR.warn, fields: [['Batch', batch], ['Produk', prodTitle(produk)], ['Key dihapus', String(removed)], ['Oleh', '<@' + adminId + '>']] });
  if (ctx && ctx.waitUntil) ctx.waitUntil(log);
  return update(await batchView('Batch **' + batch + '** (' + prodTitle(produk) + '): **' + removed + '** key dihapus.'));
}

export async function discordInteraction(request, ctx) {
  if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
  const raw = await request.text();
  if (!(await verifyInteraction(request, raw))) return new Response('invalid request signature', { status: 401 });

  let i;
  try { i = JSON.parse(raw); } catch { return new Response('bad request', { status: 400 }); }
  if (i.type === 1) return json({ type: 1 }); // PING

  const uid = String((i.member && i.member.user && i.member.user.id) || (i.user && i.user.id) || '');
  const inGuild = Boolean(i.guild_id);

  // Modal Submit (type 5): verifikasi kode OTP 4 huruf lintas aplikasi
  if (i.type === 5) {
    const cid = String((i.data && i.data.custom_id) || '');
    if (cid.startsWith('otp_sub:')) {
      if (!uid) return replyEmbed(makeEmbed({ title: 'Akun Tidak Dikenali', description: 'Tidak dapat membaca ID Discord.', color: COLOR.bad }), true);
      const challengeId = cid.slice(8).trim();
      let rawCode = '';
      for (const row of (i.data && i.data.components) || []) {
        for (const comp of row.components || []) {
          if (comp.custom_id === 'otp_code') rawCode = String(comp.value || '');
        }
      }
      runBg(ctx, runVerifyDiscordOtp(i, uid, challengeId, rawCode, ctx));
      return deferReply(inGuild);
    }
    return reply('Form tidak dikenal.');
  }

  // Tombol (type 3): oh:<tab>, ak:<invoice>, otp_open:<challengeId> untuk user; rm:/rc:/rx untuk admin
  if (i.type === 3) {
    const cid = String((i.data && i.data.custom_id) || '');
    if (cid.startsWith('otp_open:')) {
      if (!uid) return reply('Tidak dapat membaca ID Discord.');
      const challengeId = cid.slice(9).trim();
      return json({
        type: 9,
        data: {
          custom_id: `otp_sub:${challengeId}`,
          title: 'Verifikasi OTP Ambil Keys',
          components: [{
            type: 1,
            components: [{
              type: 4,
              custom_id: 'otp_code',
              label: 'Kode OTP 4 Huruf (dari DM Telegram)',
              style: 1,
              min_length: 4,
              max_length: 4,
              placeholder: 'Contoh: KMPQ',
              required: true,
            }],
          }],
        },
      });
    }
    if (cid.startsWith('oh:')) {
      if (!uid) return update({ embeds: [makeEmbed({ title: 'Akun Tidak Dikenali', description: 'Tidak dapat membaca ID Discord.', color: COLOR.bad })], components: [] });
      const wait = limit('discord-order-tab', uid, 30);
      if (wait) return reply('Terlalu banyak klik. Coba lagi sebentar.');
      const acc = await getAccountByDiscord(uid);
      if (!acc) return update({ embeds: [makeEmbed({ title: 'Akun Belum Terhubung', description: UNLINKED_MSG, color: COLOR.warn })], components: [] });
      const orders = await getOrdersByAthhjId(acc.athhj_id, acc.discord_id || uid, null, 30);
      return update(buildDiscordOrderMessage(acc, orders, cid.slice(3)));
    }
    if (cid.startsWith('ak:')) {
      if (!uid) return replyEmbed(makeEmbed({ title: 'Akun Tidak Dikenali', description: 'Tidak dapat membaca ID Discord.', color: COLOR.bad }), inGuild);
      const wait = limit('discord-keys', uid, 10);
      if (wait) return replyEmbed(makeEmbed({ title: 'Terlalu Banyak Permintaan', description: 'Coba lagi sebentar.', color: COLOR.warn }), inGuild);
      runBg(ctx, runDeliverKeys(i, uid, cid.slice(3)));
      return deferReply(inGuild);
    }
    if (!isDiscordAdmin(i)) return reply('Kamu tidak punya izin memakai tombol ini.');
    if (cid.startsWith('adk:')) {
      runBg(ctx, runAdminDownloadKeys(i.token, cid.slice(4)));
      return deferReply(true);
    }
    try { return await handleRemoveComponent(i, ctx); }
    catch (e) { console.error('discord component error:', e && e.message); return reply('Terjadi kesalahan. Cek log Worker.'); }
  }

  if (i.type !== 2 || !i.data) return reply('Perintah tidak dikenal.');
  const cmd = i.data.name;

  if (cmd === 'help') {
    return replyEmbed(buildHelpEmbed(), false);
  }

  if (cmd === 'who') {
    if (!uid) return replyEmbed(makeEmbed({ title: 'Akun Tidak Dikenali', description: 'Tidak dapat membaca ID Discord.', color: COLOR.bad }), false);
    runBg(ctx, runWho(i.token, uid));
    return deferReply(false);
  }

  if (cmd === 'putusakses') {
    if (!uid) return replyEmbed(makeEmbed({ title: 'Akun Tidak Dikenali', description: 'Tidak dapat membaca ID Discord.', color: COLOR.bad }), false);
    runBg(ctx, runPutusAkses(i.token, uid, ctx));
    return deferReply(false);
  }

  if (cmd === 'order') {
    const invOpt = (i.data.options || []).find((o) => o.name === 'invoice')?.value;
    if (invOpt) {
      if (!isDiscordAdmin(i)) return reply('Kamu tidak punya izin melihat order orang lain.');
      runBg(ctx, runAdminOrderInspect(i.token, invOpt, { autoDownload: false }));
      return deferReply(true);
    }
    if (!uid) return replyEmbed(makeEmbed({ title: 'Akun Tidak Dikenali', description: 'Tidak dapat membaca ID Discord.', color: COLOR.bad }), inGuild);
    const wait = limit('discord-order', uid, 10);
    if (wait) return replyEmbed(makeEmbed({ title: 'Terlalu Banyak Permintaan', description: 'Coba lagi sebentar.', color: COLOR.warn }), inGuild);
    runBg(ctx, runOrder(i.token, uid));
    return deferReply(inGuild);
  }

  if (cmd === 'keys') {
    const invOpt = (i.data.options || []).find((o) => o.name === 'invoice')?.value;
    if (invOpt && isDiscordAdmin(i)) {
      runBg(ctx, runAdminOrderInspect(i.token, invOpt, { autoDownload: true }));
      return deferReply(true);
    }
    return replyEmbed(makeEmbed({
      title: 'Ambil Keys di Discord',
      description: 'Untuk menjaga privasi, ketik `/order` lalu tekan tombol **Ambil Keys** agar bot memproses permintaan lewat **DM Discord** kamu (tetap memakai OTP 4 huruf lintas aplikasi bila Telegram tertaut).\n\nPerintah `/keys` langsung juga tersedia di bot Telegram.',
      color: COLOR.info,
    }), inGuild);
  }

  // Perintah khusus Admin (/cekorder, /input, /remove, /revoke)
  if (!isDiscordAdmin(i)) return reply('Kamu tidak punya izin memakai perintah ini.');

  if (cmd === 'cekorder') {
    const opts = {};
    for (const o of i.data.options || []) opts[o.name] = o.value;
    if (!opts.invoice) return reply('Masukkan nomor invoice / Order ID yang ingin dicek.');
    runBg(ctx, runAdminOrderInspect(i.token, opts.invoice, { autoDownload: Boolean(opts.download) }));
    return deferReply(true);
  }

  if (cmd === 'remove') {
    try { return json({ type: 4, data: Object.assign(await batchView(), { flags: 64 }) }); }
    catch (e) { console.error('discord /remove error:', e && e.message); return reply('Terjadi kesalahan. Cek log Worker.'); }
  }

  if (cmd === 'revoke') {
    const opts = {};
    for (const o of i.data.options || []) opts[o.name] = o.value;
    if (!opts.target) return reply('Masukkan nomor invoice atau key yang ingin dicabut.');
    runBg(ctx, runRevoke(i.token, uid, opts, ctx));
    return deferReply(true);
  }

  if (cmd === 'input') {
    const opts = {};
    for (const o of i.data.options || []) opts[o.name] = o.value;
    const att = i.data.resolved && i.data.resolved.attachments && i.data.resolved.attachments[opts.key];
    if (!att || !att.url) return reply('Lampirkan file .txt berisi key.');
    if (!/\.txt$/i.test(att.filename || '') && !/^text\//i.test(att.content_type || '')) return reply('Lampiran harus berupa file .txt.');
    if (att.size && att.size > MAX_BYTES) return reply('File terlalu besar.');
    if (!MT_PRODUCT_IDS.includes(opts.produk)) return reply('Produk tidak dikenal atau bukan stok manual.');
    if (!Number.isInteger(opts.count) || opts.count < 1) return reply('`count` harus angka bulat positif.');
    if (typeof opts['batch-name'] !== 'string' || !opts['batch-name'].trim()) return reply('`batch-name` wajib diisi.');
    opts['batch-name'] = opts['batch-name'].trim().slice(0, 60);

    runBg(ctx, runInput(i, opts, att, uid));
    return deferReply(true);
  }

  if (cmd === 'generate') {
    const opts = {};
    for (const o of i.data.options || []) opts[o.name] = o.value;
    runBg(ctx, runGenerate(i.token, uid, opts, i));
    return deferReply(true);
  }

  if (cmd === 'kupon') {
    const first = (i.data.options || [])[0];
    if (!first || first.type !== 1) return reply('Subcommand `/kupon` tidak valid.');
    const opts = {};
    for (const o of first.options || []) opts[o.name] = o.value;
    runBg(ctx, runKupon(i.token, uid, first.name, opts));
    return deferReply(true);
  }

  return reply('Perintah tidak dikenal.');
}
