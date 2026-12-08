/**
 * B29-I10 · identity 仓储（v2 §4.1）：`agent_identity` / `agent_credential` 的 CRUD + 凭据哈希 + 过期。
 *
 * 边界：本文件只做「身份与凭据的持久化与校验」，不含签发（I11 令牌）、不含吊销 epoch（I12）、
 * 不含 HTTP 端点（I14–I16，冻结待 I50）与模块装配（I18）。DDL 由 I-09 提供（`migrations/schema.ts`），
 * 本 issue 不改 DDL。
 *
 * 安全口径：
 * - 凭据明文**只在签发那一刻返回一次**，库里只存 `scrypt` 哈希；任何读路径都不返回 `secret_hash`。
 * - 哈希禁 argon2 / bcrypt：两者都是原生依赖，离线包（ARM64 麒麟、无外网）装不上；`node:crypto` 的
 *   scrypt 是内置的，且参数自描述（存在哈希串里，换参数不影响老凭据校验）。
 * - 校验必须 timing-safe（`timingSafeEqual`），且长度不等时立即返回 false 而不是抛错。
 */

import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { generateUlid, isUlid } from '@dsh/shared';
import { toIso, toIsoOrNull } from '../common/time.js';
import type { PgPoolLike } from '../session/session-binding.js';

const scrypt = promisify(scryptCb) as (
  password: string | Buffer,
  salt: string | Buffer,
  keylen: number,
  options: { N: number; r: number; p: number },
) => Promise<Buffer>;

export const AGENT_STATUSES = ['active', 'suspended', 'retired'] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];

/** agent 归属类别：`member` 普通注册 agent；`butler` 组织管家（B30-I45a，同组织唯一）。 */
export const AGENT_KINDS = ['member', 'butler'] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];

/** 管家类别常量：ensure 查找 / 创建都走它，别在别处散落魔法串。 */
export const BUTLER_AGENT_KIND: AgentKind = 'butler';

export function isAgentKind(value: unknown): value is AgentKind {
  return typeof value === 'string' && (AGENT_KINDS as readonly string[]).includes(value);
}

export const CREDENTIAL_STATUSES = ['active', 'revoked'] as const;
export type CredentialStatus = (typeof CREDENTIAL_STATUSES)[number];

export function isAgentStatus(value: unknown): value is AgentStatus {
  return typeof value === 'string' && (AGENT_STATUSES as readonly string[]).includes(value);
}

export function isCredentialStatus(value: unknown): value is CredentialStatus {
  return typeof value === 'string' && (CREDENTIAL_STATUSES as readonly string[]).includes(value);
}

/** agent 允许的状态迁移：active ⇄ suspended，二者 → retired（终态，退休不可逆）。 */
const AGENT_TRANSITIONS: Readonly<Record<AgentStatus, readonly AgentStatus[]>> = {
  active: ['suspended', 'retired'],
  suspended: ['active', 'retired'],
  retired: [],
};

export function canTransitionAgent(from: AgentStatus, to: AgentStatus): boolean {
  return AGENT_TRANSITIONS[from].includes(to);
}

/**
 * scrypt 参数：N=16384（2^14）、r=8、p=1、keylen=32 —— Node 文档的交互式登录档。
 * 参数写进哈希串，校验按串里的参数算，所以以后调参不会让老凭据失效。
 */
export const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, keylen: 32 } as const;

/** 哈希串格式：`scrypt$<N>$<r>$<p>$<salt-b64url>$<hash-b64url>`。 */
const HASH_SCHEME = 'scrypt';

export function formatSecretHash(
  derived: Buffer,
  salt: Buffer,
  params: { N: number; r: number; p: number },
): string {
  return [
    HASH_SCHEME,
    params.N,
    params.r,
    params.p,
    salt.toString('base64url'),
    derived.toString('base64url'),
  ].join('$');
}

function parseSecretHash(stored: string): {
  params: { N: number; r: number; p: number };
  salt: Buffer;
  hash: Buffer;
} | null {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== HASH_SCHEME) return null;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return null;
  if (N < 2 || r < 1 || p < 1) return null;
  const saltPart = parts[4];
  const hashPart = parts[5];
  if (saltPart === undefined || hashPart === undefined) return null;
  try {
    return {
      params: { N, r, p },
      salt: Buffer.from(saltPart, 'base64url'),
      hash: Buffer.from(hashPart, 'base64url'),
    };
  } catch {
    return null;
  }
}

/** 生成凭据明文（32 字节随机，base64url）。调用方只在签发应答里回给用户一次。 */
export function generateSecret(): string {
  return `dsh_sk_${randomBytes(32).toString('base64url')}`;
}

export async function hashSecret(
  secret: string,
  params: { N: number; r: number; p: number } = SCRYPT_PARAMS,
): Promise<string> {
  if (typeof secret !== 'string' || secret === '') throw new Error('identity.hashSecret：secret 不能为空');
  const salt = randomBytes(16);
  const derived = await scrypt(secret, salt, SCRYPT_PARAMS.keylen, params);
  return formatSecretHash(derived, salt, params);
}

/**
 * 校验明文与哈希串。任何解析失败 / 长度不符 / 算法不符都返回 false（不抛错、不区分原因），
 * 避免把「该凭据存在但 hash 坏了」这类信息泄露给调用方。
 */
export async function verifySecret(secret: string, stored: string | null | undefined): Promise<boolean> {
  if (typeof secret !== 'string' || secret === '') return false;
  if (typeof stored !== 'string' || stored === '') return false;
  const parsed = parseSecretHash(stored);
  if (parsed === null) return false;
  let derived: Buffer;
  try {
    derived = await scrypt(secret, parsed.salt, parsed.hash.length, parsed.params);
  } catch {
    return false;
  }
  if (derived.length !== parsed.hash.length) return false;
  return timingSafeEqual(derived, parsed.hash);
}

export interface AgentIdentity {
  agentId: string;
  orgId: string;
  displayName: string;
  responsibleId: string;
  status: AgentStatus;
  createdAt: string;
  /** 绑定的预设 ID；未绑定为 `null`。B30-I19 最小绑定：1 agent : 0..1 preset，不做组织 / 权限语义。 */
  presetId: string | null;
  /** 归属类别（B30-I45a）：`member` 普通注册 agent；`butler` 组织管家。 */
  agentKind: AgentKind;
  /** 退役时间（B32-I10a 软删除戳）；非 retired 为 `null`。 */
  retiredAt: string | null;
}

/** 对外可见的凭据视图：**不含 secret_hash**。 */
export interface AgentCredential {
  credentialId: string;
  agentId: string;
  status: CredentialStatus;
  expiresAt: string | null;
  createdAt: string;
}

export type CredentialRejection =
  | 'agent-missing'
  | 'agent-not-active'
  | 'no-credential'
  | 'mismatch'
  | 'expired';

export type CredentialVerification =
  | { ok: true; agent: AgentIdentity; credential: AgentCredential }
  | { ok: false; reason: CredentialRejection };

export const IDENTITY_REPOSITORY = 'IDENTITY_REPOSITORY';

const AGENT_COLUMNS = 'agent_id, org_id, display_name, responsible_id, status, preset_id, agent_kind, created_at, retired_at';
const CREDENTIAL_COLUMNS = 'credential_id, agent_id, secret_hash, status, expires_at, created_at';

function mapAgent(row: Record<string, unknown> | undefined): AgentIdentity {
  if (row === undefined) throw new Error('agent_identity 查询返回空行');
  const status = row.status;
  if (!isAgentStatus(status)) throw new Error(`agent_identity 状态非法：${String(status)}`);
  const agentKind = isAgentKind(row.agent_kind) ? row.agent_kind : 'member';
  return {
    agentId: String(row.agent_id),
    orgId: String(row.org_id),
    displayName: String(row.display_name),
    responsibleId: String(row.responsible_id),
    status,
    presetId: row.preset_id === null || row.preset_id === undefined ? null : String(row.preset_id),
    agentKind,
    createdAt: toIso(row.created_at, 'agent_identity.created_at'),
    retiredAt: toIsoOrNull(row.retired_at, 'agent_identity.retired_at'),
  };
}

function mapCredential(row: Record<string, unknown> | undefined): AgentCredential {
  if (row === undefined) throw new Error('agent_credential 查询返回空行');
  const status = row.status;
  if (!isCredentialStatus(status)) throw new Error(`agent_credential 状态非法：${String(status)}`);
  return {
    credentialId: String(row.credential_id),
    agentId: String(row.agent_id),
    status,
    expiresAt: toIsoOrNull(row.expires_at, 'agent_credential.expires_at'),
    createdAt: toIso(row.created_at, 'agent_credential.created_at'),
  };
}

/** 唯一冲突归一（PK / 唯一索引），调用方回 409 而不是 500。 */
export class IdentityConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IdentityConflictError';
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === '23505'
  );
}

function requireDate(value: Date, label: string): string {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new Error(`identity：${label} 必须是合法 Date`);
  }
  return value.toISOString();
}

export class IdentityRepository {
  constructor(private readonly pool: PgPoolLike) {}

  /** 建 agent（`agt_`+ULID）。agentId 默认由仓储生成；显式传入时必须是 `agt_`+ULID。 */
  async createAgent(input: {
    orgId: string;
    displayName: string;
    responsibleId: string;
    agentId?: string;
    presetId?: string | null;
    agentKind?: AgentKind;
  }): Promise<AgentIdentity> {
    if (input.orgId === '') throw new Error('identity.createAgent：orgId 不能为空');
    if (input.displayName === '') throw new Error('identity.createAgent：displayName 不能为空');
    if (input.responsibleId === '') throw new Error('identity.createAgent：responsibleId 不能为空');
    const presetId =
      input.presetId === undefined || input.presetId === null || input.presetId.trim() === ''
        ? null
        : input.presetId.trim();
    const agentKind: AgentKind = input.agentKind ?? 'member';
    let agentId = input.agentId;
    if (agentId === undefined) {
      agentId = `agt_${generateUlid()}`;
    } else if (!agentId.startsWith('agt_') || !isUlid(agentId.slice(4))) {
      throw new Error(`identity.createAgent：agentId 非法（${agentId}）`);
    }
    try {
      const { rows } = await this.pool.query(
        `INSERT INTO agent_identity (agent_id, org_id, display_name, responsible_id, preset_id, agent_kind)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING ${AGENT_COLUMNS}`,
        [agentId, input.orgId, input.displayName, input.responsibleId, presetId, agentKind],
      );
      return mapAgent(rows[0]);
    } catch (error) {
      if (isUniqueViolation(error)) throw new IdentityConflictError(`agent 已存在：${agentId}`);
      throw error;
    }
  }

  /**
   * 按组织 + 类别取未退役 agent（B30-I45a 管家幂等查找）。
   * 部分唯一索引 `uq_agent_identity_org_kind` 保证同组织同 kind 至多一条非 retired；命中返回第一条。
   */
  async findActiveByKind(orgId: string, kind: AgentKind): Promise<AgentIdentity | null> {
    if (orgId === '') throw new Error('identity.findActiveByKind：orgId 不能为空');
    const { rows } = await this.pool.query(
      `SELECT ${AGENT_COLUMNS} FROM agent_identity
        WHERE org_id = $1 AND agent_kind = $2 AND status <> 'retired'
        ORDER BY created_at DESC, agent_id DESC
        LIMIT 1`,
      [orgId, kind],
    );
    return rows.length === 0 ? null : mapAgent(rows[0]);
  }

  async getAgent(agentId: string): Promise<AgentIdentity | null> {
    if (agentId === '') throw new Error('identity.getAgent：agentId 不能为空');
    const { rows } = await this.pool.query(
      `SELECT ${AGENT_COLUMNS} FROM agent_identity WHERE agent_id = $1`,
      [agentId],
    );
    return rows.length === 0 ? null : mapAgent(rows[0]);
  }

  /** 按组织列 agent（`idx_agent_identity_org (org_id, status)` 前缀命中）。 */
  async listAgents(orgId: string, options: { status?: AgentStatus; limit?: number } = {}): Promise<AgentIdentity[]> {
    if (orgId === '') throw new Error('identity.listAgents：orgId 不能为空');
    const limit = options.limit ?? 100;
    if (!Number.isInteger(limit) || limit <= 0) throw new Error('identity.listAgents：limit 非法');
    const params: unknown[] = [orgId];
    let where = 'org_id = $1';
    if (options.status !== undefined) {
      if (!isAgentStatus(options.status)) throw new Error('identity.listAgents：status 非法');
      params.push(options.status);
      where += ` AND status = $${params.length}`;
    }
    params.push(limit);
    const { rows } = await this.pool.query(
      `SELECT ${AGENT_COLUMNS} FROM agent_identity
        WHERE ${where}
        ORDER BY created_at DESC, agent_id DESC
        LIMIT $${params.length}`,
      params,
    );
    return rows.map((row) => mapAgent(row));
  }

  /** B32-I09：全表非退役智能体计数（引导空库判定用；不按组织限定）。 */
  async countActiveAgents(): Promise<number> {
    const { rows } = await this.pool.query(
      `SELECT COUNT(*)::int AS n FROM agent_identity WHERE status <> 'retired'`,
    );
    return Number(rows[0]?.n ?? 0);
  }

  /** 状态迁移：非法迁移在触库前抛错；条件 UPDATE 防并发；retired 为终态。 */
  async setAgentStatus(agentId: string, toStatus: AgentStatus): Promise<AgentIdentity> {
    const current = await this.getAgent(agentId);
    if (current === null) throw new Error(`identity.setAgentStatus：agent 不存在 ${agentId}`);
    if (!isAgentStatus(toStatus)) throw new Error(`identity.setAgentStatus：status 非法（${String(toStatus)}）`);
    if (!canTransitionAgent(current.status, toStatus)) {
      throw new Error(`identity.setAgentStatus 非法迁移：${current.status} → ${toStatus}`);
    }
    const { rows } = await this.pool.query(
      `UPDATE agent_identity SET status = $3,
         retired_at = CASE WHEN $3 = 'retired' THEN now() ELSE retired_at END
       WHERE agent_id = $1 AND status = $2
       RETURNING ${AGENT_COLUMNS}`,
      [agentId, current.status, toStatus],
    );
    if (rows.length === 0) {
      throw new Error(`identity.setAgentStatus 并发冲突：${agentId} 状态已被改写`);
    }
    return mapAgent(rows[0]);
  }

  /**
   * 签发凭据：返回**明文一次** + 凭据视图（不含哈希）。
   * agent 不存在 / 已 retired 一律拒（给已退休的 agent 发凭据是最常见的账号复活事故）。
   */
  async issueCredential(input: {
    agentId: string;
    secret?: string;
    expiresAt?: Date | null;
  }): Promise<{ credential: AgentCredential; secret: string }> {
    if (input.agentId === '') throw new Error('identity.issueCredential：agentId 不能为空');
    const agent = await this.getAgent(input.agentId);
    if (agent === null) throw new Error(`identity.issueCredential：agent 不存在 ${input.agentId}`);
    if (agent.status === 'retired') {
      throw new Error(`identity.issueCredential：agent 已退休，不能签发凭据（${input.agentId}）`);
    }
    const secret = input.secret ?? generateSecret();
    if (secret === '') throw new Error('identity.issueCredential：secret 不能为空');
    const secretHash = await hashSecret(secret);
    const credentialId = `cred_${generateUlid()}`;
    const expiresAt =
      input.expiresAt === undefined || input.expiresAt === null
        ? null
        : requireDate(input.expiresAt, 'expiresAt');
    const { rows } = await this.pool.query(
      `INSERT INTO agent_credential (credential_id, agent_id, secret_hash, expires_at)
       VALUES ($1, $2, $3, $4)
       RETURNING ${CREDENTIAL_COLUMNS}`,
      [credentialId, input.agentId, secretHash, expiresAt],
    );
    return { credential: mapCredential(rows[0]), secret };
  }

  async listCredentials(
    agentId: string,
    options: { includeRevoked?: boolean; limit?: number } = {},
  ): Promise<AgentCredential[]> {
    if (agentId === '') throw new Error('identity.listCredentials：agentId 不能为空');
    const limit = options.limit ?? 100;
    if (!Number.isInteger(limit) || limit <= 0) throw new Error('identity.listCredentials：limit 非法');
    const params: unknown[] = [agentId];
    let where = 'agent_id = $1';
    if (options.includeRevoked !== true) where += " AND status = 'active'";
    params.push(limit);
    const { rows } = await this.pool.query(
      `SELECT ${CREDENTIAL_COLUMNS} FROM agent_credential
        WHERE ${where}
        ORDER BY created_at DESC, credential_id DESC
        LIMIT $${params.length}`,
      params,
    );
    return rows.map((row) => mapCredential(row));
  }

  /** 吊销：条件 UPDATE，已吊销的再吊销视为冲突（幂等调用方应忽略该错误）。 */
  async revokeCredential(credentialId: string): Promise<AgentCredential> {
    if (credentialId === '') throw new Error('identity.revokeCredential：credentialId 不能为空');
    const { rows } = await this.pool.query(
      `UPDATE agent_credential SET status = 'revoked'
        WHERE credential_id = $1 AND status = 'active'
        RETURNING ${CREDENTIAL_COLUMNS}`,
      [credentialId],
    );
    if (rows.length === 0) {
      throw new Error(`identity.revokeCredential：凭据不存在或已吊销 ${credentialId}`);
    }
    return mapCredential(rows[0]);
  }

  /**
   * 校验凭据（服务账号换令牌的唯一入口，I11 消费）：
   * 先按 agent 取 active 凭据逐个 timing-safe 比对（一个 agent 可能有多把），再过过期闸。
   * 任何一步不通过都返回 `{ok:false, reason}`，**不抛错**——鉴权路径上抛错会被上层当 500，等于泄露存在性。
   * reason 只给内部区分用，HTTP 侧必须统一映射成 401（I15 的口径）。
   */
  async verifyCredential(input: {
    agentId: string;
    secret: string;
    now?: Date;
  }): Promise<CredentialVerification> {
    if (input.agentId === '' || input.secret === '') return { ok: false, reason: 'mismatch' };
    const agent = await this.getAgent(input.agentId);
    if (agent === null) return { ok: false, reason: 'agent-missing' };
    if (agent.status !== 'active') return { ok: false, reason: 'agent-not-active' };

    const { rows } = await this.pool.query(
      `SELECT ${CREDENTIAL_COLUMNS} FROM agent_credential
        WHERE agent_id = $1 AND status = 'active'
        ORDER BY created_at DESC`,
      [input.agentId],
    );
    if (rows.length === 0) return { ok: false, reason: 'no-credential' };
    const now = input.now ?? new Date();
    for (const row of rows) {
      const stored = row.secret_hash;
      if (typeof stored !== 'string') continue;
      const matched = await verifySecret(input.secret, stored);
      if (!matched) continue;
      const credential = mapCredential(row);
      if (credential.expiresAt !== null && now.getTime() >= Date.parse(credential.expiresAt)) {
        return { ok: false, reason: 'expired' };
      }
      return { ok: true, agent, credential };
    }
    return { ok: false, reason: 'mismatch' };
  }
}
