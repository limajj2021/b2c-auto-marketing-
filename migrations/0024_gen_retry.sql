-- AI 生成遇到 Gemini 忙碌（503/429 等暫時性錯誤）時，改成隔一段時間再試，不算進失敗次數。
ALTER TABLE posts ADD COLUMN next_gen_at TEXT;      -- 下次可以重試生成的時間（NULL＝馬上可以）
ALTER TABLE posts ADD COLUMN gen_retries INTEGER NOT NULL DEFAULT 0; -- 暫時性錯誤已重試幾次（決定下次間隔）

-- 「沒有成效權限」的帳號每天重新檢查一次，有權限了就自動恢復，不用重新連結
CREATE TABLE insights_probes (
  account_id INTEGER PRIMARY KEY,
  checked_at TEXT NOT NULL
);

-- 之前因為 Gemini 忙碌而放棄、而且還沒到發文時間的貼文：恢復成可以自動重試
UPDATE posts SET gen_attempts=0
 WHERE status='gen_failed' AND error_message LIKE 'Gemini HTTP 5%'
   AND scheduled_at > strftime('%Y-%m-%dT%H:%M:%fZ','now');
