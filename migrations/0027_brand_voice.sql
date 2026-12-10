-- 品牌寫作風格指南：從官方帳號歷史文章歸納一次後存起來，之後每次生成直接重用（不重複分析歷史文章）
ALTER TABLE brand_learnings ADD COLUMN voice TEXT;
