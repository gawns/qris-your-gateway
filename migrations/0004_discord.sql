-- Authorize Discord + pengiriman key lewat DM bot untuk order besar (lebih dari 50 key).
-- Jalankan sekali setelah 0003:
--   npx wrangler d1 execute convert-key-db --remote --file=migrations/0004_discord.sql
-- (ALTER TABLE ... ADD COLUMN tidak bisa diulang: kalau muncul "duplicate column name", berarti sudah pernah dijalankan.)

-- Identitas pembeli = cookie rt_buyer (acak 128-bit, hanya hash-nya disimpan). Authorize Discord menempelkan akun Discord ke identitas ini,
-- jadi pembelian berikutnya di browser yang sama tidak perlu authorize lagi.
CREATE TABLE IF NOT EXISTS buyers (
  id_hash      TEXT PRIMARY KEY,
  discord_id   TEXT,
  discord_name TEXT,
  linked_at    INTEGER,
  dm_ok_at     INTEGER,                        -- kapan DM tes terakhir berhasil; order > 50 key butuh ini
  created_at   INTEGER NOT NULL
);

ALTER TABLE orders ADD COLUMN buyer_hash       TEXT;
ALTER TABLE orders ADD COLUMN discord_id       TEXT;    -- tujuan DM (disalin dari pembeli saat order dibuat); NULL = tidak lewat Discord
ALTER TABLE orders ADD COLUMN discord_sent_at  INTEGER;
ALTER TABLE orders ADD COLUMN discord_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN discord_next_at  INTEGER; -- jangan dicoba lagi sebelum waktu ini (jeda antar percobaan / lease)

CREATE INDEX IF NOT EXISTS idx_orders_discord ON orders(discord_sent_at, status) WHERE discord_id IS NOT NULL;
