-- Optimasi D1 rows read (mengatasi full-scan pada tabel stock & orders):
--   1. Partial index `idx_stock_available` agar stockCounts() hanya membaca stok web (`available`),
--      tidak pernah menyentuh puluhan ribu baris `mt_vault` / `sold` / `purged`.
--   2. Partial index `idx_stock_reserved` agar releaseExpired() hanya menyentuh stok `reserved`.
--   3. Partial index `idx_orders_paid_recent` agar /api/shop/recent langsung mengambil 7 order lunas
--      terbaru tanpa memindai seluruh riwayat order dan tanpa temp B-tree sort.
--   4. Kolom `usable_vault_qty` di `mt_product_cache` (6 baris) agar /api/products & /api/shop/quote
--      tidak perlu lagi menjalankan full-scan GROUP BY + UNION ALL ke tabel `stock`.
--
-- Jalankan sekali setelah kuota D1 tersedia:
--   npx wrangler d1 execute convert-key-db --remote --file=migrations/0012_optimize_d1_reads.sql

CREATE INDEX IF NOT EXISTS idx_stock_available
  ON stock(product_id)
  WHERE status = 'available';

CREATE INDEX IF NOT EXISTS idx_stock_reserved
  ON stock(order_id)
  WHERE status = 'reserved';

CREATE INDEX IF NOT EXISTS idx_orders_paid_recent
  ON orders(status, paid_at DESC, created_at DESC)
  WHERE status = 'paid';

CREATE INDEX IF NOT EXISTS idx_convert_sources_upstream
  ON convert_key_sources(upstream_key_id);

-- Tabel counter 6 baris untuk stok web `available` (diperbarui otomatis via trigger SQLite).
-- Membuat stockCounts() selalu membaca 6 baris saja (O(1)), bukan ribuan baris `available` di tabel `stock`.
CREATE TABLE IF NOT EXISTS stock_counts (
  product_id TEXT PRIMARY KEY,
  avail_qty  INTEGER NOT NULL DEFAULT 0
);

INSERT OR IGNORE INTO stock_counts (product_id, avail_qty)
VALUES
  ('chatgpt', 0),
  ('chatgpt-01', 0),
  ('anthropic', 0),
  ('anthropic-01', 0),
  ('anthropic-100', 0),
  ('chatgpt-200', 0);

UPDATE stock_counts
SET avail_qty = (
  SELECT COUNT(*) FROM stock WHERE stock.product_id = stock_counts.product_id AND stock.status = 'available'
);

CREATE TRIGGER IF NOT EXISTS trg_stock_avail_ins
AFTER INSERT ON stock
WHEN NEW.status = 'available'
BEGIN
  INSERT INTO stock_counts (product_id, avail_qty) VALUES (NEW.product_id, 1)
  ON CONFLICT(product_id) DO UPDATE SET avail_qty = avail_qty + 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_stock_avail_to_other
AFTER UPDATE OF status ON stock
WHEN OLD.status = 'available' AND NEW.status != 'available'
BEGIN
  UPDATE stock_counts SET avail_qty = MAX(0, avail_qty - 1) WHERE product_id = OLD.product_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_stock_other_to_avail
AFTER UPDATE OF status ON stock
WHEN OLD.status != 'available' AND NEW.status = 'available'
BEGIN
  INSERT INTO stock_counts (product_id, avail_qty) VALUES (NEW.product_id, 1)
  ON CONFLICT(product_id) DO UPDATE SET avail_qty = avail_qty + 1;
END;

CREATE TRIGGER IF NOT EXISTS trg_stock_avail_del
AFTER DELETE ON stock
WHEN OLD.status = 'available'
BEGIN
  UPDATE stock_counts SET avail_qty = MAX(0, avail_qty - 1) WHERE product_id = OLD.product_id;
END;

ALTER TABLE mt_product_cache ADD COLUMN usable_vault_qty INTEGER;

-- Inisialisasi satu kali `usable_vault_qty` dari data `mt_vault` yang sudah ada.
UPDATE mt_product_cache
SET usable_vault_qty = COALESCE((
  SELECT COUNT(*)
  FROM (
    SELECT mt_label, suffix4
    FROM stock
    WHERE product_id = mt_product_cache.product_id
      AND status = 'mt_vault'
      AND mt_label IS NOT NULL
      AND suffix4 IS NOT NULL
    GROUP BY mt_label, suffix4
    HAVING COUNT(*) = 1
    UNION ALL
    SELECT NULL AS mt_label, suffix4
    FROM stock
    WHERE product_id = mt_product_cache.product_id
      AND status = 'mt_vault'
      AND mt_label IS NULL
      AND suffix4 IS NOT NULL
    GROUP BY suffix4
    HAVING COUNT(*) = 1
  )
), 0);
