/**
 * 序4 · DP-4 会话归属真相源：状态机 + DP-2 sessionId 校验 + session_binding 仓储。
 *
 * 边界（重要）：本文件为「休眠」增量——尚未接入 SessionService.open（写绑定）与
 * C7Authorizer（读绑定）。接入前 C7 仍按现有 fail-closed 行为（无进程内句柄 → 404），
 * 不降低任何契约标准、不绕过任何 fail-closed 守卫。接线 + NATS KV 投影器（CAS 仅更大版本）
 * + 重启 PG 重建复验在序4 接线批次完成（见 14 号报告「序4 后续步骤」）。
 */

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
  userId: string;
  state: SessionState;
  /** 单调递增整数；投影器写 NATS KV 时做 CAS（仅更大版本覆盖）。 */
  sourceVersion: number;
  /** 最近一次投影到 NATS KV 的时刻；未投影为 null。 */
  projectedAt: string | null;
  createdAt: string;
  updatedAt: string;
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

const BINDING_COLUMNS =
  'session_id, org_id, user_id, state, source_version, projected_at, created_at, updated_at';

function mapRow(row: Record<string, unknown> | undefined): SessionBinding {
  if (row === undefined) throw new Error('session_binding 查询返回空行');
  const state = row.state;
  if (!isSessionState(state)) throw new Error(`session_binding 状态非法：${String(state)}`);
  return {
    sessionId: String(row.session_id),
    orgId: String(row.org_id),
    userId: String(row.user_id),
    state,
    sourceVersion: Number(row.source_version),
    projectedAt:
      row.projected_at === null || row.projected_at === undefined ? null : String(row.projected_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/**
 * session_binding 仓储（platform-core 独占写，DP-4）。
 * 仅做 PG 读写 + 状态机/版本守卫；NATS KV 投影（CAS 仅更大版本）由独立投影器承担（接线批次）。
 */
export class SessionBindingRepository {
  constructor(private readonly pool: PgPoolLike) {}

  /** 幂等 upsert：不存在则插入（source_version=1）；存在则更新归属并 source_version+1。 */
  async upsert(input: {
    sessionId: string;
    orgId: string;
    userId: string;
    state?: SessionState;
  }): Promise<SessionBinding> {
    const check = validateSessionId(input.sessionId);
    if (!check.ok) {
      throw new Error(`session_binding.upsert 非法 sessionId（${check.reason}）：${input.sessionId}`);
    }
    if (input.orgId === '' || input.userId === '') {
      throw new Error('session_binding.upsert 失败：orgId / userId 不能为空');
    }
    const state: SessionState = input.state ?? 'creating';
    const sql = `
      INSERT INTO session_binding (session_id, org_id, user_id, state, source_version, updated_at)
      VALUES ($1, $2, $3, $4, 1, now())
      ON CONFLICT (session_id) DO UPDATE
        SET org_id = EXCLUDED.org_id,
            user_id = EXCLUDED.user_id,
            state = EXCLUDED.state,
            source_version = session_binding.source_version + 1,
            updated_at = now()
      RETURNING ${BINDING_COLUMNS}`;
    const { rows } = await this.pool.query(sql, [input.sessionId, input.orgId, input.userId, state]);
    return mapRow(rows[0]);
  }

  async get(sessionId: string): Promise<SessionBinding | null> {
    const { rows } = await this.pool.query(
      `SELECT ${BINDING_COLUMNS} FROM session_binding WHERE session_id = $1`,
      [sessionId],
    );
    return rows.length === 0 ? null : mapRow(rows[0]);
  }

  /** 全量列出绑定（重启重建投影用）。按 session_id 排序，结果稳定。 */
  async list(): Promise<SessionBinding[]> {
    const { rows } = await this.pool.query(
      `SELECT ${BINDING_COLUMNS} FROM session_binding ORDER BY session_id`,
    );
    return rows.map((row) => mapRow(row));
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
