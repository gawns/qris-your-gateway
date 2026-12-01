// Pesan invoice + file key untuk DM Discord: dipakai pengiriman otomatis (checkout.js) dan perintah /keys (discord-bot.js).
import { PRODUCTS, rupiah, SUPPORT_TG } from './shop-config.js';
import { itemsOf } from './checkout-db.js';
import { COLOR, wib } from './discord.js';

// Tautan bertopeng Discord: tampil "@gawns", mengarah ke t.me/gawns.
export const supportLine = () => 'Pesanan tak sesuai? Chat admin [@' + SUPPORT_TG + '](https://t.me/' + SUPPORT_TG + ')';

// Susun daftar file .txt terpisah per produk agar key antar produk (mis. Claude & GPT) tidak tercampur.
// Menerima array string (fallback 1 produk / legacy) atau array objek { product_id, key }.
export function buildKeyFiles(order, keysOrEntries) {
  const list = Array.isArray(keysOrEntries) ? keysOrEntries : [];
  if (!list.length) return [];

  const inv = order.invoice_number;
  const grouped = new Map();
  const orderItems = itemsOf(order);
  const singleProductId = orderItems.length === 1 ? orderItems[0].p : (order.product_id || '');

  for (const item of list) {
    const isObj = item && typeof item === 'object' && 'key' in item;
    const pid = isObj ? (item.product_id || singleProductId) : singleProductId;
    const key = isObj ? item.key : item;
    if (!key) continue;
    if (!grouped.has(pid)) grouped.set(pid, []);
    grouped.get(pid).push(key);
  }

  const files = [];
  for (const [pid, keys] of grouped.entries()) {
    const meta = PRODUCTS[pid];
    const prefix = (meta && meta.filePrefix) || (pid ? String(pid).replace(/[^a-z0-9._-]+/gi, '-') : 'key');
    const title = (meta && meta.title) || pid || 'API Key';
    const name = `${prefix}-${inv}.txt`;
    const content = keys.join('\n') + '\n';
    files.push({
      product_id: pid,
      title,
      count: keys.length,
      name,
      filename: name,
      text: content,
      content,
      keys,
      caption: `Invoice ${inv} · ${title} (${keys.length} key)`,
    });
  }
  return files;
}

export function buildInvoiceDm(o, keysOrEntries, note) {
  const isi = itemsOf(o).map((it) => `${it.qty}${it.recharge ? 'x recharge' : ' key'} · ${PRODUCTS[it.p] ? PRODUCTS[it.p].title : it.p}`).join('\n');
  const paidTotal = o.pay_amount || o.amount;
  const files = buildKeyFiles(o, keysOrEntries);
  const totalCount = files.reduce((s, f) => s + f.count, 0) || o.qty;
  const fileInfo = files.length > 1
    ? `${totalCount} key dipisah ke ${files.length} file .txt berdasarkan produk di bawah pesan ini`
    : `${totalCount} key ada di file di bawah pesan ini (satu key per baris)`;
  return {
    content: '**router.thhj** · invoice `' + o.invoice_number + '`',
    embed: {
      title: 'Pembelian lunas',
      description: 'Terima kasih! ' + fileInfo + '. Simpan di tempat aman.' + (note ? ' ' + note : '') + '\n\n' + supportLine(),
      color: COLOR.ok,
      fields: [
        { name: 'Isi pembelian', value: isi.slice(0, 1000) },
        { name: 'Tanggal beli', value: wib(o.created_at), inline: true },
        { name: 'Tanggal bayar', value: wib(o.paid_at || Date.now()), inline: true },
        { name: 'Total', value: rupiah(paidTotal), inline: true },
        { name: 'Invoice', value: o.invoice_number },
      ],
      footer: { text: 'Butuh file ini lagi? Ketik /keys di bot ini dan isi nomor invoice.' },
    },
    file: files[0] || null,
    files,
  };
}
