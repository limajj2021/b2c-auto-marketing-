-- 每晚自動優化：半夜用一次 AI 呼叫，從最近兩週的實際曝光歸納寫法，隔天生成貼文時套用
CREATE TABLE brand_learnings (
  brand_id TEXT PRIMARY KEY,
  notes TEXT NOT NULL,          -- JSON 陣列：給 AI 的寫作建議（每條一句）
  stats TEXT,                   -- JSON：歸納時用的統計（篇數、平均曝光…），給人看
  run_day TEXT,                 -- 最後一次跑的當地日期（一天只跑一次）
  updated_at TEXT NOT NULL
);
ALTER TABLE brand_settings ADD COLUMN nightly_learn INTEGER NOT NULL DEFAULT 1;
