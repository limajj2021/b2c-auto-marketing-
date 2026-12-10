-- 爆文後保護＋留言互動（參考 @darkseoking 的五件事）
ALTER TABLE posts ADD COLUMN viral_at TEXT;              -- 被判定為爆文的時間
ALTER TABLE posts ADD COLUMN comments_checked_at TEXT;   -- 上次抓留言的時間
ALTER TABLE threads_accounts ADD COLUMN replies_status TEXT;   -- ok | no_permission（讀不到留言，需重新連結一次）
ALTER TABLE threads_accounts ADD COLUMN replies_checked_at TEXT;
ALTER TABLE brand_settings ADD COLUMN auto_reply_comments INTEGER NOT NULL DEFAULT 0; -- 1＝AI 擬好就直接回；0＝擬好放首頁一鍵送出

CREATE TABLE comment_replies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  brand_id TEXT NOT NULL,
  account_id INTEGER NOT NULL,
  post_id INTEGER NOT NULL,          -- 我們的貼文
  reply_id TEXT NOT NULL UNIQUE,     -- 讀者留言在 Threads 的 ID（同一則只處理一次）
  username TEXT,
  text TEXT,
  commented_at TEXT,
  draft TEXT,                        -- AI 擬的回覆
  status TEXT NOT NULL DEFAULT 'pending', -- pending | sent | skipped | failed
  sent_id TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_comment_replies_brand ON comment_replies(brand_id, status);
