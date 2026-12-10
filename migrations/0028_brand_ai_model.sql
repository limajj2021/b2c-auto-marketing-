-- 每個品牌可以指定寫文章用的 Gemini 模型（空白＝用系統預設 GEMINI_MODEL）
ALTER TABLE brand_settings ADD COLUMN ai_model TEXT;
