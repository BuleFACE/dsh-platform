-- B30-I46 · wake_log 扩列：reason（上游失败码 + message）、agent_id / preset_id（归属回填）。
-- 代码侧 WAKE_LOG_REASON_DDL 常量（../wake-log.repository.ts）与本文件逐字一致，测试设防漂移闸门。
-- 001 已在老库应用、不会重跑：本表不重建，只以幂等 ALTER 补三列（IF NOT EXISTS）。
ALTER TABLE wake_log ADD COLUMN IF NOT EXISTS reason TEXT;
ALTER TABLE wake_log ADD COLUMN IF NOT EXISTS agent_id TEXT;
ALTER TABLE wake_log ADD COLUMN IF NOT EXISTS preset_id TEXT;
