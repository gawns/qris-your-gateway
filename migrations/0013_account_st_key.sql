-- API key ST permanen per akun athhj_accounts (1 akun = 1 API key sk-st- tetap).
CREATE TABLE IF NOT EXISTS account_st_keys (
  athhj_id    TEXT PRIMARY KEY,
  st_key_enc  TEXT NOT NULL,
  st_key_hint TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
