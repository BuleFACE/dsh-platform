/**
 * 归属注册表 PG 实现（BLK-4 / IMP-6）。
 *
 * 两张归属表（见 migrations/002_fourlib_ownership.up.sql）：
 * - `fourlib_assistant_ownership(assistant_id PK, owner_user_id NOT NULL)`：assistant ∈ user；
 * - `fourlib_project_ownership(project_id PK, owner_user_id NOT NULL, assistant_id?)`：
 *   project ∈ user，可挂 assistant；`assistant_id` 外键指向 assistant 归属表。
 *
 * 全部查询参数化，谓词带主体 ID；本层不做上下文组装，归属断言在 ownership.ts。
 */
import type { AssistantOwnership, OwnershipRegistry, ProjectOwnership } from './ownership.js';
import type { PgPoolLike } from './pg-pool.js';

export class PgOwnershipRegistry implements OwnershipRegistry {
  /** PG 持久化归属为生产路径：未登记主体一律拒绝，不允许“未登记”绕过作用域隔离。 */
  readonly strict = true;

  constructor(private readonly pool: PgPoolLike) {}

  async registerAssistant(userId: string, assistantId: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO fourlib_assistant_ownership (assistant_id, owner_user_id)
       VALUES ($1, $2)
       ON CONFLICT (assistant_id) DO UPDATE SET owner_user_id = EXCLUDED.owner_user_id`,
      [assistantId.trim(), userId.trim()],
    );
  }

  async registerProject(userId: string, projectId: string, assistantId?: string | null): Promise<void> {
    await this.pool.query(
      `INSERT INTO fourlib_project_ownership (project_id, owner_user_id, assistant_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (project_id) DO UPDATE
         SET owner_user_id = EXCLUDED.owner_user_id,
             assistant_id = EXCLUDED.assistant_id`,
      [projectId.trim(), userId.trim(), assistantId ? assistantId.trim() : null],
    );
  }

  async findAssistant(assistantId: string): Promise<AssistantOwnership | null> {
    const result = await this.pool.query(
      `SELECT assistant_id, owner_user_id FROM fourlib_assistant_ownership WHERE assistant_id = $1`,
      [assistantId.trim()],
    );
    const row = result.rows[0];
    return row ? { assistantId: String(row.assistant_id), userId: String(row.owner_user_id) } : null;
  }

  async findProject(projectId: string): Promise<ProjectOwnership | null> {
    const result = await this.pool.query(
      `SELECT project_id, owner_user_id, assistant_id FROM fourlib_project_ownership WHERE project_id = $1`,
      [projectId.trim()],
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

  async listAssistants(): Promise<AssistantOwnership[]> {
    const result = await this.pool.query(
      `SELECT assistant_id, owner_user_id FROM fourlib_assistant_ownership ORDER BY assistant_id ASC`,
    );
    return result.rows.map((row) => ({
      assistantId: String(row.assistant_id),
      userId: String(row.owner_user_id),
    }));
  }

  async listProjects(): Promise<ProjectOwnership[]> {
    const result = await this.pool.query(
      `SELECT project_id, owner_user_id, assistant_id FROM fourlib_project_ownership ORDER BY project_id ASC`,
    );
    return result.rows.map((row) => ({
      projectId: String(row.project_id),
      userId: String(row.owner_user_id),
      assistantId: row.assistant_id === null || row.assistant_id === undefined ? null : String(row.assistant_id),
    }));
  }
}
