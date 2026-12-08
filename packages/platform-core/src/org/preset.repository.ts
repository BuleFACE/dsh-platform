/**
 * B29-I22 · org 预设仓储（v2 §4.4）：`draft → published → archived`（B32-I11 增补归档态），不做不可变版本链。
 *
 * 模型：`{preset_id, name, org_id(null=平台通用), version, manifest(json), status, published_at, created_at, updated_at}`
 *
 * 三态的含义：
 *   - `draft`：可改 `manifest`，组织内不可见（`list` 默认只回 published）；可物理删除；
 *   - `published`：可被 `GET /v1/presets?orgId=` 读到、被 I27 合成为 `{systemPrompt, model, mcp[]}`；
 *     **内容不可再改**——要改就发新版本：`publish` 时 `version + 1`；
 *   - `archived`：发布后的退役标记（B32-I11），不可改、不可删、不可重复归档；不做不可变版本链。
 *
 * 为什么 published 不让直接改：预设是管家的行为契约。线上预设被悄悄改内容，等于换了管家的人格与工具面，
 * 而配置侧看不出任何版本变化——这是最难复盘的一类事故。改内容请走「改 draft → publish → version+1」。
 *
 * 边界：本文件只做 PG 读写 + 状态守卫 + 名称唯一冲突归一；不含 HTTP 端点（I23）、不含合成器（I27）、
 * 不含模块装配（I28）。未接线前是纯库。
 */

import { toIso } from '../common/time.js';
import { generateUlid } from '@dsh/shared';
import type { PgPoolLike } from '../session/session-binding.js';

/** 预设三态：`draft → published → archived`（B32-I11 增补归档态；不做不可变版本链）。 */
export const PRESET_STATUSES = ['draft', 'published', 'archived'] as const;
export type PresetStatus = (typeof PRESET_STATUSES)[number];

export function isPresetStatus(value: unknown): value is PresetStatus {
  return typeof value === 'string' && (PRESET_STATUSES as readonly string[]).includes(value);
}

/** 只有 draft 能发布；published/archived 已是终点。 */
export function canPublish(from: PresetStatus): boolean {
  return from === 'draft';
}

/** 只有 draft 能改内容。 */
export function canEdit(from: PresetStatus): boolean {
  return from === 'draft';
}

/** 只有 draft 能物理删除（published/archived 必须走归档，不允许直接清掉线上契约）。 */
export function canDelete(from: PresetStatus): boolean {
  return from === 'draft';
}

/** 归档：published → archived；已 archived 再调为幂等（状态不变）。draft 不允许归档。 */
export function canArchive(from: PresetStatus): boolean {
  return from === 'published' || from === 'archived';
}

export interface Preset {
  presetId: string;
  name: string;
  /** null = 平台通用预设（所有组织可见）。 */
  orgId: string | null;
  version: number;
  manifest: Record<string, unknown>;
  status: PresetStatus;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PresetCreateInput {
  name: string;
  orgId?: string | null;
  manifest?: Record<string, unknown>;
}

/**
 * DDL 唯一权威为 `migrations/002_preset.sql`；本常量与其逐字一致，
 * 测试读 .sql 与常量比对形成防漂移闸门。
 */
export const PRESET_DDL = `-- B29-I22 · org 预设表（v2 §4.4）：status 只有 draft/published 两态，不做不可变版本链。
-- 代码侧 PRESET_DDL 常量（../preset.repository.ts）与本文件逐字一致，测试设防漂移闸门。
-- org_id 为 NULL 表示「平台通用预设」（所有组织可见）；同组织内同名唯一（见下方 COALESCE 唯一索引）。
CREATE TABLE IF NOT EXISTS preset (
  preset_id    TEXT PRIMARY KEY,
  name         TEXT NOT NULL CHECK (name <> ''),
  org_id       TEXT,
  version      INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  manifest     JSONB NOT NULL DEFAULT '{}'::jsonb,
  status       TEXT NOT NULL DEFAULT 'draft'
               CHECK (status IN ('draft','published')),
  published_at TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_preset_published_at CHECK (
    (status = 'draft' AND published_at IS NULL) OR (status = 'published' AND published_at IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS idx_preset_org_status ON preset (org_id, status);
-- PG 里 NULL 在唯一索引中互不相等，平台通用预设会重复建；用 COALESCE 把 NULL 折成空串参与唯一性。
CREATE UNIQUE INDEX IF NOT EXISTS uq_preset_org_name ON preset ((COALESCE(org_id, '')), name);
`;

/**
 * B32-I11 · 归档态增量迁移（org/migrations/006_preset_archived.sql）。
 * 002 建表时的行内 status CHECK 由 PG 自动命名为 `preset_status_check`；本迁移扩展枚举，
 * 并放宽 `published_at` 一致性约束：archived 行由 published 降级而来，`published_at` 仍必须有值。
 */
export const PRESET_ARCHIVE_DDL = `-- B32-I11 · 预设第三态 archived（归档）：发布后的退役标记，不做不可变版本链。
-- 002 行内 status CHECK 由 PG 自动命名 preset_status_check；本迁移扩展枚举并放宽 published_at 一致性约束。
ALTER TABLE preset DROP CONSTRAINT IF EXISTS preset_status_check;
ALTER TABLE preset ADD CONSTRAINT preset_status_check CHECK (status IN ('draft','published','archived'));
ALTER TABLE preset DROP CONSTRAINT IF EXISTS chk_preset_published_at;
ALTER TABLE preset ADD CONSTRAINT chk_preset_published_at CHECK (
  (status = 'draft' AND published_at IS NULL)
  OR (status IN ('published','archived') AND published_at IS NOT NULL)
);
`;

const PRESET_COLUMNS =
  'preset_id, name, org_id, version, manifest, status, published_at, created_at, updated_at';

/** 名称唯一冲突：调用方要回 409，不要回 500。 */
export class PresetNameConflictError extends Error {
  constructor(name: string, orgId: string | null) {
    super(`preset 名称冲突：组织 ${orgId ?? '(平台通用)'} 下已存在 ${name}`);
    this.name = 'PresetNameConflictError';
  }
}

function mapRow(row: Record<string, unknown> | undefined): Preset {
  if (row === undefined) throw new Error('preset 查询返回空行');
  if (!isPresetStatus(row.status)) throw new Error(`preset 状态非法：${String(row.status)}`);
  const version = Number(row.version);
  if (!Number.isInteger(version) || version < 1) {
    throw new Error(`preset 版本非法：${String(row.version)}`);
  }
  const manifest = row.manifest;
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('preset manifest 不是对象');
  }
  return {
    presetId: String(row.preset_id),
    name: String(row.name),
    orgId: row.org_id === null || row.org_id === undefined ? null : String(row.org_id),
    version,
    manifest: manifest as Record<string, unknown>,
    status: row.status,
    publishedAt:
      row.published_at === null || row.published_at === undefined ? null : String(row.published_at),
    createdAt: toIso(row.created_at, 'preset.created_at'),
    updatedAt: toIso(row.updated_at, 'preset.updated_at'),
  };
}

function assertManifest(manifest: unknown): void {
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('preset manifest 必须是对象（不含数组/null）');
  }
}

export class PresetRepository {
  constructor(private readonly pool: PgPoolLike) {}

  /** 新建：`preset_id = ps_ + ULID`，起始 draft / version=1。 */
  async create(input: PresetCreateInput): Promise<Preset> {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (name === '') throw new Error('preset.create 失败：name 不能为空');
    const manifest = input.manifest ?? {};
    assertManifest(manifest);
    const presetId = `ps_${generateUlid()}`;
    try {
      const { rows } = await this.pool.query(
        `INSERT INTO preset (preset_id, name, org_id, version, manifest, status)
         VALUES ($1, $2, $3, 1, $4::jsonb, 'draft')
         RETURNING ${PRESET_COLUMNS}`,
        [presetId, name, input.orgId ?? null, JSON.stringify(manifest)],
      );
      return mapRow(rows[0]);
    } catch (error) {
      // 唯一索引冲突（uq_preset_org_name）归一成业务错误，别把 PG 原文抛给调用方。
      if (isUniqueViolation(error)) throw new PresetNameConflictError(name, input.orgId ?? null);
      throw error;
    }
  }

  async get(presetId: string): Promise<Preset | null> {
    const { rows } = await this.pool.query(
      `SELECT ${PRESET_COLUMNS} FROM preset WHERE preset_id = $1`,
      [presetId],
    );
    return rows.length === 0 ? null : mapRow(rows[0]);
  }

  /**
   * 列某组织可见的预设 = 该组织自己的 + 平台通用（`org_id IS NULL`）。
   * `includeDraft` 默认 false：草稿只在 `dsh preset ls --all` 这类运维视图里出现。
   */
  async listByOrg(orgId: string, opts?: { includeDraft?: boolean }): Promise<Preset[]> {
    if (typeof orgId !== 'string' || orgId === '') {
      throw new Error('preset.listByOrg 失败：orgId 不能为空');
    }
    const includeDraft = opts?.includeDraft === true;
    const statusClause = includeDraft ? '' : ` AND status = 'published'`;
    const { rows } = await this.pool.query(
      `SELECT ${PRESET_COLUMNS} FROM preset
        WHERE (org_id = $1 OR org_id IS NULL)${statusClause}
        ORDER BY name ASC, preset_id ASC`,
      [orgId],
    );
    return rows.map((row) => mapRow(row));
  }

  /**
   * 按名查预设（B30-I45a 管家二级来源）：可见口径同 `listByOrg`（本组织 + 平台通用），
   * 默认只认 published；组织自有优先于平台通用，同名时取组织自有那条。
   */
  async findByName(
    orgId: string,
    name: string,
    opts?: { includeDraft?: boolean },
  ): Promise<Preset | null> {
    if (typeof orgId !== 'string' || orgId === '') {
      throw new Error('preset.findByName 失败：orgId 不能为空');
    }
    const presetName = typeof name === 'string' ? name.trim() : '';
    if (presetName === '') throw new Error('preset.findByName 失败：name 不能为空');
    const includeDraft = opts?.includeDraft === true;
    const statusClause = includeDraft ? '' : ` AND status = 'published'`;
    const { rows } = await this.pool.query(
      `SELECT ${PRESET_COLUMNS} FROM preset
        WHERE (org_id = $1 OR org_id IS NULL) AND name = $2${statusClause}
        ORDER BY org_id IS NULL ASC, preset_id ASC
        LIMIT 1`,
      [orgId, presetName],
    );
    return rows.length === 0 ? null : mapRow(rows[0]);
  }

  /** 只改 draft 的 manifest：published 一律拒（见文件头"为什么"）。 */
  async updateManifest(presetId: string, manifest: Record<string, unknown>): Promise<Preset> {
    assertManifest(manifest);
    const current = await this.get(presetId);
    if (current === null) throw new Error(`preset.updateManifest 失败：预设不存在 ${presetId}`);
    if (!canEdit(current.status)) {
      throw new Error(
        `preset.updateManifest 拒绝：${presetId} 已发布（version ${current.version}），改内容请发新版本`,
      );
    }
    const { rows } = await this.pool.query(
      `UPDATE preset
          SET manifest = $3::jsonb, updated_at = now()
        WHERE preset_id = $1 AND status = $2
        RETURNING ${PRESET_COLUMNS}`,
      [presetId, current.status, JSON.stringify(manifest)],
    );
    if (rows.length === 0) {
      throw new Error(`preset.updateManifest 并发冲突：${presetId} 状态已被改写`);
    }
    return mapRow(rows[0]);
  }

  /**
   * 发布：`draft → published`，`version + 1`，「改内容再发布」的语义。
   *
   * 注意 version 的语义：新建设为 1，首次发布后为 2。这不是"版本号从 0 起"的笔误——
   * 版本表示"这行内容被发布过几次"，I27 合成器与 CLI 都按 `version` 判断是否需要重新下发。
   */
  async publish(presetId: string): Promise<Preset> {
    const current = await this.get(presetId);
    if (current === null) throw new Error(`preset.publish 失败：预设不存在 ${presetId}`);
    if (!canPublish(current.status)) {
      throw new Error(
        `preset.publish 拒绝：${presetId} 已是 published（version ${current.version}），不能重复发布`,
      );
    }
    const { rows } = await this.pool.query(
      `UPDATE preset
          SET status = 'published',
              version = version + 1,
              published_at = now(),
              updated_at = now()
        WHERE preset_id = $1 AND status = 'draft'
        RETURNING ${PRESET_COLUMNS}`,
      [presetId],
    );
    if (rows.length === 0) {
      throw new Error(`preset.publish 并发冲突：${presetId} 状态已被改写`);
    }
    return mapRow(rows[0]);
  }

  /**
   * 删除：只允许 draft（条件 DELETE 带 `status='draft'` 闸）。
   * published/archived 不进物理删除路径——线上契约必须先归档，由控制器在前置读取层拦 409。
   */
  async deleteDraft(presetId: string): Promise<void> {
    const current = await this.get(presetId);
    if (current === null) throw new Error(`preset.deleteDraft 失败：预设不存在 ${presetId}`);
    if (!canDelete(current.status)) {
      throw new Error(`preset.deleteDraft 拒绝：${presetId} 非 draft，不能直接删除（${current.status}）`);
    }
    const { rows } = await this.pool.query(
      `DELETE FROM preset WHERE preset_id = $1 AND status = 'draft' RETURNING preset_id`,
      [presetId],
    );
    if (rows.length === 0) {
      throw new Error(`preset.deleteDraft 并发冲突：${presetId} 状态已被改写`);
    }
  }

  /**
   * 归档：`published → archived`。已 archived 再调为幂等——不打 UPDATE、原样回当前行。
   * draft 不允许归档（要撤草稿走删除）。
   */
  async archive(presetId: string): Promise<Preset> {
    const current = await this.get(presetId);
    if (current === null) throw new Error(`preset.archive 失败：预设不存在 ${presetId}`);
    if (!canArchive(current.status)) {
      throw new Error(`preset.archive 拒绝：${presetId} 为 draft，不能归档`);
    }
    if (current.status === 'archived') return current;
    const { rows } = await this.pool.query(
      `UPDATE preset
          SET status = 'archived', updated_at = now()
        WHERE preset_id = $1 AND status = 'published'
        RETURNING ${PRESET_COLUMNS}`,
      [presetId],
    );
    if (rows.length === 0) {
      throw new Error(`preset.archive 并发冲突：${presetId} 状态已被改写`);
    }
    return mapRow(rows[0]);
  }
}

/** DI 注入 token（I28 装配用）。 */
export const PRESET_REPOSITORY = 'PRESET_REPOSITORY';

/** PG 唯一约束冲突判定（不引 pg 的错误类型，只认 code 23505）。 */
function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === '23505'
  );
}
