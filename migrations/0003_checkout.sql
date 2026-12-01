-- Checkout DOKU: order, stok key, cache harga MasTumbas.
-- Jalankan sekali pada database yang sama dengan CONVERT_DB:
--   npx wrangler d1 execute convert-key-db --remote --file=migrations/0003_checkout.sql

CREATE TABLE IF NOT EXISTS orders (
  id             TEXT PRIMARY KEY,
  product_id     TEXT NOT NULL,
  qty            INTEGER NOT NULL,
  unit_price     INTEGER NOT NULL,            -- harga satuan situs (setelah -5%) yang dikunci saat klik Bayar
  mt_price       INTEGER NOT NULL,            -- harga MasTumbas saat itu (untuk catatan)
  amount         INTEGER NOT NULL,            -- unit_price * qty, ini yang dicocokkan dengan notifikasi DOKU
  invoice_number TEXT NOT NULL UNIQUE,
  status         TEXT NOT NULL DEFAULT 'pending', -- pending | verifying | paid | expired | cancelled | failed
  token_hash     TEXT NOT NULL UNIQUE,        -- sha256 dari token 128-bit yang disimpan di browser pembeli
  ip_hash        TEXT,
  payment_url    TEXT,
  doku_token_id  TEXT,
  delivered      INTEGER NOT NULL DEFAULT 0,  -- jumlah key yang sudah terkirim (bisa < qty kalau stok kosong saat bayar)
  created_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL,
  paid_at        INTEGER,
  copied_at      INTEGER,
  deleted_at     INTEGER,
  keys_note      TEXT                         -- jejak tersamarkan (awal...akhir) setelah key dihapus
);
CREATE INDEX IF NOT EXISTS idx_orders_status_exp ON orders(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_orders_ip         ON orders(ip_hash, status);

CREATE TABLE IF NOT EXISTS stock (
  id          TEXT PRIMARY KEY,
  product_id  TEXT NOT NULL,
  key_enc     TEXT NOT NULL,                  -- AES-GCM; dikosongkan saat "Hapus semua"
  key_hash    TEXT NOT NULL UNIQUE,           -- supaya key yang sama tidak masuk dua kali (dipertahankan setelah purge)
  hint        TEXT NOT NULL,
  batch       TEXT,
  status      TEXT NOT NULL DEFAULT 'available', -- available | reserved | sold | purged
  order_id    TEXT,
  created_at  INTEGER NOT NULL,
  sold_at     INTEGER
);
CREATE INDEX IF NOT EXISTS idx_stock_pick  ON stock(product_id, status);
CREATE INDEX IF NOT EXISTS idx_stock_order ON stock(order_id);

CREATE TABLE IF NOT EXISTS price_cache (
  product_id    TEXT PRIMARY KEY,
  price         INTEGER NOT NULL,             -- harga MasTumbas yang diterima
  price_at      INTEGER NOT NULL,             -- kapan harga ini terakhir dikonfirmasi
  checked_at    INTEGER NOT NULL,             -- kapan terakhir mencoba mengambil (TTL 1 jam)
  pending_price INTEGER                       -- harga yang loncat tidak wajar, menunggu konfirmasi pengambilan berikutnya
);
