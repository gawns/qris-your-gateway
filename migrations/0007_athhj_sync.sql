-- Fase 2 - Fase 4: Sinkronisasi athhj ID (#XXXX), Telegram linking, Cross-App OTP 4 huruf, dan revoke key.
-- Jalankan sekali setelah 0005:
--   npx wrangler d1 execute convert-key-db --remote --file=migrations/0007_athhj_sync.sql
-- (ALTER TABLE ... ADD COLUMN tidak bisa diulang: kalau muncul "duplicate column name", berarti sudah pernah dijalankan.)

CREATE TABLE IF NOT EXISTS athhj_accounts (
  athhj_id          TEXT PRIMARY KEY,
  discord_id        TEXT UNIQUE,
  discord_name      TEXT,
  telegram_id       TEXT UNIQUE,
  telegram_username TEXT,
  telegram_name     TEXT,
  auth_since        INTEGER NOT NULL,
  unlinked_at       INTEGER,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS telegram_link_tokens (
  token      TEXT PRIMARY KEY,
  buyer_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tg_link_exp ON telegram_link_tokens(expires_at);

CREATE TABLE IF NOT EXISTS otp_challenges (
  id         TEXT PRIMARY KEY,
  athhj_id   TEXT NOT NULL,
  invoice    TEXT NOT NULL,
  code_hash  TEXT NOT NULL,
  channel    TEXT NOT NULL, -- 'discord' | 'telegram'
  target_id  TEXT NOT NULL, -- discord_id or telegram_id where OTP will be entered
  attempts   INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_otp_lookup ON otp_challenges(channel, target_id, used_at, expires_at);
CREATE INDEX IF NOT EXISTS idx_otp_exp    ON otp_challenges(expires_at);

ALTER TABLE buyers ADD COLUMN athhj_id TEXT;
ALTER TABLE buyers ADD COLUMN telegram_id TEXT;
ALTER TABLE buyers ADD COLUMN telegram_username TEXT;
ALTER TABLE buyers ADD COLUMN telegram_name TEXT;
ALTER TABLE buyers ADD COLUMN telegram_linked_at INTEGER;

ALTER TABLE orders ADD COLUMN athhj_id TEXT;
CREATE INDEX IF NOT EXISTS idx_orders_athhj ON orders(athhj_id, created_at);
