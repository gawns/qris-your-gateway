-- Self-hosted QRIS (GoPay Merchant default): kolom order tambahan, log notifikasi, dan heartbeat listener.
-- Jalankan pada database CONVERT_DB:
--   npx wrangler d1 execute convert-key-db --remote --file=migrations/0008_self_qris.sql

ALTER TABLE orders ADD COLUMN unique_code INTEGER;
ALTER TABLE orders ADD COLUMN pay_amount INTEGER;
ALTER TABLE orders ADD COLUMN qris_payload TEXT;
ALTER TABLE orders ADD COLUMN payment_method TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_pending_pay_amount
  ON orders(pay_amount)
  WHERE status = 'pending' AND pay_amount IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_orders_pay_match
  ON orders(status, pay_amount, expires_at);

CREATE TABLE IF NOT EXISTS payment_notifications (
  id               TEXT PRIMARY KEY,
  notif_hash       TEXT NOT NULL UNIQUE,
  device_id        TEXT NOT NULL,
  source           TEXT NOT NULL,
  package_name     TEXT NOT NULL,
  title            TEXT,
  body             TEXT,
  parsed_amount    INTEGER,
  matched_order_id TEXT,
  status           TEXT NOT NULL, -- matched | unmatched | duplicate | ignored
  received_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pay_notif_received
  ON payment_notifications(received_at);

CREATE TABLE IF NOT EXISTS gateway_heartbeat (
  device_id    TEXT PRIMARY KEY,
  source       TEXT NOT NULL,
  last_seen_at INTEGER NOT NULL,
  battery_pct  INTEGER,
  app_version  TEXT,
  alerted_at   INTEGER
);
