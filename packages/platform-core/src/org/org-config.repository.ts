/**
 * B29-I20 · org_config 仓储（v2 §3.4）：组织的配置读写，供 I14（uid→org 反查）、I21（GET/PUT 端点）、
 * I27（预设合成器）、I39（`org.members` 工具）消费。
 *
 * DDL 由 I-19 提供（`org/migrations/001_org_config.sql`），本 issue 不改 DDL。口径要点：
 * - `members` 是 **JSONB 数组**，元素 `{uid, role}`；写入口做元素级校验（DDL 只能保证「是数组」——
 *   PG 的 CHECK 里写不了子查询，元素级脏数据必须在这里拦）。
 * - `subscriptions` / `schedules` 是 `TEXT[]`，纯字符串枚举/引用，写入口去重、拒空串。
 * - `parent_org_id` 无外键（门户侧是外部权威源，允许「子先到、父后到」）；**环检测放这里**：
 *   `wouldCreateCycle` 用递归 CTE 走祖先链，拦 A→B→A 这类多级环（DDL 只拦一级自环）。
 */

import { toIso } from '../common/time.js';
import type { PgPoolLike } from '../session/session-binding.js';

/** 成员角色：与 `org_membership.role`（`owner|admin|member`）同一套，避免两张表各说一套。 */
export const ORG_MEMBER_ROLES = ['owner', 'admin', 'member'] as const;
export type OrgMemberRole = (typeof ORG_MEMBER_ROLES)[number];

export function isOrgMemberRole(value: unknown): value is OrgMemberRole {
  return typeof value === 'string' && (ORG_MEMBER_ROLES as readonly string[]).includes(value);
}

export interface OrgMember {
  uid: string;
  role: OrgMemberRole;
}

export interface OrgConfig {
  orgId: string;
  name: string;
  parentOrgId: string | null;
  responsibilities: string;
  members: OrgMember[];
  subscriptions: string[];
  schedules: string[];
  createdAt: string;
  updatedAt: string;
}

export interface OrgConfigUpsertInput {
  orgId: string;
  name: string;
  parentOrgId?: string | null;
  responsibilities?: string;
  members?: readonly OrgMember[];
  subscriptions?: readonly string[];
  schedules?: readonly string[];
}

/** 局部更新：只带要改的字段（`parentOrgId: null` 表示「挂到根」，与「不改」区分开）。 */
export interface OrgConfigPatch {
  name?: string;
  parentOrgId?: string | null;
  responsibilities?: string;
  members?: readonly OrgMember[];
  subscriptions?: readonly string[];
  schedules?: readonly string[];
}

export const ORG_CONFIG_REPOSITORY = 'ORG_CONFIG_REPOSITORY';

const COLUMNS =
  'org_id, name, parent_org_id, responsibilities, members, subscriptions, schedules, created_at, updated_at';

/** 祖先链最多走这么多层，防「库里已有环」把递归 CTE 拖死。 */
const MAX_ANCESTOR_DEPTH = 64;

function normalizeMembers(members: readonly OrgMember[]): OrgMember[] {
  if (!Array.isArray(members)) throw new Error('org_config：members 必须是数组');
  const seen = new Set<string>();
  return members.map((member, index) => {
    if (typeof member !== 'object' || member === null) {
      throw new Error(`org_config：members[${index}] 必须是对象`);
    }
    const { uid, role } = member as { uid?: unknown; role?: unknown };
    if (typeof uid !== 'string' || uid === '') {
      throw new Error(`org_config：members[${index}].uid 不能为空`);
    }
    if (!isOrgMemberRole(role)) {
      throw new Error(`org_config：members[${index}].role 非法（${String(role)}）`);
    }
    if (seen.has(uid)) throw new Error(`org_config：members 里 uid 重复（${uid}）`);
    seen.add(uid);
    return { uid, role };
  });
}

function normalizeStringArray(values: readonly string[], field: string): string[] {
  if (!Array.isArray(values)) throw new Error(`org_config：${field} 必须是数组`);
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string' || value === '') {
      throw new Error(`org_config：${field} 里有空值/非字符串`);
    }
    if (!out.includes(value)) out.push(value);
  }
  return out;
}

function requireNonEmpty(value: unknown, label: string): string {
  if (typeof value !== 'string' || value === '') {
    throw new Error(`org_config：${label} 不能为空`);
  }
  return value;
}

function mapRow(row: Record<string, unknown> | undefined): OrgConfig {
  if (row === undefined) throw new Error('org_config 查询返回空行');
  const rawMembers = row.members;
  if (!Array.isArray(rawMembers)) throw new Error('org_config.members 不是数组（DB CHECK 漏了？）');
  const members = normalizeMembers(rawMembers as OrgMember[]);
  return {
    orgId: String(row.org_id),
    name: String(row.name),
    parentOrgId: row.parent_org_id === null || row.parent_org_id === undefined ? null : String(row.parent_org_id),
    responsibilities: String(row.responsibilities ?? ''),
    members,
    subscriptions: (row.subscriptions as string[] | null) ?? [],
    schedules: (row.schedules as string[] | null) ?? [],
    createdAt: toIso(row.created_at, 'org_config.created_at'),
    updatedAt: toIso(row.updated_at, 'org_config.updated_at'),
  };
}

export class OrgConfigRepository {
  constructor(private readonly pool: PgPoolLike) {}

  async get(orgId: string): Promise<OrgConfig | null> {
    requireNonEmpty(orgId, 'orgId');
    const { rows } = await this.pool.query(
      `SELECT ${COLUMNS} FROM org_config WHERE org_id = $1`,
      [orgId],
    );
    return rows.length === 0 ? null : mapRow(rows[0]);
  }

  /**
   * 全量写（`PUT /v1/orgs/:id/config` 的落点）：不存在则插入，存在则整行覆盖（含空数组）。
   * 语义就是「这份配置就是该 org 的当前状态」，不做的字段用缺省值而不是「保持旧值」。
   */
  async upsert(input: OrgConfigUpsertInput): Promise<OrgConfig> {
    const orgId = requireNonEmpty(input.orgId, 'orgId');
    const name = requireNonEmpty(input.name, 'name');
    const parentOrgId = input.parentOrgId ?? null;
    if (parentOrgId !== null) {
      requireNonEmpty(parentOrgId, 'parentOrgId');
      if (parentOrgId === orgId) throw new Error(`org_config：parentOrgId 不能指向自己（${orgId}）`);
      await this.assertNoCycle(orgId, parentOrgId);
    }
    const responsibilities = input.responsibilities ?? '';
    const members = normalizeMembers(input.members ?? []);
    const subscriptions = normalizeStringArray(input.subscriptions ?? [], 'subscriptions');
    const schedules = normalizeStringArray(input.schedules ?? [], 'schedules');

    const { rows } = await this.pool.query(
      `INSERT INTO org_config (org_id, name, parent_org_id, responsibilities, members, subscriptions, schedules, updated_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::text[], $7::text[], now())
       ON CONFLICT (org_id) DO UPDATE
         SET name = EXCLUDED.name,
             parent_org_id = EXCLUDED.parent_org_id,
             responsibilities = EXCLUDED.responsibilities,
             members = EXCLUDED.members,
             subscriptions = EXCLUDED.subscriptions,
             schedules = EXCLUDED.schedules,
             updated_at = now()
       RETURNING ${COLUMNS}`,
      [
        orgId,
        name,
        parentOrgId,
        responsibilities,
        JSON.stringify(members),
        subscriptions,
        schedules,
      ],
    );
    return mapRow(rows[0]);
  }

  /**
   * 局部更新：只改传了的字段（`parentOrgId: null` 是「挂到根」，与「没传」不同）。
   * 行不存在直接抛错——PUT 才是创建路径，PATCH 不隐式建组织。
   */
  async update(orgId: string, patch: OrgConfigPatch): Promise<OrgConfig> {
    requireNonEmpty(orgId, 'orgId');
    const sets: string[] = [];
    const params: unknown[] = [orgId];

    if (patch.name !== undefined) {
      params.push(requireNonEmpty(patch.name, 'name'));
      sets.push(`name = $${params.length}`);
    }
    if (patch.parentOrgId !== undefined) {
      if (patch.parentOrgId !== null) {
        requireNonEmpty(patch.parentOrgId, 'parentOrgId');
        if (patch.parentOrgId === orgId) {
          throw new Error(`org_config：parentOrgId 不能指向自己（${orgId}）`);
        }
        await this.assertNoCycle(orgId, patch.parentOrgId);
      }
      params.push(patch.parentOrgId);
      sets.push(`parent_org_id = $${params.length}`);
    }
    if (patch.responsibilities !== undefined) {
      params.push(patch.responsibilities);
      sets.push(`responsibilities = $${params.length}`);
    }
    if (patch.members !== undefined) {
      params.push(JSON.stringify(normalizeMembers(patch.members)));
      sets.push(`members = $${params.length}::jsonb`);
    }
    if (patch.subscriptions !== undefined) {
      params.push(normalizeStringArray(patch.subscriptions, 'subscriptions'));
      sets.push(`subscriptions = $${params.length}::text[]`);
    }
    if (patch.schedules !== undefined) {
      params.push(normalizeStringArray(patch.schedules, 'schedules'));
      sets.push(`schedules = $${params.length}::text[]`);
    }
    if (sets.length === 0) throw new Error('org_config.update：patch 里没有任何字段');

    sets.push('updated_at = now()');
    const { rows } = await this.pool.query(
      `UPDATE org_config SET ${sets.join(', ')} WHERE org_id = $1 RETURNING ${COLUMNS}`,
      params,
    );
    if (rows.length === 0) throw new Error(`org_config.update：org 不存在 ${orgId}`);
    return mapRow(rows[0]);
  }

  /** 直接子组织（`idx_org_config_parent` 命中）。 */
  async listChildren(parentOrgId: string, options: { limit?: number } = {}): Promise<OrgConfig[]> {
    requireNonEmpty(parentOrgId, 'parentOrgId');
    const limit = options.limit ?? 100;
    if (!Number.isInteger(limit) || limit <= 0) throw new Error('org_config：limit 非法');
    const { rows } = await this.pool.query(
      `SELECT ${COLUMNS} FROM org_config WHERE parent_org_id = $1
        ORDER BY org_id LIMIT $2`,
      [parentOrgId, limit],
    );
    return rows.map((row) => mapRow(row));
  }

  async list(options: { limit?: number } = {}): Promise<OrgConfig[]> {
    const limit = options.limit ?? 500;
    if (!Number.isInteger(limit) || limit <= 0) throw new Error('org_config：limit 非法');
    const { rows } = await this.pool.query(
      `SELECT ${COLUMNS} FROM org_config ORDER BY org_id LIMIT $1`,
      [limit],
    );
    return rows.map((row) => mapRow(row));
  }

  /**
   * uid → org 反查（I14 换令牌时用）：`members @> '[{"uid":"…"}]'` 走 GIN `jsonb_path_ops`。
   * 一个用户可能属于多个组织，所以返回数组；调用方按自己的口径取第一个或要求显式指定。
   */
  async findByMemberUid(uid: string, options: { limit?: number } = {}): Promise<OrgConfig[]> {
    requireNonEmpty(uid, 'uid');
    const limit = options.limit ?? 50;
    if (!Number.isInteger(limit) || limit <= 0) throw new Error('org_config：limit 非法');
    const { rows } = await this.pool.query(
      `SELECT ${COLUMNS} FROM org_config
        WHERE members @> $1::jsonb
        ORDER BY org_id LIMIT $2`,
      [JSON.stringify([{ uid }]), limit],
    );
    return rows.map((row) => mapRow(row));
  }

  /**
   * 环检测：把 `parentOrgId` 挂到 `orgId` 下会不会成环——即 `parentOrgId` 的祖先链里有没有 `orgId`。
   * 用一条递归 CTE 走完，不按层查库；`MAX_ANCESTOR_DEPTH` 兜住「库里已有环」的坏数据。
   */
  async wouldCreateCycle(orgId: string, parentOrgId: string): Promise<boolean> {
    requireNonEmpty(orgId, 'orgId');
    requireNonEmpty(parentOrgId, 'parentOrgId');
    if (orgId === parentOrgId) return true;
    const { rows } = await this.pool.query(
      `WITH RECURSIVE up(org_id, parent_org_id, depth) AS (
         SELECT org_id, parent_org_id, 1 FROM org_config WHERE org_id = $1
         UNION ALL
         SELECT c.org_id, c.parent_org_id, up.depth + 1
           FROM org_config c JOIN up ON c.org_id = up.parent_org_id
          WHERE up.depth < $3
       )
       SELECT 1 AS hit FROM up WHERE org_id = $2 LIMIT 1`,
      [parentOrgId, orgId, MAX_ANCESTOR_DEPTH],
    );
    return rows.length > 0;
  }

  private async assertNoCycle(orgId: string, parentOrgId: string): Promise<void> {
    if (await this.wouldCreateCycle(orgId, parentOrgId)) {
      throw new Error(`org_config：parentOrgId 会形成环（${orgId} → ${parentOrgId} → … → ${orgId}）`);
    }
  }
}
