-- Bulk convert job tables (§8 revised: pacing 30 keys/min via Durable Object)

CREATE TABLE IF NOT EXISTS bulk_jobs (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'running', -- running | done
  total         INTEGER NOT NULL,
  done          INTEGER NOT NULL DEFAULT 0,
  ok            INTEGER NOT NULL DEFAULT 0,
  invalid       INTEGER NOT NULL DEFAULT 0,
  duplicate     INTEGER NOT NULL DEFAULT 0,
  error         INTEGER NOT NULL DEFAULT 0,
  next_batch_at INTEGER,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bulk_job_keys (
  id            TEXT PRIMARY KEY,
  job_id        TEXT NOT NULL,
  raw_key_enc   TEXT NOT NULL,   -- AES-GCM encrypted upstream key (temp, same secret as upstream_keys)
  declared_usd  REAL NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending', -- pending | ok | invalid | duplicate | error
  created_at    INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bulk_jobs_user   ON bulk_jobs(user_id, status);
CREATE INDEX IF NOT EXISTS idx_bulk_job_keys_job ON bulk_job_keys(job_id, status);
