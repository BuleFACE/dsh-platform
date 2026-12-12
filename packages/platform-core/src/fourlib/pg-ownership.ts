/**
 * 归属注册表 PG 实现（BLK-4 / IMP-6）。
 *
 * 两张归属表（见 migrations/002_fourlib_ownership.up.sql，org_id 由 003 补列）：
 * - `fourlib_assistant_ownership(assistant_id PK, owner_user_id NOT NULL)`：assistant ∈ user；
 * - `fourlib_project_ownership(project_id PK, owner_user_id NOT NULL, assistant_id?)`：
 *   project ∈ user，可挂 assistant；`assistant_id` 外键指向 assistant 归属表。
 *
 * 全部查询参数化，谓词恒带租户谓词 + 主体 ID（B35-I10）。租户谓词与 pg-provider 同一口径
 * （共用 `orgPredicate` / `orgValue` / `ParamBag`）：非空 → `org_id = $1`，吃 003 的
 * idx_fourlib_assistant_org / idx_fourlib_project_org 前缀；NULL → `org_id IS NULL`。
 * 不用 `IS NOT DISTINCT FROM`：NULL 安全但不走 btree 索引。本层不做上下文组装，归属断言在 ownership.ts。
 *
 * 租户口径：组织 ID 取自实例绑定（`new PgOwnershipRegistry(pool, { orgId })`）。
 * 注册接口的形状由 `OwnershipRegistry`（ownership.ts，本批白名单外）固定为
 * `registerAssistant(userId, assistantId)`，没有 org 形参，故只能按实例绑定组织落库。
 *
 * 已知边界（本批未做，需单开 issue）：两张表的主键仍是全局 `assistant_id` / `project_id`，
 * 不含 org_id —— 因为 org_id 可空（003 的口径是不回填），而主键列不能为 NULL，无法直接扩成复合主键。
 * 这里用 `ON CONFLICT ... WHERE org_id` 守卫兜住最危险的路径：别的组织拿同一个 assistant_id /
 * project_id 注册时不再覆盖原组织的归属行，而是抛错（跨租户抢注失败）。
 */
import type { AssistantOwnership, OwnershipRegistry, ProjectOwnership } from './ownership.js';
import type { PgPoolLike } from './pg-pool.js';
import type { FourLibProviderOptions } from './provider.js';
import { normalizeOrgId } from './fourlib.types.js';
import { orgPredicate, orgValue, ParamBag } from './pg-provider.js';
import { resolveOrgId } from './provider.js';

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
    const bag = new ParamBag();
    const org = orgValue(bag, this.boundOrgId);
    const assistant = bag.add(assistantId.trim());
    const owner = bag.add(userId.trim());
    const result = await this.pool.query(
      `INSERT INTO fourlib_assistant_ownership (org_id, assistant_id, owner_user_id)
       VALUES (${org}, ${assistant}, ${owner})
       ON CONFLICT (assistant_id) DO UPDATE
         SET owner_user_id = EXCLUDED.owner_user_id,
             org_id = EXCLUDED.org_id
         WHERE fourlib_assistant_ownership.org_id IS NOT DISTINCT FROM EXCLUDED.org_id
       RETURNING assistant_id`,
      bag.values,
    );
    if (result.rows.length === 0) {
      throw new Error(
        `fourlib ownership: assistant ${assistantId.trim()} 已被其它组织登记，跨租户抢注被拒绝`,
      );
    }
  }

  async registerProject(userId: string, projectId: string, assistantId?: string | null): Promise<void> {
    const bag = new ParamBag();
    const org = orgValue(bag, this.boundOrgId);
    const project = bag.add(projectId.trim());
    const owner = bag.add(userId.trim());
    const assistant = bag.add(assistantId ? assistantId.trim() : null);
    const result = await this.pool.query(
      `INSERT INTO fourlib_project_ownership (org_id, project_id, owner_user_id, assistant_id)
       VALUES (${org}, ${project}, ${owner}, ${assistant})
       ON CONFLICT (project_id) DO UPDATE
         SET owner_user_id = EXCLUDED.owner_user_id,
             assistant_id = EXCLUDED.assistant_id,
             org_id = EXCLUDED.org_id
         WHERE fourlib_project_ownership.org_id IS NOT DISTINCT FROM EXCLUDED.org_id
       RETURNING project_id`,
      bag.values,
    );
    if (result.rows.length === 0) {
      throw new Error(
        `fourlib ownership: project ${projectId.trim()} 已被其它组织登记，跨租户抢注被拒绝`,
      );
    }
  }

  async findAssistant(assistantId: string): Promise<AssistantOwnership | null> {
    const bag = new ParamBag();
    const org = orgPredicate(bag, this.boundOrgId);
    const assistant = bag.add(assistantId.trim());
    const result = await this.pool.query(
      `SELECT assistant_id, owner_user_id FROM fourlib_assistant_ownership
       WHERE ${org} AND assistant_id = ${assistant}`,
      bag.values,
    );
    const row = result.rows[0];
    return row ? { assistantId: String(row.assistant_id), userId: String(row.owner_user_id) } : null;
  }

  async findProject(projectId: string): Promise<ProjectOwnership | null> {
    const bag = new ParamBag();
    const org = orgPredicate(bag, this.boundOrgId);
    const project = bag.add(projectId.trim());
    const result = await this.pool.query(
      `SELECT project_id, owner_user_id, assistant_id FROM fourlib_project_ownership
       WHERE ${org} AND project_id = ${project}`,
      bag.values,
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
    const bag = new ParamBag();
    const org = orgPredicate(bag, resolveOrgId(this.boundOrgId, orgId));
    const result = await this.pool.query(
      `SELECT assistant_id, owner_user_id FROM fourlib_assistant_ownership
       WHERE ${org}
       ORDER BY assistant_id ASC`,
      bag.values,
    );
    return result.rows.map((row) => ({
      assistantId: String(row.assistant_id),
      userId: String(row.owner_user_id),
    }));
  }

  async listProjects(orgId?: string | null): Promise<ProjectOwnership[]> {
    const bag = new ParamBag();
    const org = orgPredicate(bag, resolveOrgId(this.boundOrgId, orgId));
    const result = await this.pool.query(
      `SELECT project_id, owner_user_id, assistant_id FROM fourlib_project_ownership
       WHERE ${org}
       ORDER BY project_id ASC`,
      bag.values,
    );
    return result.rows.map((row) => ({
      projectId: String(row.project_id),
      userId: String(row.owner_user_id),
      assistantId: row.assistant_id === null || row.assistant_id === undefined ? null : String(row.assistant_id),
    }));
  }
}
