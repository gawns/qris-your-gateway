-- Multi-key slot (maksimal 2 API key permanen per akun auth) dengan nama/label custom.
CREATE TABLE IF NOT EXISTS account_st_key_slots (
  athhj_id    TEXT NOT NULL,
  slot        INTEGER NOT NULL CHECK (slot IN (1, 2)),
  label       TEXT NOT NULL DEFAULT 'Key Utama',
  st_key_enc  TEXT NOT NULL,
  st_key_hint TEXT NOT NULL,
  is_active   INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (athhj_id, slot)
);

CREATE INDEX IF NOT EXISTS idx_account_st_key_slots_active
  ON account_st_key_slots(athhj_id, is_active);
