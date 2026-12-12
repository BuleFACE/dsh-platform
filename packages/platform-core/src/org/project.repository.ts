/**
 * B35-I03 · project / project_member 仓储 + 项目级 RBAC（R1-03 项目与成员）。
 *
 * 定位：`project` 是"项目"这个实体本身（project_id ↔ org_id ↔ name ↔ status），`project_member` 是
 * **项目级授权真相源**（project_id + user_id + role）。四库网关的 project 作用域成员校验、管理端
 * `/admin/projects` 的可见范围，都以本文件的两张表为唯一数据源。
 *
 * 三块职责，分开写在同一文件里（白名单只给了一个 .ts）：
 * 1. `ProjectRepository`：两张表的 PG 读写 + 状态机 / owner 唯一 / 重名守卫。**不做鉴权**。
 * 2. `ProjectRbacGuard`：项目级 RBAC。给定主体（uid + 可选 orgId）与动作，判定
 *    「不存在 → 404」「跨组织 → 403」「非成员 → 403」「非 owner 管成员 → 403」「归档项目写 → 409」。
 *    **判定全部在本类里做**，仓储只提供 `get` / `findMember` 两个原语，测试也直接调本类，
 *    不存在"测试自己写个 filter 冒充拒绝"的空间。
 * 3. `createProjectAccess(pool)`：构造入口（仓储 + 守卫共用同一个池）。
 *
 * **DI 不在这里**：`org.module.ts` 里 `PROJECT_REPOSITORY` 那个槽位由专人接线（W1 的 I11，
 * depends_on I02 + I03），本条**既不读也不改 `org.module.ts`**，单测一律 `new ProjectRepository(pool)` /
 * `new ProjectRbacGuard(repository)` 直接实例化，不经过 Nest DI。
 *
 * 跨组织为什么是 403 而不是 404：与 `identity/credentials.controller.ts`（`ORG_MISMATCH` 403）、
 * `org.module.ts`（"配了 orgId 则跨 org 一律 403"）同一口径——主体带了 orgId 就只能在自家组织内活动。
 *
 * DDL 唯一权威是 `migrations/010_project.up.sql` / `.down.sql`；本文件两个常量与其逐字一致，
 * 测试读 .sql 与常量比对形成防漂移闸门（对齐 org_node / task / preset / schedule 的既有做法）。
 */

import { generateUlid } from '@dsh/shared';
import { toIso, toIsoOrNull } from '../common/time.js';
import type { PgPoolLike } from '../session/session-binding.js';

/* ───────────────────────────── 取值与常量 ───────────────────────────── */

/** 项目两态：active（在用）/ archived（归档，行保留、只读）。归档 / 恢复是治理态切换，不进审核状态机。 */
export const PROJECT_STATUSES = ['active', 'archived'] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

/** 项目成员两角色：owner（持有项目，管成员）/ member（只读 + 写项目内资源）。owner 项目内至多一个。 */
export const PROJECT_MEMBER_ROLES = ['owner', 'member'] as const;
export type ProjectMemberRole = (typeof PROJECT_MEMBER_ROLES)[number];

/** 契约给的列长上限（`project.name` 1..128、`description` ≤500、`archive_reason` ≤200）。 */
export const PROJECT_NAME_MAX = 128;
export const PROJECT_DESCRIPTION_MAX = 500;
export const PROJECT_ARCHIVE_REASON_MAX = 200;
/** 列项目默认上限：项目是低频小表，100 足够且不让接口无节制吐行。 */
export const PROJECT_DEFAULT_LIMIT = 100;

export function isProjectStatus(value: unknown): value is ProjectStatus {
  return typeof value === 'string' && (PROJECT_STATUSES as readonly string[]).includes(value);
}

export function isProjectMemberRole(value: unknown): value is ProjectMemberRole {
  return typeof value === 'string' && (PROJECT_MEMBER_ROLES as readonly string[]).includes(value);
}

/* ───────────────────────────── 模型 ───────────────────────────── */

export interface Project {
  projectId: string;
  /** 挂靠组织：指向 `org_node.org_id`。跨组织访问在 RBAC 层直接 403。 */
  orgId: string;
  name: string;
  description: string;
  ownerUserId: string;
  status: ProjectStatus;
  createdAt: string;
  updatedAt: string;
  /** `status='archived'` 时非空；恢复后置回 null。 */
  archivedAt: string | null;
  archiveReason: string | null;
}

export interface ProjectMember {
  projectId: string;
  /** 门户 uid（LibreChat 账号），平台侧不建第二套账号体系，故不建跨库外键。 */
  userId: string;
  role: ProjectMemberRole;
  joinedAt: string;
  /** 添加者 uid（owner 自建记 owner，运营员代添加记操作者）。 */
  addedBy: string;
}

export interface ProjectCreateInput {
  orgId: string;
  name: string;
  description?: string;
  /** owner 创建时**自动**成为 `role='owner'` 的成员行，不需要再调 addMember。 */
  ownerUserId: string;
}

export interface ProjectListOptions {
  /** 缺省不过滤（含归档）。 */
  status?: ProjectStatus;
  /** 正整数，缺省 100。 */
  limit?: number;
}

export interface ProjectMemberAddInput {
  projectId: string;
  userId: string;
  addedBy: string;
  /** 只接受 'member'；传 'owner' 一律拒绝（转移所有权不在本条范围，见文件尾注释）。 */
  role?: ProjectMemberRole;
}

/* ───────────────────────────── DDL ───────────────────────────── */

/** DDL 唯一权威为 `migrations/010_project.up.sql`；本常量与其逐字一致，测试设防漂移闸门。 */
export const PROJECT_DDL = `-- B35-I03 · project / project_member（R1-03 项目与成员：项目级 RBAC 的授权真相源）。
-- 范式对齐 org/migrations/007_org_node.up.sql + session/migrations/002_org_membership.up.sql：
-- TEXT 主键 + CHECK 非空 + created_at；外键走 pg_constraint 判重的 ALTER（PG 没有 ADD CONSTRAINT IF NOT EXISTS）。
-- 执行顺序依赖 org_node 已建（deploy 侧 org 先于 session；同目录内 007 先于本条）。
-- 本迁移只建自己这两张表，不碰 org_config / org_node / org_membership / task 等既有表，也不做任何回填。
-- 代码侧常量 PROJECT_DDL（../project.repository.ts）与本文件逐字一致，测试设防漂移闸门。
CREATE TABLE IF NOT EXISTS project (
  project_id     TEXT PRIMARY KEY CHECK (project_id <> ''),
  org_id         TEXT NOT NULL CHECK (org_id <> ''),
  name           TEXT NOT NULL CHECK (name <> '' AND char_length(name) <= 128),
  description    TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 500),
  owner_user_id  TEXT NOT NULL CHECK (owner_user_id <> ''),
  status         TEXT NOT NULL DEFAULT 'active'
                 CHECK (status IN ('active','archived')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  archived_at    TIMESTAMPTZ,
  archive_reason TEXT,

  -- 归档态与 archived_at 同进同出：只改 status 不改时间（或反之）的一律写不进去。
  CONSTRAINT chk_project_archived_at
    CHECK ((status = 'archived') = (archived_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_project_org_status ON project (org_id, status);
CREATE INDEX IF NOT EXISTS idx_project_owner      ON project (owner_user_id);
-- 同一 owner 名下，活跃项目不重名（归档项目不占名字，历史重名留给审计查询）。
CREATE UNIQUE INDEX IF NOT EXISTS uq_project_owner_active_name
  ON project (owner_user_id, name) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS project_member (
  project_id TEXT NOT NULL CHECK (project_id <> ''),
  user_id    TEXT NOT NULL CHECK (user_id <> ''),
  role       TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner','member')),
  joined_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  added_by   TEXT NOT NULL CHECK (added_by <> ''),

  PRIMARY KEY (project_id, user_id)
);
-- owner 每个项目至多一个：靠部分唯一索引兜住，应用层"先查再写"挡不住并发。
CREATE UNIQUE INDEX IF NOT EXISTS uq_project_member_single_owner
  ON project_member (project_id) WHERE role = 'owner';
CREATE INDEX IF NOT EXISTS idx_project_member_user ON project_member (user_id);

-- 外键幂等（对齐 002_org_membership 的写法）：表已存在的库上 CREATE TABLE IF NOT EXISTS 不会补约束，
-- 必须按 pg_constraint 存在性判重后 ALTER TABLE 显式补；重复执行安全。
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'fk_project_org_node'
       AND conrelid = 'project'::regclass
  ) THEN
    ALTER TABLE project
      ADD CONSTRAINT fk_project_org_node
      FOREIGN KEY (org_id) REFERENCES org_node (org_id) ON DELETE RESTRICT;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'fk_project_member_project'
       AND conrelid = 'project_member'::regclass
  ) THEN
    ALTER TABLE project_member
      ADD CONSTRAINT fk_project_member_project
      FOREIGN KEY (project_id) REFERENCES project (project_id) ON DELETE RESTRICT;
  END IF;
END $$;
`;

/** 回滚 DDL 唯一权威为 `migrations/010_project.down.sql`；与本常量逐字一致。 */
export const PROJECT_DDL_DOWN = `-- B35-I03 回滚：先撤 project_member，再撤 project —— 顺序不能反，否则 fk_project_member_project 挡着。
-- 只 drop 本迁移自己建的两张表（索引随表一起掉）；表不存在时空转，幂等可重复执行。
DROP TABLE IF EXISTS project_member;
DROP TABLE IF EXISTS project;
`;

const PROJECT_COLUMNS =
  'project_id, org_id, name, description, owner_user_id, status, created_at, updated_at, ' +
  'archived_at, archive_reason';
const MEMBER_COLUMNS = 'project_id, user_id, role, joined_at, added_by';

/* ───────────────────────────── 错误 ───────────────────────────── */

/** 写冲突：重名 / 重复成员 / 状态冲突。**不是**鉴权错误，鉴权错误见 `ProjectAccessDeniedError`。 */
export class ProjectConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProjectConflictError';
  }
}

/** owner 成员行不可直接移除 / 不可降级：必须先转移所有权（本条未实现，见文件尾"遗留"）。 */
export class ProjectOwnerImmutableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProjectOwnerImmutableError';
  }
}

/* ───────────────────────────── 行映射与校验 ───────────────────────────── */

function mapProject(row: Record<string, unknown> | undefined): Project {
  if (row === undefined) throw new Error('project 查询返回空行');
  if (!isProjectStatus(row.status)) throw new Error(`project 状态非法：${String(row.status)}`);
  return {
    projectId: String(row.project_id),
    orgId: String(row.org_id),
    name: String(row.name ?? ''),
    description: String(row.description ?? ''),
    ownerUserId: String(row.owner_user_id ?? ''),
    status: row.status,
    createdAt: toIso(row.created_at, 'project.created_at'),
    updatedAt: toIso(row.updated_at, 'project.updated_at'),
    archivedAt: toIsoOrNull(row.archived_at, 'project.archived_at'),
    archiveReason: row.archive_reason === null || row.archive_reason === undefined ? null : String(row.archive_reason),
  };
}

function mapMember(row: Record<string, unknown> | undefined): ProjectMember {
  if (row === undefined) throw new Error('project_member 查询返回空行');
  if (!isProjectMemberRole(row.role)) throw new Error(`project_member 角色非法：${String(row.role)}`);
  return {
    projectId: String(row.project_id),
    userId: String(row.user_id),
    role: row.role,
    joinedAt: toIso(row.joined_at, 'project_member.joined_at'),
    addedBy: String(row.added_by ?? ''),
  };
}

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${field} 不能为空`);
  }
  return value;
}

function requireMaxLength(value: string, max: number, field: string): string {
  if (value.length > max) {
    throw new Error(`${field} 超长：${value.length} > ${max}`);
  }
  return value;
}

/* ───────────────────────────── 仓储 ───────────────────────────── */

/**
 * project / project_member 仓储。只做 PG 读写与数据侧守卫，鉴权在 `ProjectRbacGuard`。
 *
 * 与 `org_node` / `task` 同一个口径：所有查询都带 `org_id` 或 `project_id` 入口，没有"全表不带条件"的开关。
 */
export class ProjectRepository {
  constructor(private readonly pool: PgPoolLike) {}

  /**
   * 建项目：`project_id = prj_ + ULID`，起始 `status='active'`，**owner 自动落一条 `role='owner'` 成员行**。
   *
   * 已知缺口（记账）：`PgPoolLike` 只有 `query`，没有事务句柄（与 task/preset 仓储同一限制），
   * 两条 INSERT 分开发。第二次失败会留下"有项目、无 owner 成员行"的残行；补偿方式是再跑一次
   * `addMember({ role: 'owner' })`… 但 owner 角色被本类拦住，故补偿走 SQL 侧手工修复，已记在回执"遗留"。
   * 项目重名（同 owner 活跃项目）或 project_id 撞车 → `ProjectConflictError`（不静默覆盖）。
   */
  async create(input: ProjectCreateInput): Promise<Project> {
    const orgId = requireNonEmpty(input.orgId, 'project.create 失败：orgId');
    const name = requireMaxLength(
      requireNonEmpty(input.name, 'project.create 失败：name'),
      PROJECT_NAME_MAX,
      'project.create 失败：name',
    );
    const ownerUserId = requireNonEmpty(input.ownerUserId, 'project.create 失败：ownerUserId');
    const description = requireMaxLength(
      input.description ?? '',
      PROJECT_DESCRIPTION_MAX,
      'project.create 失败：description',
    );
    const projectId = `prj_${generateUlid()}`;

    const { rows } = await this.pool.query(
      `INSERT INTO project (project_id, org_id, name, description, owner_user_id, status)
       VALUES ($1, $2, $3, $4, $5, 'active')
       ON CONFLICT DO NOTHING
       RETURNING ${PROJECT_COLUMNS}`,
      [projectId, orgId, name, description, ownerUserId],
    );
    if (rows.length === 0) {
      throw new ProjectConflictError(`project.create 失败：同一 owner 下已有活跃项目 ${name}`);
    }

    const memberInsert = await this.pool.query(
      `INSERT INTO project_member (project_id, user_id, role, added_by)
       VALUES ($1, $2, 'owner', $2)
       ON CONFLICT (project_id, user_id) DO NOTHING
       RETURNING ${MEMBER_COLUMNS}`,
      [projectId, ownerUserId],
    );
    if (memberInsert.rows.length === 0) {
      throw new ProjectConflictError(`project.create 失败：owner 成员行未写入 ${projectId}`);
    }
    return mapProject(rows[0]);
  }

  /** 按 project_id 取单条；不存在返回 null（"不存在"与"读失败"分开，404/403 由上层定）。 */
  async get(projectId: string): Promise<Project | null> {
    requireNonEmpty(projectId, 'project.get 失败：projectId');
    const { rows } = await this.pool.query(
      `SELECT ${PROJECT_COLUMNS} FROM project WHERE project_id = $1`,
      [projectId],
    );
    return rows.length === 0 ? null : mapProject(rows[0]);
  }

  /** 按组织列项目：必须给 orgId（没有"跨组织全量"的入口），可按 status 过滤，稳定倒序分页。 */
  async listByOrg(orgId: string, opts: ProjectListOptions = {}): Promise<Project[]> {
    requireNonEmpty(orgId, 'project.listByOrg 失败：orgId');
    const limit = opts.limit ?? PROJECT_DEFAULT_LIMIT;
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new Error(`project.listByOrg 失败：limit 必须是正整数（实际 ${String(limit)}）`);
    }
    const status = opts.status;
    if (status !== undefined && !isProjectStatus(status)) {
      throw new Error(`project.listByOrg 失败：status 非法（${String(status)}）`);
    }
    const params: unknown[] = [orgId];
    let where = 'org_id = $1';
    if (status !== undefined) {
      params.push(status);
      where += ` AND status = $${params.length}`;
    }
    params.push(limit);
    const { rows } = await this.pool.query(
      `SELECT ${PROJECT_COLUMNS} FROM project WHERE ${where}
        ORDER BY created_at DESC, project_id DESC
        LIMIT $${params.length}`,
      params,
    );
    return rows.map((row) => mapProject(row));
  }

  /** 项目 → 某个用户是否成员。返回成员行（含 role）或 null。**RBAC 判定只用这一个原语。** */
  async findMember(projectId: string, userId: string): Promise<ProjectMember | null> {
    requireNonEmpty(projectId, 'project.findMember 失败：projectId');
    requireNonEmpty(userId, 'project.findMember 失败：userId');
    const { rows } = await this.pool.query(
      `SELECT ${MEMBER_COLUMNS} FROM project_member WHERE project_id = $1 AND user_id = $2`,
      [projectId, userId],
    );
    return rows.length === 0 ? null : mapMember(rows[0]);
  }

  /** 项目成员清单：按 joined_at, user_id 升序（先来后到，稳定分页）。 */
  async listMembers(projectId: string): Promise<ProjectMember[]> {
    requireNonEmpty(projectId, 'project.listMembers 失败：projectId');
    const { rows } = await this.pool.query(
      `SELECT ${MEMBER_COLUMNS} FROM project_member WHERE project_id = $1
        ORDER BY joined_at ASC, user_id ASC`,
      [projectId],
    );
    return rows.map((row) => mapMember(row));
  }

  /**
   * 加成员：`role` 只接受 'member'（owner 位由建项目和转移所有权产生，本方法不造第二个 owner）。
   * 已是成员 → `ProjectConflictError`（不静默改角色）。
   */
  async addMember(input: ProjectMemberAddInput): Promise<ProjectMember> {
    const projectId = requireNonEmpty(input.projectId, 'project.addMember 失败：projectId');
    const userId = requireNonEmpty(input.userId, 'project.addMember 失败：userId');
    const addedBy = requireNonEmpty(input.addedBy, 'project.addMember 失败：addedBy');
    const role = input.role ?? 'member';
    if (!isProjectMemberRole(role)) {
      throw new Error(`project.addMember 失败：role 非法（${String(role)}）`);
    }
    if (role === 'owner') {
      throw new ProjectOwnerImmutableError(
        'project.addMember 失败：owner 由建项目或转移所有权产生，不能直接加第二个 owner',
      );
    }
    const { rows } = await this.pool.query(
      `INSERT INTO project_member (project_id, user_id, role, added_by)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (project_id, user_id) DO NOTHING
       RETURNING ${MEMBER_COLUMNS}`,
      [projectId, userId, role, addedBy],
    );
    if (rows.length === 0) {
      throw new ProjectConflictError(`project.addMember 失败：${userId} 已是项目 ${projectId} 的成员`);
    }
    return mapMember(rows[0]);
  }

  /**
   * 移出成员：owner 行不可直接移除（先转移所有权），非成员 → 抛错（不把"没这个人"当成功）。
   */
  async removeMember(projectId: string, userId: string): Promise<ProjectMember> {
    requireNonEmpty(projectId, 'project.removeMember 失败：projectId');
    requireNonEmpty(userId, 'project.removeMember 失败：userId');
    const existing = await this.findMember(projectId, userId);
    if (existing === null) {
      throw new Error(`project.removeMember 失败：${userId} 不是项目 ${projectId} 的成员`);
    }
    if (existing.role === 'owner') {
      throw new ProjectOwnerImmutableError(
        `project.removeMember 失败：owner 成员行不可移除（项目 ${projectId}），须先转移所有权`,
      );
    }
    const { rows } = await this.pool.query(
      `DELETE FROM project_member
        WHERE project_id = $1 AND user_id = $2 AND role <> 'owner'
        RETURNING ${MEMBER_COLUMNS}`,
      [projectId, userId],
    );
    if (rows.length === 0) {
      throw new ProjectConflictError(`project.removeMember 并发冲突：${userId} 成员行已被改写`);
    }
    return mapMember(rows[0]);
  }

  /**
   * 归档：`active → archived`，必须给原因，写 `archived_at`。
   * 条件 UPDATE（`WHERE status='active'`）防并发重复归档；命中 0 行视为项目不存在或已归档。
   */
  async archive(projectId: string, reason: string): Promise<Project> {
    requireNonEmpty(projectId, 'project.archive 失败：projectId');
    const archiveReason = requireMaxLength(
      requireNonEmpty(reason, 'project.archive 失败：reason'),
      PROJECT_ARCHIVE_REASON_MAX,
      'project.archive 失败：reason',
    );
    const { rows } = await this.pool.query(
      `UPDATE project
          SET status = 'archived', archive_reason = $2, archived_at = now(), updated_at = now()
        WHERE project_id = $1 AND status = 'active'
        RETURNING ${PROJECT_COLUMNS}`,
      [projectId, archiveReason],
    );
    if (rows.length === 0) {
      throw new ProjectConflictError(`project.archive 失败：项目不存在或已归档 ${projectId}`);
    }
    return mapProject(rows[0]);
  }

  /** 恢复：`archived → active`，清空 `archived_at` / `archive_reason`（成员行与基础信息保留）。 */
  async restore(projectId: string): Promise<Project> {
    requireNonEmpty(projectId, 'project.restore 失败：projectId');
    const { rows } = await this.pool.query(
      `UPDATE project
          SET status = 'active', archived_at = NULL, archive_reason = NULL, updated_at = now()
        WHERE project_id = $1 AND status = 'archived'
        RETURNING ${PROJECT_COLUMNS}`,
      [projectId],
    );
    if (rows.length === 0) {
      throw new ProjectConflictError(`project.restore 失败：项目不存在或未归档 ${projectId}`);
    }
    return mapProject(rows[0]);
  }
}

/* ───────────────────────────── 项目级 RBAC ───────────────────────────── */

/**
 * 项目动作四类：读项目 / 写项目内资源 / 读成员 / 管成员（加人移人）。
 * `project:member:manage` 是唯一需要 owner 的，其余成员即可。
 */
export const PROJECT_ACTIONS = [
  'project:read',
  'project:write',
  'project:member:read',
  'project:member:manage',
] as const;
export type ProjectAction = (typeof PROJECT_ACTIONS)[number];

const ACTION_REQUIRES_OWNER: Readonly<Record<ProjectAction, boolean>> = {
  'project:read': false,
  'project:write': false,
  'project:member:read': false,
  'project:member:manage': true,
};

/** 归档项目上被拒的写动作（读不受限：归档项目仍可查详情与成员清单）。 */
const ACTION_IS_WRITE: Readonly<Record<ProjectAction, boolean>> = {
  'project:read': false,
  'project:write': true,
  'project:member:read': false,
  'project:member:manage': true,
};

/** 访问主体：`userId` 必填；`orgId` 来自令牌（缺省 = 不绑组织，跳过跨组织闸门）。 */
export interface ProjectSubject {
  userId: string;
  orgId?: string;
}

export type ProjectDenyCode =
  | 'PROJECT_NOT_FOUND'
  | 'PROJECT_ORG_MISMATCH'
  | 'PROJECT_MEMBER_REQUIRED'
  | 'PROJECT_OWNER_REQUIRED'
  | 'PROJECT_ARCHIVED';

export interface ProjectAccessDenied {
  ok: false;
  /** 404 只在"项目不存在"出现；身份类拒绝一律 403；归档态写 409。 */
  status: 403 | 404 | 409;
  code: ProjectDenyCode;
  message: string;
}

export type ProjectAccessResult =
  | { ok: true; project: Project; membership: ProjectMember }
  | ProjectAccessDenied;

/** 供服务层 `throw` 用：`status` / `code` 原样带到 HTTP 面。 */
export class ProjectAccessDeniedError extends Error {
  readonly status: 403 | 404 | 409;
  readonly code: ProjectDenyCode;
  constructor(detail: ProjectAccessDenied) {
    super(detail.message);
    this.name = 'ProjectAccessDeniedError';
    this.status = detail.status;
    this.code = detail.code;
  }
}

/** 仓储里本守卫真正用到的两个原语（测试可注入任意实现，但生产就是 `ProjectRepository`）。 */
export interface ProjectAccessStore {
  get(projectId: string): Promise<Project | null>;
  findMember(projectId: string, userId: string): Promise<ProjectMember | null>;
}

/**
 * 项目级 RBAC 守卫。判定顺序（先身份、后状态，且**先于**任何业务读写）：
 *
 * 1. 项目不存在 → 404 `PROJECT_NOT_FOUND`
 * 2. 主体带 orgId 且与项目 orgId 不同 → 403 `PROJECT_ORG_MISMATCH`（跨组织默认拒绝）
 * 3. 主体不是 `project_member` 成员 → 403 `PROJECT_MEMBER_REQUIRED` ← **本 issue 的核心判据**
 * 4. 动作需要 owner（管成员）而主体是 member → 403 `PROJECT_OWNER_REQUIRED`
 * 5. 项目已归档且动作是写 → 409 `PROJECT_ARCHIVED`
 *
 * 全部返回结构化结果（对齐 `TaskAuthResult` 的写法），另给 `assert` 抛 `ProjectAccessDeniedError`。
 */
export class ProjectRbacGuard {
  constructor(private readonly store: ProjectAccessStore) {}

  async authorize(
    subject: ProjectSubject,
    projectId: string,
    action: ProjectAction = 'project:read',
  ): Promise<ProjectAccessResult> {
    requireNonEmpty(subject.userId, 'project.rbac 失败：subject.userId');
    requireNonEmpty(projectId, 'project.rbac 失败：projectId');
    if (!(PROJECT_ACTIONS as readonly string[]).includes(action)) {
      throw new Error(`project.rbac 失败：action 非法（${String(action)}）`);
    }

    const project = await this.store.get(projectId);
    if (project === null) {
      return { ok: false, status: 404, code: 'PROJECT_NOT_FOUND', message: `项目不存在 ${projectId}` };
    }
    if (subject.orgId !== undefined && subject.orgId !== project.orgId) {
      return {
        ok: false,
        status: 403,
        code: 'PROJECT_ORG_MISMATCH',
        message: '跨组织访问项目被拒绝',
      };
    }
    const membership = await this.store.findMember(projectId, subject.userId);
    if (membership === null) {
      return {
        ok: false,
        status: 403,
        code: 'PROJECT_MEMBER_REQUIRED',
        message: `非项目成员，拒绝访问项目 ${projectId} 的资源`,
      };
    }
    if (ACTION_REQUIRES_OWNER[action] && membership.role !== 'owner') {
      return {
        ok: false,
        status: 403,
        code: 'PROJECT_OWNER_REQUIRED',
        message: '仅项目 owner 可管理成员',
      };
    }
    if (ACTION_IS_WRITE[action] && project.status === 'archived') {
      return {
        ok: false,
        status: 409,
        code: 'PROJECT_ARCHIVED',
        message: `项目已归档，拒绝写操作 ${projectId}`,
      };
    }
    return { ok: true, project, membership };
  }

  /** 同上，但拒绝时抛 `ProjectAccessDeniedError`（服务层/控制器直接用这个）。 */
  async assert(
    subject: ProjectSubject,
    projectId: string,
    action: ProjectAction = 'project:read',
  ): Promise<{ project: Project; membership: ProjectMember }> {
    const result = await this.authorize(subject, projectId, action);
    if (!result.ok) throw new ProjectAccessDeniedError(result);
    return { project: result.project, membership: result.membership };
  }

  /** 便捷包装：**先过 RBAC，再读成员清单**（成员清单不对外裸奔，必须走项目级鉴权）。 */
  async listMembers(
    subject: ProjectSubject,
    projectId: string,
    store: ProjectAccessStore & { listMembers(projectId: string): Promise<ProjectMember[]> },
  ): Promise<ProjectMember[] | ProjectAccessDenied> {
    const result = await this.authorize(subject, projectId, 'project:member:read');
    if (!result.ok) return result;
    return store.listMembers(projectId);
  }
}

/* ───────────────────────────── 构造入口 ───────────────────────────── */

/**
 * 构造入口：一次给齐仓储与守卫（两者必须共用同一个池，否则守卫读不到仓储写的成员行）。
 *
 * **不是 Nest provider**：`org.module.ts` 的 `PROJECT_REPOSITORY` 槽位接线归 I11（depends_on I02 + I03），
 * 本条不读、不改那个文件。I11 接线时用它即可；单测也可直接 `new ProjectRepository(pool)`。
 */
export function createProjectAccess(pool: PgPoolLike): {
  repository: ProjectRepository;
  guard: ProjectRbacGuard;
} {
  const repository = new ProjectRepository(pool);
  return { repository, guard: new ProjectRbacGuard(repository) };
}

/**
 * 已知缺口（回执"遗留"里逐条列了）：
 * - 未实现"转移所有权"（`role` 改 owner）：owner 迁移要与 `project.owner_user_id` 联动，
 *   属 W1 之后的项目接口组（P1-49），本条不做。
 * - `create` 的两条 INSERT 无事务包裹（`PgPoolLike` 无事务句柄）：失败窗口见 `create` 注释。
 * - 归档 / 恢复的**执行主体**判定（祖先链运营员或超管，且 owner 不能归档自己的项目）需要组织树，
 *   归组织运营权那一层（`org_node` 祖先链 + `org_membership.role`），本条只做状态机与 RBAC 原语。
 * - **DI 接线不在本条**：`org.module.ts` 的 `PROJECT_REPOSITORY` 槽位由 I11 统一填（DEFER-15 窗口期
 *   `ProjectRepository` 存在但 Nest 里取不到）。
 */
