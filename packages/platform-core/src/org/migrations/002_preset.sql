-- B29-I22 · org 预设表（v2 §4.4）：status 只有 draft/published 两态，不做不可变版本链。
-- 代码侧 PRESET_DDL 常量（../preset.repository.ts）与本文件逐字一致，测试设防漂移闸门。
-- org_id 为 NULL 表示「平台通用预设」（所有组织可见）；同组织内同名唯一（见下方 COALESCE 唯一索引）。
CREATE TABLE IF NOT EXISTS preset (
  preset_id    TEXT PRIMARY KEY,
  name         TEXT NOT NULL CHECK (name <> ''),
  org_id       TEXT,
  version      INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  manifest     JSONB NOT NULL DEFAULT '{}'::jsonb,
  status       TEXT NOT NULL DEFAULT 'draft'
               CHECK (status IN ('draft','published')),
  published_at TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_preset_published_at CHECK (
    (status = 'draft' AND published_at IS NULL) OR (status = 'published' AND published_at IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS idx_preset_org_status ON preset (org_id, status);
-- PG 里 NULL 在唯一索引中互不相等，平台通用预设会重复建；用 COALESCE 把 NULL 折成空串参与唯一性。
CREATE UNIQUE INDEX IF NOT EXISTS uq_preset_org_name ON preset ((COALESCE(org_id, '')), name);
