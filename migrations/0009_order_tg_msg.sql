CREATE TABLE IF NOT EXISTS order_tg_msgs (
  order_id   TEXT PRIMARY KEY,
  chat_id    TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
