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
 */

import { generateUlid } from '@dsh/shared';

/** 两种定稿传输方式（设计 4.2 表原文）；除此之外的值一律 400。 */
export const MCP_TRANSPORTS = ['stdio', 'streamable-http'] as const;
export type McpTransport = (typeof MCP_TRANSPORTS)[number];

export function isMcpTransport(value: unknown): value is McpTransport {
  return typeof value === 'string' && (MCP_TRANSPORTS as readonly string[]).includes(value);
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
  transport: McpTransport;
  stdio?: StdioConfig;
  http?: StreamableHttpConfig;
  secretRef?: SecretRef | null;
}

export interface McpServerUpdateInput {
  name?: string;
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

/** 仓储端口：控制器只依赖这一面，测试注入内存实现，生产 PG 实现另立 issue。 */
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

function nowIso(now: () => number): string {
  return new Date(now()).toISOString();
}

/** 段 1 内存仓储；名字唯一（区分大小写、精确匹配）。 */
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
    const record: RegisteredMcpServer = {
      serverId,
      name,
      transport: input.transport,
      stdio: input.stdio ?? null,
      http: input.http ?? null,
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
    const next: RegisteredMcpServer = {
      ...current,
      name: patch.name !== undefined ? patch.name.trim() : current.name,
      status: patch.status ?? current.status,
      stdio: patch.stdio !== undefined ? patch.stdio : current.stdio,
      http: patch.http !== undefined ? patch.http : current.http,
      secretRef: patch.secretRef !== undefined ? patch.secretRef : current.secretRef,
      updatedAt: nowIso(this.now),
    };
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
