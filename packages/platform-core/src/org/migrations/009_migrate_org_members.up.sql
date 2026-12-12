-- B35-I02 · `org_config.members`(JSONB) → `org_membership` 一次性收口（设计 P-01 / 契约 R1-02）。
--
-- 裁定（评审 P3-2）：`org_membership` 是**唯一**运行时成员真相源，`org_config.members` 只是历史载体。
-- 本迁移把存量搬过来，之后鉴权只查 `org_membership`（`org/members.service.ts` 的 `resolveAccess`）。
-- 真机基线：`org_config` 1 行（org-a，members 1 条）、`org_membership` 0 行 → 本迁移写 1 行。
--
-- 四个必须写下来的口径：
--  1. **执行顺序陷阱**：本文件在 `deploy/compose` 里挂到 `/sql/20-org`，而 `org_membership` 是
--     `/sql/30-session` 的 `002_org_membership.up.sql` 建的 —— 空库上本迁移会**早于建表**执行。
--     故整段包在 `DO $$ … $$` 里，先 `to_regclass('org_membership')` 判表在不在，不在就跳过并记 NOTICE。
--     空库跳过没有损失（那一刻 `org_config` 也是空的，没有成员可搬）；真机表已在（session 侧早跑过），
--     正常回填。**语句幂等**：30-session 之后重跑本文件即可补齐（`ON CONFLICT DO NOTHING`）。
--  2. **只搬 `org_node` 里有的组织**：`org_membership.org_id` 自带 `fk_org_membership_org`（I01b），
--     孤儿 org 会直接撞外键。`008_org_config_fk.up.sql` 已经把 `org_config` 的行回填成 `org_node` 行，
--     所以这里的 `JOIN org_node` 只是**兜底**（防 008 未跑/被手工删行的库撞 FK）。
--  3. **脏数据判据**（role 值域必须落在 `owner|admin|member`，DDL 的 CHECK 不容错）：
--     `btrim` + `lower` 后按 `owner`/`admin` 落原值，**其余一律 `member`**。理由：未知角色不能升格成
--     owner（越小权限越安全，fail-closed），也不能让一条脏成员把整批迁移打断——一条语句失败 = 全表回滚。
--     `uid` 为空/非字符串的元素直接**跳过**（`org_membership.user_id` 有 `CHECK (user_id <> '')`，
--     硬塞会让整批回填失败）。被跳过的脏元素不计入行数，需要人工看时按同样判据反查 `org_config`。
--  4. **不删 `org_config.members`**：本迁移只做加法。JSONB 列留着给门户/合成器读（I20 仍在写它），
--     什么时候停写是 I21/后续批次的事，不在本条白名单内。
--
-- 回滚见 `009_migrate_org_members.down.sql`。

DO $$
DECLARE
  inserted integer;
BEGIN
  IF to_regclass('org_membership') IS NULL THEN
    RAISE NOTICE 'B35-I02 009：org_membership 尚未建表（30-session 未执行），跳过 org_config.members 回填';
    RETURN;
  END IF;

  INSERT INTO org_membership (org_id, user_id, role)
  SELECT c.org_id,
         btrim(m.value ->> 'uid'),
         CASE lower(btrim(COALESCE(m.value ->> 'role', '')))
           WHEN 'owner' THEN 'owner'
           WHEN 'admin' THEN 'admin'
           ELSE 'member'
         END
    FROM org_config c
    JOIN org_node n ON n.org_id = c.org_id
    CROSS JOIN LATERAL jsonb_array_elements(
           CASE WHEN jsonb_typeof(c.members) = 'array' THEN c.members ELSE '[]'::jsonb END
         ) AS m(value)
   WHERE jsonb_typeof(m.value) = 'object'
     AND btrim(COALESCE(m.value ->> 'uid', '')) <> ''
  ON CONFLICT (org_id, user_id) DO NOTHING;

  GET DIAGNOSTICS inserted = ROW_COUNT;
  RAISE NOTICE 'B35-I02 009：org_config.members → org_membership 回填完成，新写入 % 行（已存在的行未覆盖）', inserted;
END $$;
