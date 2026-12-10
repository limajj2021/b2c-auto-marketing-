-- 審核逾時自動發布：審核模式下，AI 依排程寫好的草稿到了預定時間還沒人審，就自動發出（預設開啟，可在首頁關閉）
ALTER TABLE brand_settings ADD COLUMN overdue_publish INTEGER NOT NULL DEFAULT 1;
