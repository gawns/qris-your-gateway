-- Histori token per menit untuk kartu API Key Gratis (gsoto).
-- Menyimpan snapshot total agregat, bukan API key atau isi request.
-- Dipakai oleh scheduled Worker setiap menit; data lebih tua dari 60 menit dihapus.
CREATE TABLE IF NOT EXISTS free_usage_minute_snapshots (
  minute_ts      INTEGER PRIMARY KEY NOT NULL, -- epoch milliseconds, dibulatkan ke menit
  total_tokens   INTEGER NOT NULL,
  total_requests INTEGER NOT NULL,
  captured_at    INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_free_usage_minute_ts
  ON free_usage_minute_snapshots(minute_ts);
