/**
 * B32-I13 · MCP 连接登记仓储（设计 v2.5 §3.6 MCP 连接行）。
 *
 * 边界（台账 §5 · I13）：
 *   - 只做「登记 + 测试连接」；不做 MCP 运行期安装、不做工具调用代理、不碰白名单外的异步命令总线。
 *   - 两种传输：`stdio` 与 `streamable-http`，不自创第三种。
 *   - 明文密钥不落库：只收引用型（`secretRef`，env / secret 命名空间）；内联密钥字段由控制器在写入前拒绝。
 *
 * 段 1 仓储为内存实现（`InMemoryMcpRegistryRepository`）；PG 表结构与迁移归后续集成段，
 * 本条不新增 migration 文件（与 I10b 同口径：控制器/端口先行，持久化另立 issue）。
 *
 * B39-I01（本条）：补 PG 持久化实现 `PgMcpRegistryRepository` + 两列 `org_id` / `auth_mode`。
 *   - 端口 `McpRegistryRepository` **未变**：接线只在 `mcp-registry.module.ts` 换 provider；
 *   - DDL 在独立目录 `migrations/`（`mcp-001.*`），**不进** `identity/migrations/`；
 *   - 迁移 runner 接入**不在本条**（归 `B39-debt-03`），本文件只写 SQL + 仓储。
 */

import { generateUlid } from '@dsh/shared';
import type { PgPoolLike } from '../../audit/pg-pool.js';
import { toIso } from '../../common/time.js';

/** 两种定稿传输方式（设计 4.2 表原文）；除此之外的值一律 400。 */
export const MCP_TRANSPORTS = ['stdio', 'streamable-http'] as const;
export type McpTransport = (typeof MCP_TRANSPORTS)[number];

export function isMcpTransport(value: unknown): value is McpTransport {
  return typeof value === 'string' && (MCP_TRANSPORTS as readonly string[]).includes(value);
}

/**
 * 认证方式（B39-I01 新增列 `auth_mode`）：
 *   - `secretRef`（缺省，兼容既有记录）：密钥来自引用（env / secret 命名空间），库里只存引用；
 *   - `bearer`：上游要求 Bearer 令牌（同样只存引用，明文密钥仍不落库）。
 * 取值集与 DDL 的 CHECK 同集（`migrations/schema.test.ts` 断言两边一致）。
 */
export const MCP_AUTH_MODES = ['secretRef', 'bearer'] as const;
export type McpAuthMode = (typeof MCP_AUTH_MODES)[number];

export function isMcpAuthMode(value: unknown): value is McpAuthMode {
  return typeof value === 'string' && (MCP_AUTH_MODES as readonly string[]).includes(value);
}

/** stdio 传输：可执行命令 + 参数 + 环境变量（环境变量只收非密钥项；密钥走 secretRef）。 */
export interface StdioConfig {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** streamable-http 传输：端点 URL + 请求头（头里的密钥项同样脱敏回显）。 */
export interface StreamableHttpConfig {
  url: string;
  headers: Record<string, string>;
}

/** 引用型密钥：`env` = 环境变量名；`secret` = Secret 名（`key` 为其内键，可选）。 */
export interface SecretRef {
  provider: 'env' | 'secret';
  name: string;
  key?: string;
}

export type McpServerStatus = 'active' | 'disabled';

/** 仓储账本位记录；`stdio` / `http` 按传输类型二选一，未用侧为 null。 */
export interface RegisteredMcpServer {
  serverId: string;
  name: string;
  /**
   * 归属组织（B39-I01）：`null` = **平台级**（全体组织可见）；非空 = **组织级**（仅该组织可读）。
   * 空串不是平台级——写入前归一成 `null`（DDL 的 `org_id` 同口径）。
   */
  orgId: string | null;
  /** 认证方式（B39-I01）：缺省 `secretRef`，兼容 B32-I13 既有记录。 */
  authMode: McpAuthMode;
  transport: McpTransport;
  stdio: StdioConfig | null;
  http: StreamableHttpConfig | null;
  secretRef: SecretRef | null;
  status: McpServerStatus;
  createdAt: string;
  updatedAt: string;
}

export interface McpServerCreateInput {
  name: string;
  /** 可空；缺省/空串即平台级（`null`）。 */
  orgId?: string | null;
  /** 缺省 `secretRef`；非法值在触库前即拒（见 `McpRegistryAuthModeError`）。 */
  authMode?: McpAuthMode;
  transport: McpTransport;
  stdio?: StdioConfig;
  http?: StreamableHttpConfig;
  secretRef?: SecretRef | null;
}

export interface McpServerUpdateInput {
  name?: string;
  orgId?: string | null;
  authMode?: McpAuthMode;
  status?: McpServerStatus;
  stdio?: StdioConfig;
  http?: StreamableHttpConfig;
  secretRef?: SecretRef | null;
}

/** 引用形状非法（provider 非 env/secret、name 空）：调用方回 400，不回 500。 */
export function isValidSecretRef(ref: unknown): ref is SecretRef {
  if (ref === null || typeof ref !== 'object' || Array.isArray(ref)) return false;
  const r = ref as Record<string, unknown>;
  if (r.provider !== 'env' && r.provider !== 'secret') return false;
  if (typeof r.name !== 'string' || r.name.trim() === '') return false;
  if (r.key !== undefined && typeof r.key !== 'string') return false;
  return true;
}

/** 仓储端口：控制器只依赖这一面；内存实现供测试与本地形态，PG 实现由模块按配置注入。 */
export interface McpRegistryRepository {
  create(input: McpServerCreateInput): Promise<RegisteredMcpServer>;
  get(serverId: string): Promise<RegisteredMcpServer | null>;
  list(): Promise<RegisteredMcpServer[]>;
  update(serverId: string, patch: McpServerUpdateInput): Promise<RegisteredMcpServer>;
  remove(serverId: string): Promise<void>;
}

/** 名称冲突：调用方回 409，不把仓储原文抛给调用方。 */
export class McpRegistryConflictError extends Error {
  constructor(name: string) {
    super(`MCP 连接名称冲突：${name} 已存在`);
    this.name = 'McpRegistryConflictError';
  }
}

/** 记录不存在：控制器归一 404。 */
export class McpRegistryNotFoundError extends Error {
  constructor(serverId: string) {
    super(`MCP 连接不存在：${serverId}`);
    this.name = 'McpRegistryNotFoundError';
  }
}

/**
 * `auth_mode` 非法（B39-I01）：**写库前**即拒，不依赖 DDL 的 CHECK 兜底。
 * HTTP 入口不暴露 `auth_mode`（控制器白名单外），所以这里只需给内部调用方一个可辨的错误类型。
 */
export class McpRegistryAuthModeError extends Error {
  constructor(value: unknown) {
    super(`MCP 认证方式非法：${String(value)}（只许 ${MCP_AUTH_MODES.join('/')}）`);
    this.name = 'McpRegistryAuthModeError';
  }
}

/** 组织归属归一：`null` / `undefined` / 空白串 → `null`（平台级）；其余 trim 后原样。 */
export function normalizeMcpOrgId(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/** 认证方式归一：缺省 `secretRef`（兼容既有记录）；非法值抛 `McpRegistryAuthModeError`。 */
export function normalizeMcpAuthMode(value: McpAuthMode | undefined): McpAuthMode {
  if (value === undefined) return 'secretRef';
  if (!isMcpAuthMode(value)) throw new McpRegistryAuthModeError(value);
  return value;
}

/**
 * 两种传输二选一（与 DDL 的 `ck_mcp_server_transport_config` 同口径）：只保留与 `transport`
 * 匹配的一侧，另一侧一律 `null`。控制器本就来一个只给一侧，这里把「两实现行为一致」钉住，
 * 避免 PG 侧撞 CHECK（23514）而内存侧悄悄存两条配置。
 */
export function selectTransportConfig(
  transport: McpTransport,
  stdio: StdioConfig | null,
  http: StreamableHttpConfig | null,
): { stdio: StdioConfig | null; http: StreamableHttpConfig | null } {
  return transport === 'stdio'
    ? { stdio, http: null }
    : { stdio: null, http };
}

function nowIso(now: () => number): string {
  return new Date(now()).toISOString();
}

/** 段 1 内存仓储；名字唯一（区分大小写、精确匹配）。B39-I01 起只用于本地 / e2e 形态。 */
export class InMemoryMcpRegistryRepository implements McpRegistryRepository {
  private readonly servers = new Map<string, RegisteredMcpServer>();

  constructor(private readonly now: () => number = Date.now) {}

  async create(input: McpServerCreateInput): Promise<RegisteredMcpServer> {
    const name = input.name.trim();
    for (const existing of this.servers.values()) {
      if (existing.name === name) throw new McpRegistryConflictError(name);
    }
    const serverId = `mcp_${generateUlid(this.now())}`;
    const ts = nowIso(this.now);
    const config = selectTransportConfig(input.transport, input.stdio ?? null, input.http ?? null);
    const record: RegisteredMcpServer = {
      serverId,
      name,
      orgId: normalizeMcpOrgId(input.orgId),
      authMode: normalizeMcpAuthMode(input.authMode),
      transport: input.transport,
      stdio: config.stdio,
      http: config.http,
      secretRef: input.secretRef ?? null,
      status: 'active',
      createdAt: ts,
      updatedAt: ts,
    };
    this.servers.set(serverId, record);
    return { ...record };
  }

  async get(serverId: string): Promise<RegisteredMcpServer | null> {
    const record = this.servers.get(serverId);
    return record === undefined ? null : { ...record };
  }

  async list(): Promise<RegisteredMcpServer[]> {
    return [...this.servers.values()].map((record) => ({ ...record }));
  }

  async update(serverId: string, patch: McpServerUpdateInput): Promise<RegisteredMcpServer> {
    const current = this.servers.get(serverId);
    if (current === undefined) throw new McpRegistryNotFoundError(serverId);
    const config = selectTransportConfig(
      current.transport,
      patch.stdio !== undefined ? patch.stdio : current.stdio,
      patch.http !== undefined ? patch.http : current.http,
    );
    const next: RegisteredMcpServer = {
      ...current,
      name: patch.name !== undefined ? patch.name.trim() : current.name,
      orgId: patch.orgId !== undefined ? normalizeMcpOrgId(patch.orgId) : current.orgId,
      authMode: patch.authMode !== undefined ? normalizeMcpAuthMode(patch.authMode) : current.authMode,
      status: patch.status ?? current.status,
      stdio: config.stdio,
      http: config.http,
      secretRef: patch.secretRef !== undefined ? patch.secretRef : current.secretRef,
      updatedAt: nowIso(this.now),
    };
    if (next.name === '') throw new Error('mcp-registry.update：name 不能为空');
    if (patch.name !== undefined && patch.name.trim() !== current.name) {
      for (const existing of this.servers.values()) {
        if (existing.serverId !== serverId && existing.name === next.name) {
          throw new McpRegistryConflictError(next.name);
        }
      }
    }
    this.servers.set(serverId, next);
    return { ...next };
  }

  async remove(serverId: string): Promise<void> {
    if (!this.servers.delete(serverId)) throw new McpRegistryNotFoundError(serverId);
  }
}

/* ─────────────────── B39-I01 · PG 仓储（`mcp_server` 表） ─────────────────── */

/** 记录列序（SELECT / INSERT / RETURNING 共用，避免三处漂移）。 */
const MCP_SERVER_COLUMNS =
  'server_id, name, org_id, auth_mode, transport, stdio, http, secret_ref, status, created_at, updated_at';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asStringMap(value: unknown): Record<string, string> {
  const raw = asRecord(value);
  if (raw === null) return {};
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(raw)) out[key] = String(item);
  return out;
}

function asStdioConfig(value: unknown): StdioConfig | null {
  const raw = asRecord(value);
  if (raw === null) return null;
  return {
    command: String(raw.command ?? ''),
    args: Array.isArray(raw.args) ? raw.args.filter((arg): arg is string => typeof arg === 'string') : [],
    env: asStringMap(raw.env),
  };
}

function asHttpConfig(value: unknown): StreamableHttpConfig | null {
  const raw = asRecord(value);
  if (raw === null) return null;
  return { url: String(raw.url ?? ''), headers: asStringMap(raw.headers) };
}

function asSecretRef(value: unknown): SecretRef | null {
  const raw = asRecord(value);
  if (raw === null) return null;
  if (!isValidSecretRef(raw)) throw new Error(`mcp_server.secret_ref 形状非法：${JSON.stringify(raw)}`);
  return raw;
}

/** 行 → 账本位记录。任何枚举列读错都抛错（时间/状态读错宁可 5xx，不静默兜底）。 */
function mapServerRow(row: Record<string, unknown> | undefined): RegisteredMcpServer {
  if (row === undefined) throw new Error('mcp_server 查询返回空行');
  const transport = row.transport;
  if (!isMcpTransport(transport)) throw new Error(`mcp_server.transport 非法：${String(transport)}`);
  const authMode = row.auth_mode;
  if (!isMcpAuthMode(authMode)) throw new Error(`mcp_server.auth_mode 非法：${String(authMode)}`);
  const status = row.status;
  if (status !== 'active' && status !== 'disabled') throw new Error(`mcp_server.status 非法：${String(status)}`);
  return {
    serverId: String(row.server_id),
    name: String(row.name),
    orgId: row.org_id === null || row.org_id === undefined ? null : String(row.org_id),
    authMode,
    transport,
    stdio: asStdioConfig(row.stdio),
    http: asHttpConfig(row.http),
    secretRef: asSecretRef(row.secret_ref),
    status,
    createdAt: toIso(row.created_at, 'mcp_server.created_at'),
    updatedAt: toIso(row.updated_at, 'mcp_server.updated_at'),
  };
}

/** 唯一冲突（PK / `uq_mcp_server_name`）归一成 409，不把驱动原文抛给调用方。 */
function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505';
}

/**
 * B39-I01 · PG 仓储：与 `InMemoryMcpRegistryRepository` **同端口、同语义**，
 * 差异只有「重启不丢」这一条（`mcp-registry.repository.test.ts` 用同一套测例跑两边）。
 *
 * 口径：
 *   - `name` 全局唯一（`uq_mcp_server_name`），撞 23505 → `McpRegistryConflictError`（控制器 409）；
 *   - `org_id`：`null` = 平台级、非空 = 组织级；空串归一成 `null`（DDL 同口径）；
 *   - `auth_mode`：缺省 `secretRef`，非法值写库前拒（不靠 DDL 的 CHECK 兜底）；
 *   - 时间戳由仓储写入（注入时钟，测试可钉死），读回一律走 `toIso`（毫秒 ISO）。
 *
 * 连接池由装配侧复用既有 `audit/pg-pool.ts`（不自建连接）；迁移 runner 接入归 `B39-debt-03`。
 */
export class PgMcpRegistryRepository implements McpRegistryRepository {
  constructor(
    private readonly pool: PgPoolLike,
    private readonly now: () => number = Date.now,
  ) {}

  async create(input: McpServerCreateInput): Promise<RegisteredMcpServer> {
    const name = input.name.trim();
    if (name === '') throw new Error('mcp-registry.create：name 不能为空');
    const config = selectTransportConfig(input.transport, input.stdio ?? null, input.http ?? null);
    const serverId = `mcp_${generateUlid(this.now())}`;
    const ts = nowIso(this.now);
    try {
      const { rows } = await this.pool.query(
        `INSERT INTO mcp_server (${MCP_SERVER_COLUMNS})
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active', $9, $10)
         RETURNING ${MCP_SERVER_COLUMNS}`,
        [
          serverId,
          name,
          normalizeMcpOrgId(input.orgId),
          normalizeMcpAuthMode(input.authMode),
          input.transport,
          config.stdio,
          config.http,
          input.secretRef ?? null,
          ts,
          ts,
        ],
      );
      return mapServerRow(rows[0]);
    } catch (error) {
      if (isUniqueViolation(error)) throw new McpRegistryConflictError(name);
      throw error;
    }
  }

  async get(serverId: string): Promise<RegisteredMcpServer | null> {
    const { rows } = await this.pool.query(
      `SELECT ${MCP_SERVER_COLUMNS} FROM mcp_server WHERE server_id = $1`,
      [serverId],
    );
    return rows.length === 0 ? null : mapServerRow(rows[0]);
  }

  async list(): Promise<RegisteredMcpServer[]> {
    const { rows } = await this.pool.query(
      `SELECT ${MCP_SERVER_COLUMNS} FROM mcp_server ORDER BY created_at ASC, server_id ASC`,
    );
    return rows.map((row) => mapServerRow(row));
  }

  async update(serverId: string, patch: McpServerUpdateInput): Promise<RegisteredMcpServer> {
    const current = await this.get(serverId);
    if (current === null) throw new McpRegistryNotFoundError(serverId);
    const config = selectTransportConfig(
      current.transport,
      patch.stdio !== undefined ? patch.stdio : current.stdio,
      patch.http !== undefined ? patch.http : current.http,
    );
    const name = patch.name !== undefined ? patch.name.trim() : current.name;
    if (name === '') throw new Error('mcp-registry.update：name 不能为空');
    try {
      const { rows } = await this.pool.query(
        `UPDATE mcp_server
            SET name = $2, status = $3, stdio = $4, http = $5, secret_ref = $6,
                auth_mode = $7, org_id = $8, updated_at = $9
          WHERE server_id = $1
          RETURNING ${MCP_SERVER_COLUMNS}`,
        [
          serverId,
          name,
          patch.status ?? current.status,
          config.stdio,
          config.http,
          patch.secretRef !== undefined ? patch.secretRef : current.secretRef,
          patch.authMode !== undefined ? normalizeMcpAuthMode(patch.authMode) : current.authMode,
          patch.orgId !== undefined ? normalizeMcpOrgId(patch.orgId) : current.orgId,
          nowIso(this.now),
        ],
      );
      return mapServerRow(rows[0]);
    } catch (error) {
      if (isUniqueViolation(error)) throw new McpRegistryConflictError(name);
      throw error;
    }
  }

  async remove(serverId: string): Promise<void> {
    const { rows } = await this.pool.query(
      'DELETE FROM mcp_server WHERE server_id = $1 RETURNING server_id',
      [serverId],
    );
    if (rows.length === 0) throw new McpRegistryNotFoundError(serverId);
  }
}
