-- Integrasi MasTumbas Seller API v1 (Jalur 1):
--   1. mt_sales: riwayat transaksi penuh dari MasTumbas (initial backfill + webhook order.paid + incremental cron)
--   2. mt_product_cache: mapping produk/varian & cache stok live MasTumbas + cutoff vault
--   3. mt_webhook_deliveries: idempotensi webhook X-MasTumbas-Delivery
--   4. stock: dukungan salinan terenkripsi stok MasTumbas (status = 'mt_vault', source = 'mastumbas', suffix4, mt_label, mt_stock_id)
--   5. orders: soft-reserve kuota MasTumbas selama status pending (mt_reserved_items)
--
-- Jalankan sekali:
--   npx wrangler d1 execute convert-key-db --remote --file=migrations/0011_mastumbas_sync.sql

CREATE TABLE IF NOT EXISTS mt_sales (
  item_id       TEXT PRIMARY KEY,
  order_no      TEXT NOT NULL,
  product_id    TEXT,
  mt_product_id TEXT,
  product_name  TEXT,
  variant_name  TEXT,
  buyer_name    TEXT,
  quantity      INTEGER NOT NULL DEFAULT 1,
  unit_price    INTEGER NOT NULL DEFAULT 0,
  gross         INTEGER NOT NULL DEFAULT 0,
  net           INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'completed',
  complaint     INTEGER NOT NULL DEFAULT 0,
  paid_at       INTEGER NOT NULL,
  synced_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mt_sales_paid  ON mt_sales(paid_at DESC);
CREATE INDEX IF NOT EXISTS idx_mt_sales_order ON mt_sales(order_no);

CREATE TABLE IF NOT EXISTS mt_product_cache (
  product_id      TEXT PRIMARY KEY,
  mt_product_id   TEXT NOT NULL,
  mt_variant_id   TEXT,
  mt_variant_name TEXT,
  mt_slug         TEXT NOT NULL,
  available_qty   INTEGER NOT NULL DEFAULT 0,
  reserved_qty    INTEGER NOT NULL DEFAULT 0,
  delivered_qty   INTEGER NOT NULL DEFAULT 0,
  vault_cutoff_at INTEGER,
  updated_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS mt_webhook_deliveries (
  delivery_id TEXT PRIMARY KEY,
  event       TEXT NOT NULL,
  livemode    INTEGER NOT NULL DEFAULT 1,
  received_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mt_wh_received ON mt_webhook_deliveries(received_at);

ALTER TABLE stock ADD COLUMN source TEXT NOT NULL DEFAULT 'web';
ALTER TABLE stock ADD COLUMN suffix4 TEXT;
ALTER TABLE stock ADD COLUMN mt_label TEXT;
ALTER TABLE stock ADD COLUMN mt_stock_id TEXT;
CREATE INDEX IF NOT EXISTS idx_stock_mt_match ON stock(product_id, status, suffix4);
CREATE INDEX IF NOT EXISTS idx_stock_mt_label ON stock(product_id, status, mt_label, suffix4);

ALTER TABLE orders ADD COLUMN mt_reserved_items TEXT;
