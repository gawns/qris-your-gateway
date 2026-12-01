-- Convert Key system schema
-- Run: wrangler d1 execute athhj-convert --file=migrations/0001_convert_key.sql

CREATE TABLE IF NOT EXISTS users (
  id         TEXT PRIMARY KEY,
  email      TEXT UNIQUE NOT NULL,
  pass_hash  TEXT NOT NULL,
  pass_salt  TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS upstream_keys (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL,
  provider     TEXT NOT NULL,
  key_enc      TEXT NOT NULL,
  fingerprint  TEXT UNIQUE NOT NULL,
  declared_usd REAL NOT NULL,
  spent_usd    REAL NOT NULL DEFAULT 0,
  status       TEXT NOT NULL DEFAULT 'active',
  created_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS convert_keys (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL,
  key_hash         TEXT UNIQUE NOT NULL,
  provider         TEXT NOT NULL,
  balance_usd      REAL NOT NULL,
  total_usd        REAL NOT NULL,
  status           TEXT NOT NULL DEFAULT 'active',
  blacklisted_until INTEGER,
  blacklist_reason  TEXT,
  blacklisted_at    INTEGER,
  created_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS convert_key_sources (
  convert_key_id  TEXT NOT NULL,
  upstream_key_id TEXT NOT NULL,
  PRIMARY KEY (convert_key_id, upstream_key_id)
);

CREATE TABLE IF NOT EXISTS notifications (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL,
  convert_key_id TEXT,
  type           TEXT NOT NULL,
  reason         TEXT,
  message        TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  read_at        INTEGER
);

CREATE INDEX IF NOT EXISTS idx_sessions_exp    ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_upstream_user   ON upstream_keys(user_id);
CREATE INDEX IF NOT EXISTS idx_convert_user    ON convert_keys(user_id);
CREATE INDEX IF NOT EXISTS idx_convert_flush   ON convert_keys(status, blacklist_reason, blacklisted_at);
CREATE INDEX IF NOT EXISTS idx_notif_user      ON notifications(user_id, read_at);
