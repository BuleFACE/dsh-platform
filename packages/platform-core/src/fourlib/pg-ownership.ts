/**
 * 归属注册表 PG 实现（BLK-4 / IMP-6）。
 *
 * 两张归属表（见 migrations/002_fourlib_ownership.up.sql，org_id 由 003 补列）：
 * - `fourlib_assistant_ownership(assistant_id PK, owner_user_id NOT NULL)`：assistant ∈ user；
 * - `fourlib_project_ownership(project_id PK, owner_user_id NOT NULL, assistant_id?)`：
 *   project ∈ user，可挂 assistant；`assistant_id` 外键指向 assistant 归属表。
 *
 * 全部查询参数化，谓词恒带 `COALESCE(org_id, '') = COALESCE($1, '')` + 主体 ID（B35-I10 引入租户谓词，
 * B35-I13 统一成 COALESCE 形式）；本层不做上下文组装，归属断言在 ownership.ts。
 *
 * 为什么用 COALESCE 而不是 `IS NOT DISTINCT FROM`：两者在所有非空取值上等价（NULL 只命中 NULL），
 * 但 btree 用不了 `IS NOT DISTINCT FROM`，而 COALESCE 形式至少能与「按 COALESCE(org_id,'') 建的表达式索引」
 * 对齐。**已知索引缺口**：003 给两张归属表建的是 `(org_id)` 普通索引，表达式谓词用不上它，
 * 归属表的 `list*` 仍是顺序扫描。归属表是小表、且 `findAssistant/findProject` 走主键（`assistant_id` /
 * `project_id`）选择性极高，故本条不做迁移（003/004 已合入、迁移冻结）；补表达式索引需另开 issue。
 *
 * 租户口径：组织 ID 取自实例绑定（`new PgOwnershipRegistry(pool, { orgId })`），装配侧由
 * `gateway.module.ts` 的 `createOwnershipRegistry` 与 provider 绑同一个组织。
 * 注册接口的形状由 `OwnershipRegistry`（ownership.ts，本批白名单外）固定为
 * `registerAssistant(userId, assistantId)`，没有 org 形参，故只能按实例绑定组织落库。
 *
 * 已知边界（本批未做，需单开 issue）：两张表的主键仍是全局 `assistant_id` / `project_id`，
 * 不含 org_id —— 因为 org_id 可空（003 的口径是不回填），而主键列不能为 NULL，无法直接扩成复合主键。
 * 这里用 `ON CONFLICT ... WHERE COALESCE(..., '') = COALESCE(EXCLUDED.org_id, '')` 先兜住最危险的路径：
 * 别的组织拿同一个 assistant_id / project_id 注册时不再覆盖原组织的归属行，而是抛错（跨租户抢注失败）。
 */
import type { AssistantOwnership, OwnershipRegistry, ProjectOwnership } from './ownership.js';
import type { PgPoolLike } from './pg-pool.js';
import type { FourLibProviderOptions } from './provider.js';
import { normalizeOrgId } from './fourlib.types.js';
import { resolveOrgId } from './provider.js';

/**
 * 跨租户抢注（B35-I13）：同一个**全局主键**（`assistant_id` / `project_id`）已被别的组织登记。
 *
 * 为什么要有类型而不是裸 `new Error(中文串)`：HTTP 层要能把它映射成 403 而不是把"PG 连不上"一起
 * 映射成 503，也不该靠匹配中文串分流。`code` 给程序判，`status` 给适配层直接取，错误消息保持原文案。
 * 触发条件不变（`ON CONFLICT` 命中既有行且 `WHERE org_id` 不匹配 → 0 行 → 抛），本类只补可判别性。
 */
export class OwnershipCrossOrgConflictError extends Error {
  readonly code = 'OWNERSHIP_CROSS_ORG_CONFLICT';
  readonly status = 403;

  constructor(
    readonly subject: 'assistant' | 'project',
    readonly subjectId: string,
  ) {
    super(`fourlib ownership: ${subject} ${subjectId} 已被其它组织登记，跨租户抢注被拒绝`);
    this.name = 'OwnershipCrossOrgConflictError';
  }
}

export class PgOwnershipRegistry implements OwnershipRegistry {
  /** PG 持久化归属为生产路径：未登记主体一律拒绝，不允许“未登记”绕过作用域隔离。 */
  readonly strict = true;

  private readonly boundOrgId: string | null;

  constructor(
    private readonly pool: PgPoolLike,
    options: FourLibProviderOptions = {},
  ) {
    this.boundOrgId = normalizeOrgId(options.orgId);
  }

  async registerAssistant(userId: string, assistantId: string): Promise<void> {
    const result = await this.pool.query(
      `INSERT INTO fourlib_assistant_ownership (org_id, assistant_id, owner_user_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (assistant_id) DO UPDATE
         SET owner_user_id = EXCLUDED.owner_user_id,
             org_id = EXCLUDED.org_id
         WHERE COALESCE(fourlib_assistant_ownership.org_id, '') = COALESCE(EXCLUDED.org_id, '')
       RETURNING assistant_id`,
      [this.boundOrgId, assistantId.trim(), userId.trim()],
    );
    if (result.rows.length === 0) {
      throw new OwnershipCrossOrgConflictError('assistant', assistantId.trim());
    }
  }

  async registerProject(userId: string, projectId: string, assistantId?: string | null): Promise<void> {
    const result = await this.pool.query(
      `INSERT INTO fourlib_project_ownership (org_id, project_id, owner_user_id, assistant_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (project_id) DO UPDATE
         SET owner_user_id = EXCLUDED.owner_user_id,
             assistant_id = EXCLUDED.assistant_id,
             org_id = EXCLUDED.org_id
         WHERE COALESCE(fourlib_project_ownership.org_id, '') = COALESCE(EXCLUDED.org_id, '')
       RETURNING project_id`,
      [this.boundOrgId, projectId.trim(), userId.trim(), assistantId ? assistantId.trim() : null],
    );
    if (result.rows.length === 0) {
      throw new OwnershipCrossOrgConflictError('project', projectId.trim());
    }
  }

  async findAssistant(assistantId: string): Promise<AssistantOwnership | null> {
    const result = await this.pool.query(
      `SELECT assistant_id, owner_user_id FROM fourlib_assistant_ownership
       WHERE COALESCE(org_id, '') = COALESCE($1, '') AND assistant_id = $2`,
      [this.boundOrgId, assistantId.trim()],
    );
    const row = result.rows[0];
    return row ? { assistantId: String(row.assistant_id), userId: String(row.owner_user_id) } : null;
  }

  async findProject(projectId: string): Promise<ProjectOwnership | null> {
    const result = await this.pool.query(
      `SELECT project_id, owner_user_id, assistant_id FROM fourlib_project_ownership
       WHERE COALESCE(org_id, '') = COALESCE($1, '') AND project_id = $2`,
      [this.boundOrgId, projectId.trim()],
    );
    const row = result.rows[0];
    return row
      ? {
          projectId: String(row.project_id),
          userId: String(row.owner_user_id),
          assistantId: row.assistant_id === null || row.assistant_id === undefined ? null : String(row.assistant_id),
        }
      : null;
  }

  async listAssistants(orgId?: string | null): Promise<AssistantOwnership[]> {
    const result = await this.pool.query(
      `SELECT assistant_id, owner_user_id FROM fourlib_assistant_ownership
       WHERE COALESCE(org_id, '') = COALESCE($1, '')
       ORDER BY assistant_id ASC`,
      [resolveOrgId(this.boundOrgId, orgId)],
    );
    return result.rows.map((row) => ({
      assistantId: String(row.assistant_id),
      userId: String(row.owner_user_id),
    }));
  }

  async listProjects(orgId?: string | null): Promise<ProjectOwnership[]> {
    const result = await this.pool.query(
      `SELECT project_id, owner_user_id, assistant_id FROM fourlib_project_ownership
       WHERE COALESCE(org_id, '') = COALESCE($1, '')
       ORDER BY project_id ASC`,
      [resolveOrgId(this.boundOrgId, orgId)],
    );
    return result.rows.map((row) => ({
      projectId: String(row.project_id),
      userId: String(row.owner_user_id),
      assistantId: row.assistant_id === null || row.assistant_id === undefined ? null : String(row.assistant_id),
    }));
  }
}
