/**
 * 序4 · DP-4 会话归属真相源：状态机 + DP-2 sessionId 校验 + session_binding 仓储。
 *
 * 归属口径（B29 I-02 起）：**所有者是三元组**（principal_type, principal_id, executor_id），
 * 不是调用者。`user_id` 降级为 legacy 列（仍 NOT NULL，本批不改 DDL）：user 主体时它恒等于
 * principal_id；agent/service/system 主体时它承载「会话归属的人类用户」，没有就由调用方显式给
 * 哨兵值，**不允许静默猜**（见 upsert 的 legacyUserId 规则）。
 *
 * 接线现状（旧注已过时，按这几行读）：
 * - **写侧已接线**：`SessionService.open` 成功后调 `writeBinding(...)` → 本仓储 upsert（best-effort，
 *   失败只落审计、不阻断 open）；挂起/终止走 `transition`。但调用点目前仍只传旧口径 `userId`
 *   （见 `upsert` 的 `userId` 兼容入参），三元组真正落全要等调用点补参。
 * - **读侧已接线**：`C7Authorizer` 以 `@Optional() SESSION_BINDING_REPO` 注入，进程内句柄未命中时
 *   回退查 PG 绑定（跨重启 / 跨进程），仍是严格 fail-closed。注意 C7 目前把 viewer 主体硬写成
 *   `{type:'user', id:userId}`，改成读三元组归 E7（C7）那条线，本文件不动它。
 * - NATS KV 投影器（CAS 仅更大版本）+ 重启 PG 重建复验同在后续接线批次。
 */

import { toIso } from '../common/time.js';
import type { PrincipalType } from '@dsh/shared';

/** DP-4 会话状态机取值。 */
export const SESSION_STATES = ['creating', 'active', 'suspended', 'terminated', 'expired'] as const;
export type SessionState = (typeof SESSION_STATES)[number];

/**
 * 允许的状态迁移（DP-4：creating→active→suspended→terminated/expired）。
 * terminated / expired 为终态，无出边；suspended→active 为恢复（resume）。
 */
const ALLOWED_TRANSITIONS: Readonly<Record<SessionState, readonly SessionState[]>> = {
  creating: ['active'],
  active: ['suspended', 'terminated', 'expired'],
  suspended: ['active', 'terminated', 'expired'],
  terminated: [],
  expired: [],
};

export function isSessionState(value: unknown): value is SessionState {
  return typeof value === 'string' && (SESSION_STATES as readonly string[]).includes(value);
}

export function canTransition(from: SessionState, to: SessionState): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

/**
 * C7 可授权状态：非终态（creating/active/suspended）可被 C7 读取；
 * terminated/expired 视为会话已结束 → 不可访问（fail-closed，归 404）。
 */
export function isAuthorizableState(state: SessionState): boolean {
  return state === 'creating' || state === 'active' || state === 'suspended';
}

/**
 * 主体类型：与 `shared/events/types.ts` 的 `PrincipalType` 同源（不另立枚举），
 * 与 DB `chk_session_binding_principal_type` 的取值集合逐一对应。
 */
export const PRINCIPAL_TYPES: readonly PrincipalType[] = ['user', 'agent', 'service', 'system'];

export function isPrincipalType(value: unknown): value is PrincipalType {
  return typeof value === 'string' && (PRINCIPAL_TYPES as readonly string[]).includes(value);
}

/**
 * executor_id 枚举（R1 §5.6 + B29 登记项 `butler:<org>`）：
 *   local | pc:<device_id> | pod:<pod_uid> | butler:<org>
 * 必须是**逻辑 id**：`pod:<pod_uid>` 用 Pod UID 而不是 Pod 名（Pod 名重启即失忆），
 * `butler:<org>` 用组织标识而不是实例名。大小写敏感（`Local` 不是 `local`）。
 */
export const EXECUTOR_ID_RE = /^(local|(pc|pod|butler):[A-Za-z0-9][A-Za-z0-9._:-]*)$/;

export function isExecutorId(value: unknown): value is string {
  return typeof value === 'string' && EXECUTOR_ID_RE.test(value);
}

/** 缺省执行器：历史行与「本进程/本机」语义都是 local。 */
export const DEFAULT_EXECUTOR_ID = 'local';
/** 缺省工作区：哨兵值，表示尚未绑定工作区卷/目录（与 I-01 回填口径一致）。 */
export const DEFAULT_HOME_ID = 'legacy';

/**
 * DI 注入 token：PG 支撑的 SessionBindingRepository。
 * 未配置 DSH__SESSION__PG__URL 时 provider 返回 undefined（休眠），消费方以 @Optional() 注入，
 * 此时 C7Authorizer 保持「仅进程内句柄」的现有 fail-closed 行为，不改变任何契约。
 */
export const SESSION_BINDING_REPO = 'SESSION_BINDING_REPO';

/**
 * DP-2：sessionId 规范为不含点号的单 token——无空白、无 `.` `*` `>`（NATS subject 通配/分隔符）。
 * 生成时校验；DB 层另有 CHECK 兜底（见 migrations/schema.ts）。
 */
const SESSION_ID_RE = /^[A-Za-z0-9_-]+$/;

export type SessionIdValidation = { ok: true } | { ok: false; reason: 'empty' | 'not-single-token' };

export function validateSessionId(sessionId: string): SessionIdValidation {
  if (typeof sessionId !== 'string' || sessionId === '') return { ok: false, reason: 'empty' };
  if (!SESSION_ID_RE.test(sessionId)) return { ok: false, reason: 'not-single-token' };
  return { ok: true };
}

export interface SessionBinding {
  sessionId: string;
  orgId: string;
  /**
   * legacy 列 `user_id`（DDL 仍 NOT NULL）：user 主体时恒等于 principalId；
   * 其它主体时是归属人类用户，无则由写入方给哨兵。C7 现按它判「有没有可信用户主体」。
   */
  userId: string;
  principalType: PrincipalType;
  principalId: string;
  executorId: string;
  homeId: string;
  state: SessionState;
  /** 单调递增整数；投影器写 NATS KV 时做 CAS（仅更大版本覆盖）。 */
  sourceVersion: number;
  /** 最近一次投影到 NATS KV 的时刻；未投影为 null。 */
  projectedAt: string | null;
  /** B32-I15：会话内末序号（存储位置序号，从 0 起；未登记过事件为 0）。 */
  lastSeq: number;
  /** B32-I15：绑定预设的版本快照；未绑定预设为 null。 */
  presetVersion: number | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * B32-I15 平台侧会话登记视图（列表/详情出参形状）。
 * 刻意不含正文 / 消息体 / patch 片段：登记接口只回归属与状态台账。
 */
export interface SessionRegistryEntry {
  sessionId: string;
  orgId: string;
  principalType: PrincipalType;
  principalId: string;
  executorId: string;
  homeId: string;
  state: SessionState;
  lastSeq: number;
  presetVersion: number | null;
  sourceVersion: number;
  createdAt: string;
  updatedAt: string;
}

/** 智能体状态（与 identity/identity.repository.ts 的 AgentStatus 同值集；只读镜像，不反向依赖 identity 包）。 */
export const AGENT_ACTIVE_STATUSES = ['active', 'suspended', 'retired'] as const;
export type AgentActiveStatus = (typeof AGENT_ACTIVE_STATUSES)[number];

/** 非 active 即视为不可续接：suspended（停用）/ retired（退役）都拒绝。 */
export function isAgentActive(status: AgentActiveStatus | null): boolean {
  return status === 'active';
}

/** 最小 PG 池接口（对齐 fourlib/pg-pool 的 PgPoolLike，便于测试注入 fake pool）。 */
export interface PgPoolLike {
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

/** 带 end() 的连接池（迁移脚本 / 运行期池用）。 */
export interface PgPoolWithEnd extends PgPoolLike {
  end(): Promise<void>;
}

/**
 * 惰性加载 `pg` 创建连接池（`pg` 为可选运行期依赖，未启用 session PG 时不加载）。
 * 连接串来自环境变量 DSH__SESSION__PG__URL，不写死。镜像 fourlib/pg-pool 的实现口径。
 */
export function createSessionPgPool(connectionString: string, poolMax: number): PgPoolWithEnd {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const pg = require('pg') as { Pool: new (opts: Record<string, unknown>) => PgPoolWithEnd };
  return new pg.Pool({ connectionString, max: poolMax });
}

/** 读写列清单：与 `idx_session_binding_principal (principal_type, principal_id, executor_id)` 同序。 */
const BINDING_COLUMNS =
  'session_id, org_id, user_id, principal_type, principal_id, executor_id, home_id, ' +
  'state, source_version, projected_at, last_seq, preset_version, created_at, updated_at';

/**
 * upsert 入参（三元组必填，执行器/工作区有缺省）。
 * `legacyUserId` 只在**非 user 主体**时才需要：user 主体缺省 = principalId。
 *
 * 兼容入参 `userId`：现存调用点（`SessionService.writeBinding`）只认 userId，语义就是 user 主体。
 * 传了 `userId` 就等价于 `{principalType:'user', principalId:userId, legacyUserId:userId}`；
 * 它与三元组**互斥**（同时传=调用方没想清楚，直接抛错）。给 I-05/I-06 与接线批次改成三元组后删掉。
 */
export interface SessionBindingUpsertInput {
  sessionId: string;
  orgId: string;
  principalType?: PrincipalType;
  principalId?: string;
  /** executor_id；缺省 local。必须过 EXECUTOR_ID_RE。 */
  executorId?: string;
  /** home_id；缺省 legacy（哨兵，表示未绑定工作区）。 */
  homeId?: string;
  /** legacy user_id；非 user 主体必填，user 主体缺省 = principalId。 */
  legacyUserId?: string;
  /** @deprecated 旧口径入参（等价 user 主体）；与 principalType/principalId 互斥。 */
  userId?: string;
  state?: SessionState;
}

function mapRow(row: Record<string, unknown> | undefined): SessionBinding {
  if (row === undefined) throw new Error('session_binding 查询返回空行');
  const state = row.state;
  if (!isSessionState(state)) throw new Error(`session_binding 状态非法：${String(state)}`);
  const principalType = row.principal_type;
  if (!isPrincipalType(principalType)) {
    throw new Error(`session_binding 主体类型非法：${String(principalType)}`);
  }
  const principalId = String(row.principal_id);
  if (principalId === '') throw new Error('session_binding 主体标识为空（DB CHECK 漏了？）');
  return {
    sessionId: String(row.session_id),
    orgId: String(row.org_id),
    userId: String(row.user_id),
    principalType,
    principalId,
    executorId: String(row.executor_id),
    homeId: String(row.home_id),
    state,
    sourceVersion: Number(row.source_version),
    projectedAt:
      row.projected_at === null || row.projected_at === undefined ? null : String(row.projected_at),
    lastSeq: row.last_seq === null || row.last_seq === undefined ? 0 : Number(row.last_seq),
    presetVersion:
      row.preset_version === null || row.preset_version === undefined
        ? null
        : Number(row.preset_version),
    createdAt: toIso(row.created_at, 'session_binding.created_at'),
    updatedAt: toIso(row.updated_at, 'session_binding.updated_at'),
  };
}

/** 校验并归一 upsert 入参（触库前全部做完，非法一律不发查询）。 */
function normalizeUpsert(input: SessionBindingUpsertInput): {
  sessionId: string;
  orgId: string;
  userId: string;
  principalType: PrincipalType;
  principalId: string;
  executorId: string;
  homeId: string;
  state: SessionState;
} {
  const idCheck = validateSessionId(input.sessionId);
  if (!idCheck.ok) {
    throw new Error(`session_binding.upsert 非法 sessionId（${idCheck.reason}）：${input.sessionId}`);
  }
  if (typeof input.orgId !== 'string' || input.orgId === '') {
    throw new Error('session_binding.upsert 失败：orgId 不能为空');
  }

  // 旧口径 userId 与三元组互斥：同时给 = 调用方没想清楚（哪个才是所有者？），直接拒。
  const hasTriple = input.principalType !== undefined || input.principalId !== undefined;
  const legacyOnly = input.userId !== undefined;
  if (legacyOnly && hasTriple) {
    throw new Error(
      'session_binding.upsert 失败：userId（旧口径）与 principalType/principalId 不能同时给',
    );
  }
  let principalType = input.principalType;
  let principalId = input.principalId;
  let legacyUserId = input.legacyUserId;
  if (legacyOnly) {
    if (input.userId === '') {
      throw new Error('session_binding.upsert 失败：userId 不能为空（user_id 列 NOT NULL）');
    }
    principalType = 'user';
    principalId = input.userId;
    legacyUserId = input.userId;
  }
  if (principalType === undefined || principalId === undefined) {
    throw new Error(
      'session_binding.upsert 失败：principalType 与 principalId 必须同时给（或走旧口径 userId）',
    );
  }
  if (!isPrincipalType(principalType)) {
    throw new Error(`session_binding.upsert 失败：principalType 非法（${String(principalType)}）`);
  }
  if (typeof principalId !== 'string' || principalId === '') {
    throw new Error('session_binding.upsert 失败：principalId 不能为空');
  }

  const executorId = input.executorId ?? DEFAULT_EXECUTOR_ID;
  if (!isExecutorId(executorId)) {
    throw new Error(`session_binding.upsert 失败：executorId 非法（${executorId}）`);
  }

  let userId: string;
  if (legacyUserId !== undefined) {
    if (legacyUserId === '') {
      throw new Error('session_binding.upsert 失败：legacyUserId 不能是空串（要不就别传）');
    }
    userId = legacyUserId;
  } else if (principalType === 'user') {
    // user 主体：legacy 列与主体标识同值，避免两处打架。
    userId = principalId;
  } else {
    // 非 user 主体：user_id 仍 NOT NULL，猜一个值等于往鉴权链里灌脏数据。
    throw new Error(
      `session_binding.upsert 失败：${principalType} 主体必须显式给 legacyUserId（user_id 列仍 NOT NULL，本批不改 DDL）`,
    );
  }

  const homeId = input.homeId ?? DEFAULT_HOME_ID;
  if (homeId === '') throw new Error('session_binding.upsert 失败：homeId 不能是空串（要不就别传）');

  return {
    sessionId: input.sessionId,
    orgId: input.orgId,
    userId,
    principalType,
    principalId,
    executorId,
    homeId,
    state: input.state ?? 'creating',
  };
}

/**
 * session_binding 仓储（platform-core 独占写，DP-4）。
 * 仅做 PG 读写 + 状态机/版本/归属守卫；NATS KV 投影（CAS 仅更大版本）由独立投影器承担（接线批次）。
 */
export class SessionBindingRepository {
  constructor(private readonly pool: PgPoolLike) {}

  /**
   * 幂等 upsert：不存在则插入（source_version=1）；存在则**同一主体**刷新（source_version+1）。
   *
   * 主体不可改：`ON CONFLICT` 的 UPDATE 带 `WHERE principal_type/principal_id 相同`，
   * 主体不一致时命中 0 行并抛错——换个所有者就是新会话，不许悄悄改归属（否则 C7 会按新主体
   * 放行一个老会话）。`executor_id`/`home_id` 允许随之迁移（resume 到另一台设备/工作区）。
   */
  async upsert(input: SessionBindingUpsertInput): Promise<SessionBinding> {
    const v = normalizeUpsert(input);
    const sql = `
      INSERT INTO session_binding
        (session_id, org_id, user_id, principal_type, principal_id, executor_id, home_id, state, source_version, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, now())
      ON CONFLICT (session_id) DO UPDATE
        SET org_id = EXCLUDED.org_id,
            user_id = EXCLUDED.user_id,
            executor_id = EXCLUDED.executor_id,
            home_id = EXCLUDED.home_id,
            state = EXCLUDED.state,
            source_version = session_binding.source_version + 1,
            updated_at = now()
        WHERE session_binding.principal_type = EXCLUDED.principal_type
          AND session_binding.principal_id = EXCLUDED.principal_id
      RETURNING ${BINDING_COLUMNS}`;
    const { rows } = await this.pool.query(sql, [
      v.sessionId,
      v.orgId,
      v.userId,
      v.principalType,
      v.principalId,
      v.executorId,
      v.homeId,
      v.state,
    ]);
    if (rows.length === 0) {
      throw new Error(
        `session_binding.upsert 归属冲突：${v.sessionId} 已属于其它主体（${v.principalType}:${v.principalId}）`,
      );
    }
    return mapRow(rows[0]);
  }

  async get(sessionId: string): Promise<SessionBinding | null> {
    const { rows } = await this.pool.query(
      `SELECT ${BINDING_COLUMNS} FROM session_binding WHERE session_id = $1`,
      [sessionId],
    );
    return rows.length === 0 ? null : mapRow(rows[0]);
  }

  /**
   * 按三元组列出会话（`idx_session_binding_principal` 的前缀命中：type, id[, executor]）。
   * 给「管家的会话列表」「某设备上的会话」这类查询用；按 created_at 倒序，新会话在前。
   */
  async listByPrincipal(
    principalType: PrincipalType,
    principalId: string,
    options: { executorId?: string; limit?: number } = {},
  ): Promise<SessionBinding[]> {
    if (!isPrincipalType(principalType)) {
      throw new Error(`session_binding.listByPrincipal 失败：principalType 非法（${String(principalType)}）`);
    }
    if (typeof principalId !== 'string' || principalId === '') {
      throw new Error('session_binding.listByPrincipal 失败：principalId 不能为空');
    }
    const limit = options.limit ?? 100;
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new Error(`session_binding.listByPrincipal 失败：limit 非法（${String(options.limit)}）`);
    }
    const params: unknown[] = [principalType, principalId];
    let where = 'principal_type = $1 AND principal_id = $2';
    if (options.executorId !== undefined) {
      if (!isExecutorId(options.executorId)) {
        throw new Error(
          `session_binding.listByPrincipal 失败：executorId 非法（${options.executorId}）`,
        );
      }
      params.push(options.executorId);
      where += ` AND executor_id = $${params.length}`;
    }
    params.push(limit);
    const { rows } = await this.pool.query(
      `SELECT ${BINDING_COLUMNS} FROM session_binding
        WHERE ${where}
        ORDER BY created_at DESC, session_id DESC
        LIMIT $${params.length}`,
      params,
    );
    return rows.map((row) => mapRow(row));
  }

  /** 全量列出绑定（重启重建投影用）。按 session_id 排序，结果稳定。 */
  async list(): Promise<SessionBinding[]> {
    const { rows } = await this.pool.query(
      `SELECT ${BINDING_COLUMNS} FROM session_binding ORDER BY session_id`,
    );
    return rows.map((row) => mapRow(row));
  }

  /**
   * B32-I15 登记台账分页查询：按 state 可选过滤，`created_at` 倒序；返回当前页行 + 命中总数。
   * 只回归属台账字段，不读、不返回正文与消息体。
   */
  async listRegistry(options: {
    state?: SessionState;
    limit: number;
    offset: number;
  }): Promise<{ rows: SessionBinding[]; total: number }> {
    if (options.state !== undefined && !isSessionState(options.state)) {
      throw new Error(`session_binding.listRegistry 失败：state 非法（${String(options.state)}）`);
    }
    const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 50;
    const offset = Number.isInteger(options.offset) && options.offset >= 0 ? options.offset : 0;
    const where = options.state === undefined ? '' : 'WHERE state = $1';
    const params: unknown[] = options.state === undefined ? [] : [options.state];
    const { rows: countRows } = await this.pool.query(
      `SELECT COUNT(*)::int AS n FROM session_binding ${where}`,
      params,
    );
    const total = Number(countRows[0]?.n ?? 0);
    const { rows } = await this.pool.query(
      `SELECT ${BINDING_COLUMNS} FROM session_binding
        ${where}
        ORDER BY created_at DESC, session_id DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );
    return { rows: rows.map((row) => mapRow(row)), total };
  }

  /**
   * B32-I15 只读探针：按 agentId 读 `agent_identity.status`（与 identity 仓储同表同列）。
   * 跨表只读 SELECT，不写 identity 表、不改其 DDL；行缺失或状态非法返回 null（调用方按不可用处理）。
   */
  async readAgentStatus(agentId: string): Promise<AgentActiveStatus | null> {
    if (typeof agentId !== 'string' || agentId === '') {
      throw new Error('session_binding.readAgentStatus 失败：agentId 不能为空');
    }
    const { rows } = await this.pool.query(
      'SELECT status FROM agent_identity WHERE agent_id = $1',
      [agentId],
    );
    const status = rows[0]?.status;
    return AGENT_ACTIVE_STATUSES.includes(status as AgentActiveStatus)
      ? (status as AgentActiveStatus)
      : null;
  }

  /**
   * 状态机守卫迁移：非法迁移抛错；条件 UPDATE（WHERE state=当前态）防并发覆盖，
   * 命中 0 行视为并发冲突抛错。成功则 state 更新 + source_version+1。
   */
  async transition(sessionId: string, toState: SessionState): Promise<SessionBinding> {
    const current = await this.get(sessionId);
    if (current === null) {
      throw new Error(`session_binding.transition 失败：会话不存在 ${sessionId}`);
    }
    if (!canTransition(current.state, toState)) {
      throw new Error(`session_binding.transition 非法迁移：${current.state} → ${toState}`);
    }
    const { rows } = await this.pool.query(
      `UPDATE session_binding
         SET state = $3, source_version = source_version + 1, updated_at = now()
       WHERE session_id = $1 AND state = $2
       RETURNING ${BINDING_COLUMNS}`,
      [sessionId, current.state, toState],
    );
    if (rows.length === 0) {
      throw new Error(`session_binding.transition 并发冲突：${sessionId} 状态已被改写`);
    }
    return mapRow(rows[0]);
  }

  /** 投影器回写 projected_at（PG 侧记录最近投影时刻；版本 CAS 比较在 NATS KV 侧）。 */
  async markProjected(sessionId: string, projectedAt: Date = new Date()): Promise<void> {
    await this.pool.query(`UPDATE session_binding SET projected_at = $2 WHERE session_id = $1`, [
      sessionId,
      projectedAt.toISOString(),
    ]);
  }
}
