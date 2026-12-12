/**
 * B35-I02 · 组织成员管理（邀请 / 移除 / 降权 / 角色变更）+ **运行时成员真相源**。
 *
 * 设计 P-01 与评审 P3-2 的裁定，逐条落在这里：
 *   1. `org_membership`（`session/migrations/002_org_membership.up.sql`）是**唯一**运行时成员真相源；
 *      `org_config.members`（JSONB）只是历史载体，由 `org/migrations/009_migrate_org_members.*` 一次性
 *      迁进来，此后**不再从它判权**。
 *   2. 收敛机制固定为「**删行 + 每次查表不缓存**」：移除 = 物理 `DELETE`（不是软删），
 *      `resolveAccess()` 每调用一次就发一条 `SELECT`。所以移除成功后，**下一个请求**查到的就是 0 行
 *      → fail-closed。**不新增 `status` / `revoked_at` 列，也不做任何进程内缓存**（缓存会让"下一请求
 *      即失效"退化成"下一进程启动才失效"，正是 R1-02 要堵的洞）。
 *   3. 跨组织默认拒绝：所有语句都带 `WHERE org_id = $1`，A 组织的成员不可能被 B 组织的路径改到；
 *      调用方主体绑了别的 org 时的 403 由 controller 判（见 `members.controller.ts`）。
 *
 * 角色口径：枚举 `owner|admin|member` 直接复用 `org-config.repository.ts` 的 `ORG_MEMBER_ROLES`
 * （与 DDL 的 CHECK 同一套，不另发明）。`admin` 只在库里存着，签发侧由
 * `identity/auth.controller.ts:USER_SCOPE_BY_ROLE`（`toPlatformRole` 把 admin/owner 都折成 owner）
 * 决定 scope —— **本条不碰 identity/**，也不在这里推导 scope，签发策略只有那一个出处。
 *
 * 审计：角色变更（以及邀请/移除，同一条审计链路）写 `audit` 端口，事件形状与 `AuditService.record`
 * 结构兼容（`AuditEventInput`），`resourceType = 'org_member'`、`resourceId = '<orgId>/<uid>'`、
 * **顶层 `orgId = 目标组织`**（B35-I05：`audit_events.org_id` 只认入参显式给的值，服务端不从 payload 反推，
 * 漏了这层就等于"按组织查成员变更审计"永远查不到）、`payload` 另带 `orgId` / `targetUid` / `fromRole` / `toRole`
 * （两处都有，不互斥；`scope: 'platform'` 与组织维度是两件事）。审计器**不注入即静默跳过**（未接线时不 fake
 * 一条假审计）；注入了但写失败 → 只记 `onAuditError`，不回滚业务（业务已落库，回滚会让调用方以为没成）。
 *
 * 已知边界（记账，不修）：
 *   - 「最后一个 owner 不能被移除/降权」的**判读与写入不是原子的**（先 `countOwners` 再写）。池接口只有
 *     `query`，没有事务句柄；要真正原子得给池加 `withTransaction`，那在本条白名单外。
 *   - 本文件不做「组织是否存在」校验：`org_membership.org_id` 自带
 *     `fk_org_membership_org → org_node(org_id)`，写不存在的 org 会被库直接拒（映射成 503，不泄露有无）。
 *
 * 装配面（2026-12-12 项目负责人裁定，本条据此收窄）：
 *   本条**只交实现，不接 DI**。`org/org.module.ts` 里的 `ORG_MEMBERS_SERVICE` 工厂恒回 `undefined`
 *   （`createOrgRuntime` 的返回对象没有 `orgMembersService` 字段，而工厂就在那个文件里），而那个文件
 *   不在本条白名单内 —— 所以"原地填槽"是不可能的，本条也不去试。**DI 接线归 B35-I11**
 *   （`depends_on: I02 + I03`），由它统一把 members / project 两个槽位填实。
 *   因此单测**直接实例化**（`new OrgMembersService({store, audit})` 或
 *   `createOrgMembersService({pool, audit})`），不经 Nest DI；本文件也不 import `@nestjs/*`。
 *   已知窗口（已记 DEFER-15）：本实现合入后、I11 完成前，运行时拿不到本服务（`MembersService` 存在但
 *   注入为 `undefined`），属批次级已知间隔，不是本条的缺陷。
 */

import type { AuditEventInput } from '../audit/audit.types.js';
import { toIso } from '../common/time.js';
import type { PgPoolLike } from '../session/session-binding.js';
import { ORG_MEMBER_ROLES, isOrgMemberRole, type OrgMemberRole } from './org-config.repository.js';

/** 角色枚举的只读副本（顺序即列表展示顺序：owner → admin → member）。 */
export const ORG_MEMBERS_ROLE_ORDER: readonly OrgMemberRole[] = ORG_MEMBER_ROLES;

/**
 * 角色的**唯一**来源仍是 `org-config.repository.ts` 的 `ORG_MEMBER_ROLES`（与 DDL 的 CHECK 同一套）。
 * 这里只做一次转出，让 controller / 上层装配不必同时 import 两个文件。
 */
export type { OrgMemberRole } from './org-config.repository.js';

/** 一行 `org_membership`（对外形状：`createdAt` 已归一成毫秒 ISO）。 */
export interface OrgMemberRecord {
  orgId: string;
  uid: string;
  role: OrgMemberRole;
  createdAt: string;
}

/** 判权结果：`allowed=true` 才带角色，`false` 时**不带**任何角色信息（不给调用方猜的余地）。 */
export type OrgMemberAccess =
  | { allowed: true; role: OrgMemberRole }
  | { allowed: false; reason: 'NOT_A_MEMBER' };

/** 失败原因（内部的；HTTP 码由 controller 映射到契约 §5 词表）。 */
export type OrgMembersFailure =
  | 'INVALID_ARGUMENT'
  | 'MEMBER_NOT_FOUND'
  | 'MEMBER_EXISTS'
  | 'LAST_OWNER'
  | 'STORE_UNAVAILABLE';

export class OrgMembersError extends Error {
  constructor(
    readonly failure: OrgMembersFailure,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'OrgMembersError';
  }
}

/* ───────────────────────────── 存储端口 ───────────────────────────── */

/**
 * 成员存储端口（**7 个动作**：6 个按 `org_id` 收窄的写/读，外加 1 个按 `user_id` 收窄的反查）。
 * 拆端口不是为了"将来换库"，是为了让「删行 + 每次查表」这条收敛机制能在单测里被真实执行
 * （真池 → 假池，业务路径一行不少）。
 */
export interface OrgMembersStore {
  list(orgId: string): Promise<OrgMemberRecord[]>;
  findOne(orgId: string, uid: string): Promise<OrgMemberRecord | null>;
  /** uid → 该用户在所有组织里的归属行（B35-I12：`/v1/auth/exchange` 的**唯一**反查口）。 */
  listByUid(uid: string): Promise<OrgMemberRecord[]>;
  /** 插入；已存在返回 `null`（`ON CONFLICT DO NOTHING`，不悄悄改角色）。 */
  insert(orgId: string, uid: string, role: OrgMemberRole): Promise<OrgMemberRecord | null>;
  /** 改角色；行不存在返回 `null`。 */
  updateRole(orgId: string, uid: string, role: OrgMemberRole): Promise<OrgMemberRecord | null>;
  /** 物理删行；行不存在返回 `null`。**没有软删**。 */
  delete(orgId: string, uid: string): Promise<OrgMemberRecord | null>;
  countOwners(orgId: string): Promise<number>;
}

const COLUMNS = 'org_id, user_id, role, created_at';

/**
 * 行 → 记录。`role` 若不是枚举值（历史脏数据/手工改库），**降级成 `member`** 而不是原样透出：
 * 未知角色绝不能被当成 owner（fail-closed 的极小化），也不能让一个脏字符把整个列表打成 503。
 */
function mapRow(row: Record<string, unknown> | undefined): OrgMemberRecord {
  if (row === undefined) throw new OrgMembersError('STORE_UNAVAILABLE', 'org_membership 查询返回空行');
  const rawRole = row.role;
  return {
    orgId: String(row.org_id),
    uid: String(row.user_id),
    role: isOrgMemberRole(rawRole) ? rawRole : 'member',
    createdAt: toIso(row.created_at, 'org_membership.created_at'),
  };
}

/** 真池实现：**唯一**的成员读写 SQL 出处。没有 `status` / `revoked_at`，删除就是 `DELETE`。 */
export class PgOrgMembersStore implements OrgMembersStore {
  constructor(private readonly pool: PgPoolLike) {}

  async list(orgId: string): Promise<OrgMemberRecord[]> {
    const { rows } = await this.pool.query(
      `SELECT ${COLUMNS} FROM org_membership
        WHERE org_id = $1
        ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, user_id`,
      [orgId],
    );
    return rows.map((row) => mapRow(row));
  }

  /** 收敛判权的**唯一**读口：每次调用都发 SQL，不缓存（P3-2 硬约束）。 */
  async findOne(orgId: string, uid: string): Promise<OrgMemberRecord | null> {
    const { rows } = await this.pool.query(
      `SELECT ${COLUMNS} FROM org_membership WHERE org_id = $1 AND user_id = $2`,
      [orgId, uid],
    );
    const row = rows[0];
    return row === undefined ? null : mapRow(row);
  }

  /**
   * uid → 归属行（B35-I12 加的**第 7 条**语句，走 `idx_org_membership_user`）。
   * 与 `findOne` 同一纪律：每次调用都发 SQL，不缓存——`/v1/auth/exchange` 的"移除后立即 403"
   * 就建立在这一点上。成员 SQL 的唯一出处仍是本文件（identity 只持有端口，不复制语句）。
   */
  async listByUid(uid: string): Promise<OrgMemberRecord[]> {
    const { rows } = await this.pool.query(
      `SELECT ${COLUMNS} FROM org_membership WHERE user_id = $1 ORDER BY org_id`,
      [uid],
    );
    return rows.map((row) => mapRow(row));
  }

  async insert(orgId: string, uid: string, role: OrgMemberRole): Promise<OrgMemberRecord | null> {
    const { rows } = await this.pool.query(
      `INSERT INTO org_membership (org_id, user_id, role)
       VALUES ($1, $2, $3)
       ON CONFLICT (org_id, user_id) DO NOTHING
       RETURNING ${COLUMNS}`,
      [orgId, uid, role],
    );
    const row = rows[0];
    return row === undefined ? null : mapRow(row);
  }

  async updateRole(orgId: string, uid: string, role: OrgMemberRole): Promise<OrgMemberRecord | null> {
    const { rows } = await this.pool.query(
      `UPDATE org_membership SET role = $3
        WHERE org_id = $1 AND user_id = $2
        RETURNING ${COLUMNS}`,
      [orgId, uid, role],
    );
    const row = rows[0];
    return row === undefined ? null : mapRow(row);
  }

  async delete(orgId: string, uid: string): Promise<OrgMemberRecord | null> {
    const { rows } = await this.pool.query(
      `DELETE FROM org_membership WHERE org_id = $1 AND user_id = $2 RETURNING ${COLUMNS}`,
      [orgId, uid],
    );
    const row = rows[0];
    return row === undefined ? null : mapRow(row);
  }

  async countOwners(orgId: string): Promise<number> {
    const { rows } = await this.pool.query(
      `SELECT count(*)::int AS n FROM org_membership WHERE org_id = $1 AND role = 'owner'`,
      [orgId],
    );
    const raw = rows[0]?.n;
    const n = typeof raw === 'number' ? raw : Number(raw);
    return Number.isFinite(n) ? n : 0;
  }
}

/* ───────────────────────────── 服务 ───────────────────────────── */

/** 审计端口：与 `AuditService.record` 同签名（结构兼容，不依赖 Nest）。 */
export type OrgMembersAuditPort = (input: AuditEventInput) => Promise<void>;

export interface OrgMembersServiceDeps {
  store: OrgMembersStore;
  /** 不注入 = 不写审计（未接线），绝不 fake。 */
  audit?: OrgMembersAuditPort;
  /** 审计写失败时的观测口（业务不因此失败）。 */
  onAuditError?: (error: Error, input: AuditEventInput) => void;
}

const ORG_ID_FORBIDDEN = /[\s.]/;
const MAX_UID_LENGTH = 128;

function requireOrgId(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new OrgMembersError('INVALID_ARGUMENT', 'orgId 不能为空', { field: 'orgId' });
  }
  const orgId = value.trim();
  if (ORG_ID_FORBIDDEN.test(orgId)) {
    throw new OrgMembersError('INVALID_ARGUMENT', 'orgId 不能含空白或点号', { field: 'orgId' });
  }
  return orgId;
}

function requireUid(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new OrgMembersError('INVALID_ARGUMENT', 'uid 不能为空', { field: 'uid' });
  }
  const uid = value.trim();
  if (uid.length > MAX_UID_LENGTH) {
    throw new OrgMembersError('INVALID_ARGUMENT', `uid 超过 ${MAX_UID_LENGTH} 字符`, { field: 'uid' });
  }
  if (/[\s]/.test(uid)) {
    throw new OrgMembersError('INVALID_ARGUMENT', 'uid 不能含空白', { field: 'uid' });
  }
  return uid;
}

function requireRole(value: unknown): OrgMemberRole {
  if (!isOrgMemberRole(value)) {
    throw new OrgMembersError('INVALID_ARGUMENT', `role 只能是 ${ORG_MEMBER_ROLES.join('/')}`, {
      field: 'role',
      allowed: [...ORG_MEMBER_ROLES],
    });
  }
  return value;
}

export interface OrgMemberMutationInput {
  orgId: string;
  uid: string;
  role: OrgMemberRole;
  /** 审计主体（`<type>:<id>` 或裸 uid，归一交给 audit 侧）；空串 = 不写主体。 */
  actor: string;
}

export interface OrgMemberRemoveInput {
  orgId: string;
  uid: string;
  actor: string;
}

export interface OrgMemberRoleChange {
  before: OrgMemberRecord;
  after: OrgMemberRecord;
}

/**
 * 成员管理服务：唯一的业务判定点。
 * 不抛"HTTP 语义"的错（不带状态码），只抛 `OrgMembersError(failure)`，映射在 controller。
 */
export class OrgMembersService {
  private readonly store: OrgMembersStore;
  private readonly audit: OrgMembersAuditPort | undefined;
  private readonly onAuditError: ((error: Error, input: AuditEventInput) => void) | undefined;

  constructor(deps: OrgMembersServiceDeps) {
    this.store = deps.store;
    this.audit = deps.audit;
    this.onAuditError = deps.onAuditError;
  }

  async list(orgId: string): Promise<OrgMemberRecord[]> {
    return this.store.list(requireOrgId(orgId));
  }

  /**
   * 判权（fail-closed 的落点）：**每次都查表**，没有任何缓存层。
   * 移除成功后这里返回 `{allowed:false}` → 调用方（下一请求）即 403。
   */
  async resolveAccess(orgId: string, uid: string): Promise<OrgMemberAccess> {
    const oid = requireOrgId(orgId);
    const target = requireUid(uid);
    const found = await this.store.findOne(oid, target);
    return found === null ? { allowed: false, reason: 'NOT_A_MEMBER' } : { allowed: true, role: found.role };
  }

  /**
   * uid → 归属（B35-I12：`/v1/auth/exchange` 反查 org/role 的唯一读口）。
   * 与 `resolveAccess` 同一纪律：**每次都查表**，不缓存、不回退任何旧数据源；
   * 端口形状 `{orgId, role}[]` 由 `OrgMemberRecord` 结构上满足，装配方不必再包一层。
   */
  async listMembershipsByUid(uid: string): Promise<OrgMemberRecord[]> {
    return this.store.listByUid(requireUid(uid));
  }

  /** 邀请：已存在就是 409（不悄悄改角色——改角色有独立入口，且要写审计）。 */
  async invite(input: OrgMemberMutationInput): Promise<OrgMemberRecord> {
    const orgId = requireOrgId(input.orgId);
    const uid = requireUid(input.uid);
    const role = requireRole(input.role);
    const created = await this.store.insert(orgId, uid, role);
    if (created === null) {
      throw new OrgMembersError('MEMBER_EXISTS', '该成员已在组织中，改角色请用 PATCH', { orgId, uid });
    }
    await this.writeAudit('org.member.invite', { orgId, uid, actor: input.actor, toRole: role });
    return created;
  }

  /**
   * 角色变更（含降权）：`owner → member`、`member → owner`、`admin ↔ owner` 都走这里。
   * 规则：**不能把最后一个 owner 降权**（组织会没人能改配置/派人）。
   */
  async changeRole(input: OrgMemberMutationInput): Promise<OrgMemberRoleChange> {
    const orgId = requireOrgId(input.orgId);
    const uid = requireUid(input.uid);
    const role = requireRole(input.role);
    const before = await this.store.findOne(orgId, uid);
    if (before === null) {
      throw new OrgMembersError('MEMBER_NOT_FOUND', '成员不存在', { orgId, uid });
    }
    if (before.role === role) {
      // 幂等：同角色重放不算变更，也不写审计（否则审计里会堆"改了但没改"）
      return { before, after: before };
    }
    if (before.role === 'owner') await this.assertNotLastOwner(orgId, uid, '降权');
    const after = await this.store.updateRole(orgId, uid, role);
    if (after === null) {
      // 判读与写入之间被并发删掉了：按"不存在"回，不伪造成功
      throw new OrgMembersError('MEMBER_NOT_FOUND', '成员不存在（或被并发移除）', { orgId, uid });
    }
    await this.writeAudit('org.member.role_change', {
      orgId,
      uid,
      actor: input.actor,
      fromRole: before.role,
      toRole: after.role,
    });
    return { before, after };
  }

  /** 移除：物理删行。删完下一个 `resolveAccess` 就查不到 → fail-closed，无需任何额外失效动作。 */
  async remove(input: OrgMemberRemoveInput): Promise<OrgMemberRecord> {
    const orgId = requireOrgId(input.orgId);
    const uid = requireUid(input.uid);
    const before = await this.store.findOne(orgId, uid);
    if (before === null) {
      throw new OrgMembersError('MEMBER_NOT_FOUND', '成员不存在', { orgId, uid });
    }
    if (before.role === 'owner') await this.assertNotLastOwner(orgId, uid, '移除');
    const removed = await this.store.delete(orgId, uid);
    if (removed === null) {
      throw new OrgMembersError('MEMBER_NOT_FOUND', '成员不存在（或被并发移除）', { orgId, uid });
    }
    await this.writeAudit('org.member.remove', { orgId, uid, actor: input.actor, fromRole: before.role });
    return removed;
  }

  private async assertNotLastOwner(orgId: string, uid: string, verb: string): Promise<void> {
    const owners = await this.store.countOwners(orgId);
    if (owners <= 1) {
      throw new OrgMembersError('LAST_OWNER', `不能${verb}组织里最后一个 owner`, {
        orgId,
        uid,
        owners,
        hint: '先把另一位成员提为 owner，再执行本操作',
      });
    }
  }

  /** 审计是**业务成功之后**的一件事：写失败只观测，不回滚、不伪装成功。 */
  private async writeAudit(
    action: string,
    params: {
      orgId: string;
      uid: string;
      actor: string;
      fromRole?: OrgMemberRole;
      toRole?: OrgMemberRole;
    },
  ): Promise<void> {
    if (this.audit === undefined) return;
    const actor = typeof params.actor === 'string' ? params.actor.trim() : '';
    const event: AuditEventInput = {
      ...(actor === '' ? {} : { actor }),
      scope: 'platform',
      action,
      /**
       * B35-I05 口径（`AuditEventInput.orgId`）：`audit_events.org_id` **只认入参显式给的值**，
       * 服务端不从 `payload` 反推。所以目标组织必须写在这一层，否则成员变更的审计行
       * `org_id` 恒为 `NULL`，"按组织查成员变更"永远查不到。
       * 注意 `scope: 'platform'` 与组织维度是两件事（平台作用域 ≠ 无组织归属），别混。
       */
      orgId: params.orgId,
      resourceType: 'org_member',
      resourceId: `${params.orgId}/${params.uid}`,
      status: 'success',
      // `payload.orgId` 保留：JSONB 侧可查、也能和老读法（只读 payload）兼容，与顶层不互斥
      payload: {
        orgId: params.orgId,
        targetUid: params.uid,
        ...(params.fromRole === undefined ? {} : { fromRole: params.fromRole }),
        ...(params.toRole === undefined ? {} : { toRole: params.toRole }),
      },
    };
    try {
      await this.audit(event);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      try {
        this.onAuditError?.(err, event);
      } catch {
        // 观测自己炸了不能拖垮业务
      }
    }
  }
}

/**
 * 一行装配出口（**供 B35-I11 接 DI 用**，本条自己不用它接 Nest）：
 * `runtime.orgMembersService = createOrgMembersService({ pool, audit })`。
 * 传 `pool` 而不是 `store`，是为了让 I11 不必知道 `PgOrgMembersStore` 的存在；测试若要换假存储，
 * 直接 `new OrgMembersService({ store: 假 store })` 即可（本文件的单测就是这么做的）。
 */
export function createOrgMembersService(options: {
  pool: PgPoolLike;
  audit?: OrgMembersAuditPort;
  onAuditError?: (error: Error, input: AuditEventInput) => void;
}): OrgMembersService {
  return new OrgMembersService({
    store: new PgOrgMembersStore(options.pool),
    ...(options.audit === undefined ? {} : { audit: options.audit }),
    ...(options.onAuditError === undefined ? {} : { onAuditError: options.onAuditError }),
  });
}

/**
 * 别名（供 I11 接线时按 `ORG_MEMBERS_SERVICE` 槽位的语义取名）：同一个类，不是子类、不复制逻辑。
 * `new MembersService({ store, audit })` ≡ `new OrgMembersService({ store, audit })`。
 */
export { OrgMembersService as MembersService };
