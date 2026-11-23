-- Phase 2 段 2（BLK-4 / IMP-6）：四库归属模型。
-- 连接串由上层配置注入，本文件不写死；幂等，可重复执行（IF NOT EXISTS）。
--
-- assistant 属于一个 user；project 属于一个 user，可挂在某个 assistant 之下。
-- 行级约束：
-- - assistant_id / project_id 主键唯一，同一主体只登记一条归属；
-- - owner_user_id 非空 CHECK；
-- - project.assistant_id 外键指向 assistant 归属表（assistant 未登记则挂不上 project）。

CREATE TABLE IF NOT EXISTS fourlib_assistant_ownership (
  assistant_id  TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL CHECK (owner_user_id <> ''),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS fourlib_project_ownership (
  project_id    TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL CHECK (owner_user_id <> ''),
  assistant_id  TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT fk_fourlib_project_assistant
    FOREIGN KEY (assistant_id)
    REFERENCES fourlib_assistant_ownership (assistant_id)
    ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_fourlib_project_owner ON fourlib_project_ownership (owner_user_id);
