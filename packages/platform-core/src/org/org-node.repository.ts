/**
 * B35-I01 · org_node 仓储（R1-01 租户/组织模型）。
 *
 * 定位：org_node 是"组织"这个实体本身（org_id ↔ display_name ↔ status），也是本批其余表挂 org_id 的锚点：
 * I01b 给 `org_membership.org_id` 加外键指向这里，I03 的 `project.org_id` 同样指过来。**本文件只做这一张表的
 * PG 读写 + 状态守卫**，成员（I02）、项目（I03）、控制器与 HTTP 面都不在这里。
 *
 * 跨租户默认拒绝怎么落：本仓储所有方法都以 `org_id` 为唯一入口（PK 查询 / 按 org 过滤），没有"列全部组织
 * 不过滤"的开关，也不接受"不带 org 的 list"。调用方（控制器/服务）只能拿令牌主体里的 orgId 来调，
 * 于是"跨租户"在仓储层就没有可表达的入口——拒绝发生在上一层，这里不提供越权的可能。
 *
 * DDL 唯一权威是 `migrations/007_org_node.up.sql` / `.down.sql`；本文件的两个常量与其逐字一致，
 * 测试读 .sql 与常量比对形成防漂移闸门（对齐 schedule/task/preset 仓库的既有做法）。
 */

import { toIso } from '../common/time.js';
import type { PgPoolLike } from '../session/session-binding.js';

/** 组织状态三态：active（在用）/ suspended（停用，保留数据）/ archived（归档，只读）。 */
export const ORG_NODE_STATUSES = ['active', 'suspended', 'archived'] as const;
export type OrgNodeStatus = (typeof ORG_NODE_STATUSES)[number];

export function isOrgNodeStatus(value: unknown): value is OrgNodeStatus {
  return typeof value === 'string' && (ORG_NODE_STATUSES as readonly string[]).includes(value);
}

export interface OrgNode {
  orgId: string;
  displayName: string;
  /** null = 顶层组织。树形关系只记引用，不建自引用外键（沿用既有"不建外键"惯例）。 */
  parentOrgId: string | null;
  status: OrgNodeStatus;
  createdAt: string;
  updatedAt: string;
}

export interface OrgNodeCreateInput {
  orgId: string;
  displayName: string;
  /** 缺省 = 顶层组织；与 orgId 相同则拒绝（自己当自己的父）。 */
  parentOrgId?: string | null;
}

export interface OrgNodeListOptions {
  /** 按状态过滤；缺省不过滤。 */
  status?: OrgNodeStatus;
  /** `null` = 只列顶层组织；缺省不过滤。 */
  parentOrgId?: string | null;
  /** 正整数，缺省 100。 */
  limit?: number;
}

/** 列表默认上限：组织是低频小表，100 足够且不会让接口无节制吐行。 */
export const ORG_NODE_DEFAULT_LIMIT = 100;

/**
 * 祖先链递归查询的深度上限（B38-I03a）。
 *
 * 用途有二，缺一不可：
 * 1. 兜住「库里已有环」的脏数据：`org_node` 的 CHECK 只挡 `parent_org_id = org_id` 这种**直接自指**，
 *    `A → B → A` 这类跨行成环能写进去（现网 PG 16.16，见 issue #458 判据 0）；没有上限时递归会一直展开。
 * 2. 给「数据被人工改成超深链」一个确定行为：超过上限的祖先按"不是祖先"处理，而不是把连接拖死。
 *
 * 另配 `CYCLE … SET is_cycle USING path`（PG 14+）做精确成环标记——两道闸同时上：
 * CYCLE 负责"发现环即停"，深度上限负责"没被 CYCLE 认出来的病态链也有界"。
 * 32 对组织树是天花板级别（设计预估 3 层，现网实测 1 层），不构成业务限制。
 */
export const ORG_NODE_MAX_TREE_DEPTH = 32;

/**
 * DDL 唯一权威为 `migrations/007_org_node.up.sql`；本常量与其逐字一致，
 * 测试读 .sql 与常量比对形成防漂移闸门。
 */
export const ORG_NODE_DDL = `-- B35-I01 · org_node 组织实体表（R1-01 租户/组织模型）：跨租户默认拒绝的锚点是这里的 org_id。
-- 表结构范式对齐 identity/migrations/001_identity.up.sql:5-20：PK + CHECK 非空 + created_at；
-- 沿用 session/org 既有惯例不建外键，跨表完整性（org_membership.org_id / project.org_id 的引用）
-- 由 I01b / I03 的迁移与仓储各自保证，本迁移只管 org_node 自身。
-- 代码侧常量 ORG_NODE_DDL（../org-node.repository.ts）与本文件逐字一致，测试设防漂移闸门。
-- 幂等：全部 IF NOT EXISTS，空库与既有库上重复执行都安全；本迁移不做任何回填（真机 org_membership 实测 0 行）。
CREATE TABLE IF NOT EXISTS org_node (
  org_id        TEXT PRIMARY KEY CHECK (org_id <> ''),
  display_name  TEXT NOT NULL CHECK (display_name <> ''),
  parent_org_id TEXT,
  status        TEXT NOT NULL DEFAULT 'active'
                CHECK (status IN ('active','suspended','archived')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT chk_org_node_parent_not_self
    CHECK (parent_org_id IS NULL OR parent_org_id <> org_id)
);
CREATE INDEX IF NOT EXISTS idx_org_node_parent ON org_node (parent_org_id);
CREATE INDEX IF NOT EXISTS idx_org_node_status ON org_node (status, created_at);
`;

/** 回滚 DDL 唯一权威为 `migrations/007_org_node.down.sql`；与本常量逐字一致。 */
export const ORG_NODE_DDL_DOWN = `-- B35-I01 回滚：撤下 org_node（索引随表一起掉；表不存在时空转，幂等可重复执行）。
-- 只 drop 本迁移自己建的表：不触碰 org_config / org_membership / project 等既有或他条 issue 的表。
DROP TABLE IF EXISTS org_node;
`;

const ORG_NODE_COLUMNS = 'org_id, display_name, parent_org_id, status, created_at, updated_at';

function mapRow(row: Record<string, unknown> | undefined): OrgNode {
  if (row === undefined) throw new Error('org_node 查询返回空行');
  if (!isOrgNodeStatus(row.status)) throw new Error(`org_node 状态非法：${String(row.status)}`);
  const parent = row.parent_org_id;
  return {
    orgId: String(row.org_id),
    displayName: String(row.display_name ?? ''),
    parentOrgId: parent === null || parent === undefined ? null : String(parent),
    status: row.status,
    createdAt: toIso(row.created_at, 'org_node.created_at'),
    updatedAt: toIso(row.updated_at, 'org_node.updated_at'),
  };
}

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${field} 不能为空`);
  }
  return value;
}

export class OrgNodeRepository {
  constructor(private readonly pool: PgPoolLike) {}

  /**
   * 建组织：org_id 由调用方给（组织 id 是业务侧既有标识，不是本表生成的 ULID），起始 `status='active'`。
   * 已存在同名 org_id 时**抛错**而不是静默覆盖：建组织不是 upsert，悄悄改写 display_name/status
   * 会让"谁把这个组织重命名了"无从追查（改名走后续的显式接口）。
   */
  async create(input: OrgNodeCreateInput): Promise<OrgNode> {
    const orgId = requireNonEmpty(input.orgId, 'org_node.create 失败：orgId');
    const displayName = requireNonEmpty(input.displayName, 'org_node.create 失败：displayName');
    const parentOrgId = input.parentOrgId ?? null;
    if (parentOrgId !== null) {
      requireNonEmpty(parentOrgId, 'org_node.create 失败：parentOrgId');
      if (parentOrgId === orgId) {
        throw new Error(`org_node.create 失败：parentOrgId 不能等于 orgId（${orgId}）`);
      }
    }

    const { rows } = await this.pool.query(
      `INSERT INTO org_node (org_id, display_name, parent_org_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (org_id) DO NOTHING
       RETURNING ${ORG_NODE_COLUMNS}`,
      [orgId, displayName, parentOrgId],
    );
    if (rows.length === 0) {
      throw new Error(`org_node.create 失败：组织已存在 ${orgId}`);
    }
    return mapRow(rows[0]);
  }

  /** 按 org_id 取单条；不存在返回 null（"不存在"与"读失败"分开，交给上层决定 404/403）。 */
  async get(orgId: string): Promise<OrgNode | null> {
    requireNonEmpty(orgId, 'org_node.get 失败：orgId');
    const { rows } = await this.pool.query(
      `SELECT ${ORG_NODE_COLUMNS} FROM org_node WHERE org_id = $1`,
      [orgId],
    );
    return rows.length === 0 ? null : mapRow(rows[0]);
  }

  /**
   * 列组织：可带 `status` / `parentOrgId` 过滤，按 `created_at, org_id` 升序稳定分页。
   * 没有"无过滤全量"的危险口子：默认仍是 org 维度的小表分页（limit 缺省 100）。
   */
  async list(opts: OrgNodeListOptions = {}): Promise<OrgNode[]> {
    const limit = opts.limit ?? ORG_NODE_DEFAULT_LIMIT;
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new Error(`org_node.list 失败：limit 必须是正整数（实际 ${String(limit)}）`);
    }
    const status = opts.status;
    if (status !== undefined && !isOrgNodeStatus(status)) {
      throw new Error(`org_node.list 失败：status 非法（${String(status)}）`);
    }
    const parentOrgId = opts.parentOrgId;

    const params: unknown[] = [];
    const where: string[] = [];
    if (status !== undefined) {
      params.push(status);
      where.push(`status = $${params.length}`);
    }
    if (parentOrgId !== undefined) {
      if (parentOrgId === null) {
        where.push('parent_org_id IS NULL');
      } else {
        params.push(requireNonEmpty(parentOrgId, 'org_node.list 失败：parentOrgId'));
        where.push(`parent_org_id = $${params.length}`);
      }
    }
    params.push(limit);
    const whereSql = where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`;
    const { rows } = await this.pool.query(
      `SELECT ${ORG_NODE_COLUMNS} FROM org_node ${whereSql}
        ORDER BY created_at ASC, org_id ASC
        LIMIT $${params.length}`,
      params,
    );
    return rows.map((row) => mapRow(row));
  }

  /**
   * `ancestorOrgId` 是否为 `descendantOrgId` 的**严格祖先**（B38-I03a；语义按方向写死，勿反读）：
   * - 祖先在上、子孙在下：`A → B → C` 时 `isAncestor('A','C') === true`、`isAncestor('C','A') === false`；
   * - **严格**：自己不是自己的祖先，`isAncestor(x, x) === false`；同级同理返回 false（同级判定归调用方）；
   * - **不存在不算祖先**：任一 org_id 在 `org_node` 里没有行 → 返回 `false`，既不抛错也不误判成 true；
   * - 空串/全空白入参 → **抛错**（与 `get` 的体例一致），不查库。
   *
   * 实现：一条 `WITH RECURSIVE` 从 `descendantOrgId` 自底向上走（每行一次 join，不是"按层查 N 次"），
   * 命中 `ancestorOrgId` 即返回。防环两道闸见 `ORG_NODE_MAX_TREE_DEPTH` 注释：
   * `CYCLE org_id SET is_cycle USING path` 标记成环行、`depth < 上限` 兜底，重复边不参与比较（`NOT is_cycle`）。
   * 只读：不写库、不改 status，`archived` 组织照常参与层级判定（归档不等于断链）。
   */
  async isAncestor(ancestorOrgId: string, descendantOrgId: string): Promise<boolean> {
    const ancestorId = requireNonEmpty(ancestorOrgId, 'org_node.isAncestor 失败：ancestorOrgId');
    const descendantId = requireNonEmpty(descendantOrgId, 'org_node.isAncestor 失败：descendantOrgId');
    // 自身不是自己的严格祖先：入参相同不必查库（也顺手挡掉"自环数据把自己认成祖先"）
    if (ancestorId === descendantId) return false;

    const { rows } = await this.pool.query(
      `WITH RECURSIVE up(org_id, parent_org_id, depth) AS (
         SELECT org_id, parent_org_id, 1 FROM org_node WHERE org_id = $2
         UNION ALL
         SELECT p.org_id, p.parent_org_id, up.depth + 1
           FROM org_node p JOIN up ON p.org_id = up.parent_org_id
          WHERE up.depth < $3
       )
       CYCLE org_id SET is_cycle USING path
       SELECT 1 AS hit FROM up
        WHERE org_id = $1 AND NOT is_cycle AND depth > 1
        LIMIT 1`,
      [ancestorId, descendantId, ORG_NODE_MAX_TREE_DEPTH],
    );
    return rows.length > 0;
  }

  /**
   * 自底向上列 `orgId` 的祖先 id（B38-I03a）：**不含自身**，最近的一层在数组第 0 位。
   * `A → B → C` 时 `ancestorsOf('C') === ['B','A']`（顶层组织 → `[]`）。不含自身的口径在此写死，
   * 调用方要「含自己」请自行 `[orgId, ...await ancestorsOf(orgId)]`，仓储不提供第二种形状。
   *
   * 组织不存在 → `[]`（不是抛错）；空串/全空白入参 → 抛错，不查库。
   * 与 `isAncestor` 共用同一条递归 CTE 形态与防环两道闸（CYCLE + 深度上限），
   * 所以 `A → B → A` 这类脏数据只会看到 `['B']` 就停，不会无限展开。
   */
  async ancestorsOf(orgId: string): Promise<string[]> {
    const id = requireNonEmpty(orgId, 'org_node.ancestorsOf 失败：orgId');

    const { rows } = await this.pool.query(
      `WITH RECURSIVE up(org_id, parent_org_id, depth) AS (
         SELECT org_id, parent_org_id, 1 FROM org_node WHERE org_id = $1
         UNION ALL
         SELECT p.org_id, p.parent_org_id, up.depth + 1
           FROM org_node p JOIN up ON p.org_id = up.parent_org_id
          WHERE up.depth < $2
       )
       CYCLE org_id SET is_cycle USING path
       SELECT org_id, depth FROM up
        WHERE NOT is_cycle AND depth > 1
        ORDER BY depth ASC`,
      [id, ORG_NODE_MAX_TREE_DEPTH],
    );
    return rows.map((row) => String(row.org_id));
  }

  /**
   * 改状态：三态白名单之外一律拒绝（`active → archived` 这种跳变也允许，但必须显式给目标态，
   * 不做"下一步是什么"的隐式推导）。命中 0 行 → 组织不存在，抛错而不是返回 null，
   * 免得上层把"改了个不存在的组织"当成功。
   */
  async updateStatus(orgId: string, status: OrgNodeStatus): Promise<OrgNode> {
    requireNonEmpty(orgId, 'org_node.updateStatus 失败：orgId');
    if (!isOrgNodeStatus(status)) {
      throw new Error(`org_node.updateStatus 失败：status 非法（${String(status)}）`);
    }
    const { rows } = await this.pool.query(
      `UPDATE org_node
          SET status = $2, updated_at = now()
        WHERE org_id = $1
        RETURNING ${ORG_NODE_COLUMNS}`,
      [orgId, status],
    );
    if (rows.length === 0) {
      throw new Error(`org_node.updateStatus 失败：组织不存在 ${orgId}`);
    }
    return mapRow(rows[0]);
  }
}

/** DI 注入 token（org.module 装配用；I02/I03 不改 org.module.ts，按 token 获取）。 */
export const ORG_NODE_REPOSITORY = 'ORG_NODE_REPOSITORY';
