import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { parse as parseYaml } from 'yaml';

export interface FacadeModelConfig {
  id: string;
  displayName: string;
  contextLength?: number;
}

export type EngineAdapterKind = 'mock' | 'dsh-bridge';
export type EngineResolverKind = 'static' | 'scheduler';
export type FacadeToolCallMode = 'passthrough' | 'suppress';

export interface PlatformConfig {
  app: { name: string; env: string };
  server: { host: string; port: number; basePath: string };
  logging: { level: string };
  engine: {
    adapter: EngineAdapterKind;
    resolver: EngineResolverKind;
    baseUrl: string;
    schedulerUrl: string;
    schedulerToken: string;
    workspaceRoot: string;
    timeoutMs: number;
    stream: { heartbeatMs: number; idleTimeoutMs: number };
    session: { reusePolicy: string };
    paths: { openSession: string; stream: string; closeSession: string };
  };
  facade: { basePath: string; models: FacadeModelConfig[]; toolCallMode: FacadeToolCallMode };
  scheduler: { warmPool: { min: number; max: number }; sessionPod: { idleTtlSeconds: number } };
  storage: { mongo: { uri: string; dbName: string } };
  audit: {
    pg: { enabled: boolean; url: string; poolMax: number };
    ingestToken: string;
    adminToken: string;
    allowNoAuth: boolean;
    warnings: string[];
  };
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

type Plain = Record<string, unknown>;

function isPlainObject(value: unknown): value is Plain {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 键名规范化：大小写不敏感，并去掉下划线/连字符，使 camelCase 与 snake_case 写法互认 */
function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, '');
}

/** 按规范化键名在普通对象内取值；先精确命中，再大小写/下划线不敏感匹配 */
function lookup(obj: unknown, key: string): unknown {
  if (!isPlainObject(obj)) return undefined;
  if (obj[key] !== undefined) return obj[key];
  const target = normalizeKey(key);
  for (const k of Object.keys(obj)) {
    if (normalizeKey(k) === target) return obj[k];
  }
  return undefined;
}

/** 在 base 中找与 key 规范化后同形的既有键名；找不到则原样返回 key */
function canonicalKey(base: Plain, key: string): string {
  const target = normalizeKey(key);
  for (const k of Object.keys(base)) {
    if (normalizeKey(k) === target) return k;
  }
  return key;
}

/** 深合并：overlay 覆盖 base，数组整体替换（不做逐项合并，避免配置语义歧义）；键名规范化后归并 */
export function deepMerge<T>(base: T, overlay: unknown): T {
  if (!isPlainObject(overlay)) return base;
  if (!isPlainObject(base)) return overlay as T;
  const result: Plain = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    const existing = canonicalKey(result, key);
    const current = result[existing];
    result[existing] = isPlainObject(value) && isPlainObject(current) ? deepMerge(current, value) : value;
  }
  return result as T;
}

function coerce(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed !== '' && !Number.isNaN(Number(trimmed))) return Number(trimmed);
  return trimmed;
}

/**
 * 环境变量覆盖：DSH__SERVER__PORT=3100 → server.port=3100
 * 约定双下划线分隔层级，大小写不敏感（统一转小写后匹配 yaml 键）。
 */
export function applyEnvOverrides<T>(config: T, envVars: Record<string, string | undefined>): T {
  let result: unknown = config;
  for (const [name, value] of Object.entries(envVars)) {
    if (!name.startsWith('DSH__') || value === undefined) continue;
    const path = name
      .slice('DSH__'.length)
      .split('__')
      .map((p) => p.toLowerCase());
    const patch: Plain = {};
    let cursor = patch;
    path.forEach((segment, idx) => {
      if (idx === path.length - 1) {
        cursor[segment] = coerce(value);
      } else {
        const next: Plain = {};
        cursor[segment] = next;
        cursor = next;
      }
    });
    result = deepMerge(result, patch);
  }
  return result as T;
}

function readYaml(path: string): Plain {
  const raw = readFileSync(path, 'utf8');
  const parsed = parseYaml(raw);
  return isPlainObject(parsed) ? parsed : {};
}

export interface LoadConfigOptions {
  configDir: string;
  env: string;
  envVars?: Record<string, string | undefined>;
}

export function loadConfig(options: LoadConfigOptions): PlatformConfig {
  const dir = isAbsolute(options.configDir) ? options.configDir : join(process.cwd(), options.configDir);
  const basePath = join(dir, 'base.yaml');
  if (!existsSync(basePath)) throw new ConfigError(`缺少基础配置：${basePath}`);

  let merged: Plain = readYaml(basePath);

  const overlayPath = join(dir, `${options.env}.yaml`);
  if (existsSync(overlayPath)) {
    merged = deepMerge(merged, readYaml(overlayPath));
  } else if (options.env !== 'base') {
    throw new ConfigError(`缺少环境覆盖层：${overlayPath}`);
  }

  merged = applyEnvOverrides(merged, options.envVars ?? {}) as Plain;
  merged.app = { ...(isPlainObject(merged.app) ? merged.app : {}), env: options.env };

  return validate(merged);
}

function validate(cfg: Plain): PlatformConfig {
  const pick = <T>(obj: unknown, key: string, fallback: T): T => {
    const value = lookup(obj, key);
    return (value === undefined ? fallback : value) as T;
  };

  const server = cfg.server;
  const port = pick<number>(server, 'port', 0);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError(`server.port 非法：${String(port)}`);
  }
  const engineAdapter = String(pick<string>(cfg.engine, 'adapter', ''));
  if (engineAdapter !== 'mock' && engineAdapter !== 'dsh-bridge') {
    throw new ConfigError(`engine.adapter 非法：${engineAdapter}（允许 mock | dsh-bridge）`);
  }
  const engineResolver = String(pick<string>(cfg.engine, 'resolver', 'static'));
  if (engineResolver !== 'static' && engineResolver !== 'scheduler') {
    throw new ConfigError(`engine.resolver 非法：${engineResolver}（允许 static | scheduler）`);
  }

  const models = pick<FacadeModelConfig[]>(cfg.facade, 'models', []);
  if (!Array.isArray(models) || models.length === 0) {
    throw new ConfigError('facade.models 至少配置一个模型');
  }
  for (const m of models) {
    if (!m?.id) throw new ConfigError('facade.models[].id 必填');
  }
  const toolCallMode = String(pick<string>(cfg.facade, 'toolCallMode', 'passthrough'));
  if (toolCallMode !== 'passthrough' && toolCallMode !== 'suppress') {
    throw new ConfigError(`facade.toolCallMode 非法：${toolCallMode}（允许 passthrough | suppress）`);
  }

  // 审计鉴权守卫：非 local 环境 token 为空必须拒绝启动，除非显式 allowNoAuth 逃生舱；
  // local 允许空但打 WARN。告警经 audit.warnings 带出，由启动日志逐条醒目输出。
  const auditRaw = isPlainObject(cfg.audit) ? cfg.audit : {};
  const ingestToken = String(lookup(auditRaw, 'ingestToken') ?? '');
  const adminToken = String(lookup(auditRaw, 'adminToken') ?? '');
  const allowNoAuth = Boolean(lookup(auditRaw, 'allowNoAuth') ?? false);
  const envName = String(lookup(cfg.app, 'env') ?? 'base');
  const auditMissing: string[] = [];
  if (!ingestToken) auditMissing.push('ingestToken');
  if (!adminToken) auditMissing.push('adminToken');
  const auditWarnings: string[] = [];
  if (auditMissing.length > 0) {
    if (envName !== 'local' && !allowNoAuth) {
      throw new ConfigError(
        `audit.${auditMissing.join('、')} 为空；非 local 环境必须配置审计鉴权 token，或显式设置 audit.allowNoAuth=true 放行（仅限内网联调，禁止生产开启）`,
      );
    }
    const reason = allowNoAuth ? 'audit.allowNoAuth=true 显式放行' : 'local 开发环境';
    auditWarnings.push(
      `audit.${auditMissing.join('、')} 为空，审计鉴权未启用（${reason}）；仅限内网联调，禁止用于生产环境`,
    );
  }

  return {
    app: { name: String(pick(cfg.app, 'name', 'dsh-platform')), env: String(pick(cfg.app, 'env', 'base')) },
    server: {
      host: String(pick(server, 'host', '0.0.0.0')),
      port,
      basePath: String(pick(server, 'basePath', '')),
    },
    logging: { level: String(pick(cfg.logging, 'level', 'info')) },
    engine: {
      adapter: engineAdapter,
      resolver: engineResolver,
      baseUrl: String(pick(cfg.engine, 'baseUrl', '')),
      schedulerUrl: String(pick(cfg.engine, 'schedulerUrl', '')),
      schedulerToken: String(pick(cfg.engine, 'schedulerToken', '')),
      workspaceRoot: String(pick(cfg.engine, 'workspaceRoot', '/workspace')),
      timeoutMs: Number(pick(cfg.engine, 'timeoutMs', 30000)),
      stream: {
        heartbeatMs: Number(pick(pick(cfg.engine, 'stream', {}), 'heartbeatMs', 15000)),
        idleTimeoutMs: Number(pick(pick(cfg.engine, 'stream', {}), 'idleTimeoutMs', 120000)),
      },
      session: { reusePolicy: String(pick(pick(cfg.engine, 'session', {}), 'reusePolicy', 'warm-pool')) },
      paths: {
        openSession: String(pick(pick(cfg.engine, 'paths', {}), 'openSession', '/v1/sessions')),
        stream: String(pick(pick(cfg.engine, 'paths', {}), 'stream', '/v1/sessions/:id/turns')),
        closeSession: String(pick(pick(cfg.engine, 'paths', {}), 'closeSession', '/v1/sessions/:id')),
      },
    },
    facade: {
      basePath: String(pick(cfg.facade, 'basePath', '/v1')),
      models,
      toolCallMode: toolCallMode as FacadeToolCallMode,
    },
    scheduler: {
      warmPool: {
        min: Number(pick(pick(cfg.scheduler, 'warmPool', {}), 'min', 0)),
        max: Number(pick(pick(cfg.scheduler, 'warmPool', {}), 'max', 8)),
      },
      sessionPod: { idleTtlSeconds: Number(pick(pick(cfg.scheduler, 'sessionPod', {}), 'idleTtlSeconds', 900)) },
    },
    storage: {
      mongo: {
        uri: String(pick(pick(cfg.storage, 'mongo', {}), 'uri', 'mongodb://127.0.0.1:27017/dsh')),
        dbName: String(pick(pick(cfg.storage, 'mongo', {}), 'dbName', 'dsh')),
      },
    },
    audit: {
      pg: {
        enabled: Boolean(pick(pick(auditRaw, 'pg', {}), 'enabled', false)),
        url: String(pick(pick(auditRaw, 'pg', {}), 'url', 'postgres://127.0.0.1:5432/dsh')),
        poolMax: Number(pick(pick(auditRaw, 'pg', {}), 'poolMax', 5)),
      },
      ingestToken,
      adminToken,
      allowNoAuth,
      warnings: auditWarnings,
    },
  };
}
