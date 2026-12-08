-- B32-I11 · 预设第三态 archived（归档）：发布后的退役标记，不做不可变版本链。
-- 002 行内 status CHECK 由 PG 自动命名 preset_status_check；本迁移扩展枚举并放宽 published_at 一致性约束。
ALTER TABLE preset DROP CONSTRAINT IF EXISTS preset_status_check;
ALTER TABLE preset ADD CONSTRAINT preset_status_check CHECK (status IN ('draft','published','archived'));
ALTER TABLE preset DROP CONSTRAINT IF EXISTS chk_preset_published_at;
ALTER TABLE preset ADD CONSTRAINT chk_preset_published_at CHECK (
  (status = 'draft' AND published_at IS NULL)
  OR (status IN ('published','archived') AND published_at IS NOT NULL)
);
