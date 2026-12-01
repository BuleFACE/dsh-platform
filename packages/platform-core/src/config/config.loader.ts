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

export interface RemoteLibGatewayConfig {
  enabled: boolean;
  endpoint: string;
  token: string;
  timeoutMs: number;
  limit: number;
}

/**
 * C7 只读投影/AG-UI 出口配置。
 *
 * 默认 enabled=false；启用时必须显式注入独立 internalToken、可信 orgId 与
 * NATS 地址，否则拒绝启动。C7 不写 NATS、不落盘，NATS JetStream 是唯一真相源。
 */
export interface C7Config {
  enabled: boolean;
  internalToken: string;
  orgId: string;
  nats: {
    url: string;
    stream: string;
    subjectPrefix: string;
    connectTimeoutMs: number;
    reconnectWaitMs: number;
    maxReconnectAttempts: number;
    consumeMaxMessages: number;
    catchUpTimeoutMs: number;
  };
  maxEventsPerSession: number;
  maxProjectedEventsPerSession: number;
  deltaPageSize: number;
  maxDeltaPageSize: number;
  heartbeatMs: number;
  maxFrameChars: number;
  /** 空数组表示不允许任何工具事件（fail-closed）。 */
  allowedToolNames: string[];
  /** 空数组表示所有工具参数省略。 */
  allowedArgumentKeys: string[];
  warnings: string[];
}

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
    /**
     * 部署级默认 agent 预设 id（20 批预设 turn 通道）：非空时随 open 请求下推桥，
     * 桥侧走薄驱动装载 + 预设 turn；缺省空串＝dormant，请求体与既有契约逐字一致。
     * 会话级 `metadata.agentPreset` 优先于本值。
     */
    agentPresetDefault?: string;
    timeoutMs: number;
    stream: { heartbeatMs: number; idleTimeoutMs: number };
    session: { reusePolicy: string };
    paths: { openSession: string; stream: string; closeSession: string };
  };
  facade: {
    basePath: string;
    models: FacadeModelConfig[];
    toolCallMode: FacadeToolCallMode;
    /** 门户 Bearer 访问密钥；空串表示未启用（仅 local 允许，非 local 拒绝启动） */
    apiKey: string;
    /** 启动期门面告警（如 local 空 key），由启动日志逐条输出 */
    warnings: string[];
  };
  scheduler: { warmPool: { min: number; max: number }; sessionPod: { idleTtlSeconds: number } };
  storage: { mongo: { uri: string; dbName: string } };
  fourlib: {
    pg: { enabled: boolean; url: string; poolMax: number };
  };
  gateway: {
    mnemon: { endpoint: string; timeoutMs: number; token: string };
    mem0: { endpoint: string; apiKeyRef: string; timeoutMs: number };
    knowledge: RemoteLibGatewayConfig;
    rule: RemoteLibGatewayConfig;
    param: RemoteLibGatewayConfig;
    context: { maxMemory: number; maxKnowledge: number; maxRules: number; maxValueChars: number };
    warnings: string[];
  };
  mcp: {
    fragment: { hmacSecret: string };
    endpointWhitelist: string[];
    tokenRefNamespaceWhitelist: string[];
    derivedTokenTtlMs: number;
    bind: { platformToolAllowlist: string[] };
    warnings: string[];
  };
  archive: {
    store: {
      type: 'local' | 'minio';
      localPath: string;
      endpoint: string;
      bucket: string;
      accessKey: string;
      secretKey: string;
      secretRef: string;
      region: string;
      prefix: string;
    };
    maxArchiveBytes: number;
    retainedGenerations: number;
    workspaceRoot: string;
    stateRoot: string;
    internalToken: string;
    restoreRetryIntervalMs: number;
    restoreMaxAttempts: number;
    warnings: string[];
  };
  audit: {
    pg: {
      enabled: boolean;
      url: string;
      poolMax: number;
      retentionDays: number;
      /** 进程内保留清理定时间隔（小时）；0=关闭进程内定时，由 k8s CronJob 承担 */
      pruneIntervalHours: number;
      partitionByMonth: boolean;
      redactKeys: string[];
    };
    memory: {
      enabled: boolean;
      capacity: number;
    };
    ingestToken: string;
    adminToken: string;
    allowNoAuth: boolean;
    /** 逃生舱：非 local 环境未配审计 PG 时是否允许以内存缓冲启动；默认 false（拒绝启动） */
    allowMemoryWithoutPg: boolean;
    warnings: string[];
  };
  c7: C7Config;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

type Plain = Record<string, unknown>;

function positiveInt(raw: unknown, fallback: number, field: string): number {
  const n = Number(raw ?? fallback);
  if (!Number.isInteger(n) || n <= 0) {
    throw new ConfigError(`${field} 非法：${String(raw)}（需正整数）`);
  }
  return n;
}

function nonNegativeInt(raw: unknown, fallback: number, field: string): number {
  const n = Number(raw ?? fallback);
  if (!Number.isInteger(n) || n < 0) {
    throw new ConfigError(`${field} 非法：${String(raw)}（需非负整数）`);
  }
  return n;
}

/**
 * 四库远端段（knowledge / rule / param）。enabled=true 但 endpoint 为空必须拒绝启动，
 * 避免“以为接了远端、实际静默落本地”的假联通。
 */
function parseRemoteLibConfig(raw: unknown, key: string): RemoteLibGatewayConfig {
  const section = isPlainObject(raw) ? raw : {};
  const enabled = Boolean(lookup(section, 'enabled') ?? false);
  const endpoint = String(lookup(section, 'endpoint') ?? '');
  const token = String(lookup(section, 'token') ?? '');
  const timeoutMs = positiveInt(lookup(section, 'timeoutMs'), 3000, `gateway.${key}.timeoutMs`);
  const limit = positiveInt(lookup(section, 'limit'), 100, `gateway.${key}.limit`);
  if (limit > 500) {
    throw new ConfigError(`gateway.${key}.limit 非法：${limit}（上限 500）`);
  }
  if (enabled && !endpoint) {
    throw new ConfigError(`gateway.${key}.enabled=true 但 endpoint 为空（fail-closed，须注入 DSH__GATEWAY__${key.toUpperCase()}__ENDPOINT）`);
  }
  return { enabled, endpoint: endpoint.replace(/\/+$/, ''), token, timeoutMs, limit };
}

function nonEmptyStringArray(raw: unknown, fallback: string[], field: string): string[] {
  const list = typeof raw === 'string' ? raw.split(',').map((x) => x.trim()) : Array.isArray(raw) ? raw : fallback;
  if (list.length === 0 || list.some((x) => typeof x !== 'string' || x.trim() === '')) {
    throw new ConfigError(`${field} 必须为非空字符串数组`);
  }
  return [...list];
}

/** C7 工具白名单允许空数组（= 全部拒绝）；逗号分隔字符串用于环境变量注入。 */
function stringListAllowingEmpty(raw: unknown, fallback: string[], field: string): string[] {
  const list =
    typeof raw === 'string'
      ? raw.split(',').map((x) => x.trim()).filter((x) => x !== '')
      : Array.isArray(raw)
        ? raw.map((x) => (typeof x === 'string' ? x.trim() : x))
        : fallback;
  if (list.some((x) => typeof x !== 'string' || x === '')) {
    throw new ConfigError(`${field} 必须为字符串数组`);
  }
  return [...(list as string[])];
}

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

  // 门面访问密钥守卫：非 local 环境 apiKey 为空必须拒绝启动；local 允许空但打 WARN。
  // 与 audit token 不同，facade 不设 allowNoAuth 逃生舱——门户入口不允许生产裸奔。
  const facadeRaw = isPlainObject(cfg.facade) ? cfg.facade : {};
  const facadeApiKey = String(lookup(facadeRaw, 'apiKey') ?? '');
  const facadeEnvName = String(lookup(cfg.app, 'env') ?? 'base');
  const facadeWarnings: string[] = [];
  if (!facadeApiKey) {
    if (facadeEnvName !== 'local') {
      throw new ConfigError(
        'facade.apiKey 为空；非 local 环境必须配置门户访问密钥（环境变量 DSH__FACADE__APIKEY）',
      );
    }
    facadeWarnings.push(
      'facade.apiKey 为空，门户 Bearer 鉴权未启用（local 开发环境）；仅限内网联调，禁止用于生产环境',
    );
  }

  // ---- fourlib 段：四库 PG 存储；enabled=false 时本地形态走内存 provider，不拒绝启动 ----
  const fourlibRaw = isPlainObject(cfg.fourlib) ? cfg.fourlib : {};
  const fourlibPgRaw = isPlainObject(lookup(fourlibRaw, 'pg')) ? lookup(fourlibRaw, 'pg') : {};
  const fourlibPgEnabled = Boolean(lookup(fourlibPgRaw, 'enabled') ?? false);
  const fourlibPgUrl = String(lookup(fourlibPgRaw, 'url') ?? '');
  const fourlibPgPoolMax = positiveInt(lookup(fourlibPgRaw, 'poolMax'), 5, 'fourlib.pg.poolMax');

  // ---- gateway 段：记忆/知识接入参数；外部地址留空表示未接入（local 联调可空，不拒绝启动）----
  const gatewayRaw = isPlainObject(cfg.gateway) ? cfg.gateway : {};
  const mnemonRaw = isPlainObject(lookup(gatewayRaw, 'mnemon')) ? lookup(gatewayRaw, 'mnemon') : {};
  const mem0Raw = isPlainObject(lookup(gatewayRaw, 'mem0')) ? lookup(gatewayRaw, 'mem0') : {};
  const contextRaw = isPlainObject(lookup(gatewayRaw, 'context')) ? lookup(gatewayRaw, 'context') : {};
  const mnemonEndpoint = String(lookup(mnemonRaw, 'endpoint') ?? '');
  const mnemonTimeoutMs = positiveInt(lookup(mnemonRaw, 'timeoutMs'), 3000, 'gateway.mnemon.timeoutMs');
  const mnemonToken = String(lookup(mnemonRaw, 'token') ?? '');
  const mem0Endpoint = String(lookup(mem0Raw, 'endpoint') ?? '');
  const mem0ApiKeyRef = String(lookup(mem0Raw, 'apiKeyRef') ?? '');
  const mem0TimeoutMs = positiveInt(lookup(mem0Raw, 'timeoutMs'), 3000, 'gateway.mem0.timeoutMs');
  const knowledgeRemote = parseRemoteLibConfig(lookup(gatewayRaw, 'knowledge'), 'knowledge');
  const ruleRemote = parseRemoteLibConfig(lookup(gatewayRaw, 'rule'), 'rule');
  const paramRemote = parseRemoteLibConfig(lookup(gatewayRaw, 'param'), 'param');
  const maxMemory = nonNegativeInt(lookup(contextRaw, 'maxMemory'), 20, 'gateway.context.maxMemory');
  const maxKnowledge = nonNegativeInt(lookup(contextRaw, 'maxKnowledge'), 10, 'gateway.context.maxKnowledge');
  const maxRules = nonNegativeInt(lookup(contextRaw, 'maxRules'), 20, 'gateway.context.maxRules');
  const maxValueChars = nonNegativeInt(lookup(contextRaw, 'maxValueChars'), 2000, 'gateway.context.maxValueChars');
  const gatewayWarnings: string[] = [];

  // ---- mcp 段：fragment 验签密钥 + endpoint/tokenRef 白名单 + 派生令牌 TTL ----
  const mcpRaw = isPlainObject(cfg.mcp) ? cfg.mcp : {};
  const fragmentRaw = isPlainObject(lookup(mcpRaw, 'fragment')) ? lookup(mcpRaw, 'fragment') : {};
  const hmacSecret = String(lookup(fragmentRaw, 'hmacSecret') ?? '');
  const endpointWhitelist = nonEmptyStringArray(
    lookup(mcpRaw, 'endpointWhitelist'),
    ['mcp-hub'],
    'mcp.endpointWhitelist',
  );
  const tokenRefNamespaceWhitelist = nonEmptyStringArray(
    lookup(mcpRaw, 'tokenRefNamespaceWhitelist'),
    ['mcp:hub:'],
    'mcp.tokenRefNamespaceWhitelist',
  );
  const derivedTokenTtlMs = positiveInt(lookup(mcpRaw, 'derivedTokenTtlMs'), 30 * 60 * 1000, 'mcp.derivedTokenTtlMs');
  const bindRaw = isPlainObject(lookup(mcpRaw, 'bind')) ? lookup(mcpRaw, 'bind') : {};
  const platformToolAllowlist = nonEmptyStringArray(
    lookup(bindRaw, 'platformToolAllowlist'),
    ['*'],
    'mcp.bind.platformToolAllowlist',
  );
  const mcpWarnings: string[] = [];
  if (!hmacSecret) {
    if (facadeEnvName !== 'local') {
      throw new ConfigError(
        'mcp.fragment.hmacSecret 为空；非 local 环境必须注入 fragment 验签密钥（环境变量 DSH__MCP__FRAGMENT__HMACSECRET）',
      );
    }
    mcpWarnings.push('mcp.fragment.hmacSecret 为空，fragment 验签未启用（local 开发环境）；禁止用于生产环境');
  }

  // ---- archive 段：工作区存档/恢复；internal token 与门户、审计同口径，非 local 拒绝空 ----
  const archiveRaw = isPlainObject(cfg.archive) ? cfg.archive : {};
  const storeRaw = isPlainObject(lookup(archiveRaw, 'store')) ? lookup(archiveRaw, 'store') : {};
  const storeType = String(lookup(storeRaw, 'type') ?? 'local');
  if (storeType !== 'local' && storeType !== 'minio') {
    throw new ConfigError(`archive.store.type 非法：${storeType}（允许 local | minio）`);
  }
  const archiveLocalPath = String(lookup(storeRaw, 'localPath') ?? './.archive-store');
  const archiveEndpoint = String(lookup(storeRaw, 'endpoint') ?? '');
  const archiveBucket = String(lookup(storeRaw, 'bucket') ?? '');
  const archiveAccessKey = String(lookup(storeRaw, 'accessKey') ?? '');
  const archiveSecretKey = String(lookup(storeRaw, 'secretKey') ?? '');
  const archiveSecretRef = String(lookup(storeRaw, 'secretRef') ?? '');
  const archiveRegion = String(lookup(storeRaw, 'region') ?? 'us-east-1');
  const archivePrefix = String(lookup(storeRaw, 'prefix') ?? '');
  const maxArchiveBytes = positiveInt(
    lookup(archiveRaw, 'maxArchiveBytes'),
    200 * 1024 * 1024,
    'archive.maxArchiveBytes',
  );
  const retainedGenerations = positiveInt(lookup(archiveRaw, 'retainedGenerations'), 10, 'archive.retainedGenerations');
  const archiveWorkspaceRoot = String(lookup(archiveRaw, 'workspaceRoot') ?? '/workspace');
  const archiveStateRoot = String(lookup(archiveRaw, 'stateRoot') ?? '/root/.dsh');
  if (!archiveWorkspaceRoot.trim()) throw new ConfigError('archive.workspaceRoot 不能为空');
  if (!archiveStateRoot.trim()) throw new ConfigError('archive.stateRoot 不能为空');
  const internalToken = String(lookup(archiveRaw, 'internalToken') ?? '');
  const restoreRetryIntervalMs = nonNegativeInt(
    lookup(archiveRaw, 'restoreRetryIntervalMs'),
    500,
    'archive.restoreRetryIntervalMs',
  );
  const restoreMaxAttempts = positiveInt(lookup(archiveRaw, 'restoreMaxAttempts'), 20, 'archive.restoreMaxAttempts');
  const archiveWarnings: string[] = [];
  if (!internalToken) {
    if (facadeEnvName !== 'local') {
      throw new ConfigError(
        'archive.internalToken 为空；非 local 环境必须注入存档内部端点 token（环境变量 DSH__ARCHIVE__INTERNALTOKEN）',
      );
    }
    archiveWarnings.push('archive.internalToken 为空，internal 存档端点鉴权未启用（local 开发环境）；禁止用于生产环境');
  }

  // MinIO 后端守卫：type=minio 必须具备 endpoint/bucket 与凭据（内联 AK/SK 或 secretRef）；
  // 非 local 缺失拒绝启动，local 允许占位但打 WARN。base/test 不留真实值，只走 DSH__ARCHIVE__STORE__* 注入。
  if (storeType === 'minio') {
    const missing: string[] = [];
    if (!archiveEndpoint.trim()) missing.push('endpoint');
    if (!archiveBucket.trim()) missing.push('bucket');
    const hasInlineCredentials = archiveAccessKey.trim() !== '' && archiveSecretKey.trim() !== '';
    if (!hasInlineCredentials && archiveSecretRef.trim() === '') {
      missing.push('accessKey/secretKey 或 secretRef');
    }
    if (missing.length > 0) {
      if (facadeEnvName !== 'local') {
        throw new ConfigError(
          `archive.store(minio) 缺少 ${missing.join('、')}；非 local 环境必须经 DSH__ARCHIVE__STORE__ENDPOINT/BUCKET/ACCESSKEY/SECRETKEY（或 SECRETREF）注入`,
        );
      }
      archiveWarnings.push(
        `archive.store(minio) 缺少 ${missing.join('、')}，MinIO 后端未完整配置（local 联调占位）；禁止用于生产环境`,
      );
    }
  }

  // 审计鉴权守卫：非 local 环境 token 为空必须拒绝启动，除非显式 allowNoAuth 逃生舱；
  // local 允许空但打 WARN。告警经 audit.warnings 带出，由启动日志逐条醒目输出。
  const auditRaw = isPlainObject(cfg.audit) ? cfg.audit : {};
  const auditPgRaw = isPlainObject(lookup(auditRaw, 'pg')) ? lookup(auditRaw, 'pg') : {};
  const auditPgEnabled = Boolean(lookup(auditPgRaw, 'enabled') ?? false);
  const auditPgUrl = String(lookup(auditPgRaw, 'url') ?? '');
  const auditPgPoolMax = positiveInt(lookup(auditPgRaw, 'poolMax'), 5, 'audit.pg.poolMax');
  const auditRetentionDays = nonNegativeInt(lookup(auditPgRaw, 'retentionDays'), 0, 'audit.pg.retentionDays');
  const auditPruneIntervalHours = nonNegativeInt(
    lookup(auditPgRaw, 'pruneIntervalHours'),
    24,
    'audit.pg.pruneIntervalHours',
  );
  const auditPartitionByMonth = Boolean(lookup(auditPgRaw, 'partitionByMonth') ?? true);
  const auditRedactKeys = nonEmptyStringArray(
    lookup(auditPgRaw, 'redactKeys'),
    ['authorization', 'token', 'apiKey', 'apiSecret', 'secret', 'password', 'accessKey', 'secretKey'],
    'audit.pg.redactKeys',
  );
  // PG 关闭时的内存环形缓冲：local 默认开；非 local 必须显式 enabled=true 才允许（重启即失，禁止生产依赖）。
  const auditMemoryRaw = isPlainObject(lookup(auditRaw, 'memory')) ? lookup(auditRaw, 'memory') : {};
  const auditEnvName = String(lookup(cfg.app, 'env') ?? 'base');
  const auditMemoryEnabled =
    lookup(auditMemoryRaw, 'enabled') === undefined ? auditEnvName === 'local' : Boolean(lookup(auditMemoryRaw, 'enabled'));
  const auditMemoryCapacity = positiveInt(lookup(auditMemoryRaw, 'capacity'), 1000, 'audit.memory.capacity');
  const ingestToken = String(lookup(auditRaw, 'ingestToken') ?? '');
  const adminToken = String(lookup(auditRaw, 'adminToken') ?? '');
  const allowNoAuth = Boolean(lookup(auditRaw, 'allowNoAuth') ?? false);
  const allowMemoryWithoutPg = Boolean(lookup(auditRaw, 'allowMemoryWithoutPg') ?? false);
  const envName = String(lookup(cfg.app, 'env') ?? 'base');
  const schedulerToken = String(lookup(cfg.engine, 'schedulerToken') ?? '');
  if (envName !== 'local') {
    if (!schedulerToken.trim()) {
      throw new ConfigError('engine.schedulerToken 为空；非 local 环境必须注入调度器令牌（环境变量 DSH__ENGINE__SCHEDULERTOKEN）');
    }
    if (!fourlibPgUrl.trim()) {
      throw new ConfigError('fourlib.pg.url 为空；非 local 环境必须注入四库 PG 连接串（环境变量 DSH__FOURLIB__PG__URL）');
    }
    // 审计 PG 守卫：非 local 未启用审计 PG（或启用但 url 为空）必须 fail-fast 拒启，
    // 避免带内存缓冲上线、重启丢审计；显式逃生舱 allowMemoryWithoutPg=true 仅限内网联调。
    if (!auditPgEnabled && !allowMemoryWithoutPg) {
      throw new ConfigError(
        'audit.pg 未启用；非 local 环境必须配置审计 PG 持久化（DSH__AUDIT__PG__ENABLED=true + DSH__AUDIT__PG__URL），或显式设置 audit.allowMemoryWithoutPg=true 逃生舱（仅限内网联调，禁止生产开启）',
      );
    }
    if (auditPgEnabled && !auditPgUrl.trim()) {
      throw new ConfigError('audit.pg.enabled=true 但 url 为空；非 local 环境必须注入审计 PG 连接串（环境变量 DSH__AUDIT__PG__URL）');
    }
  }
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
  if (!auditPgEnabled && auditMemoryEnabled) {
    auditWarnings.push(
      'audit.pg 未启用，审计写入内存环形缓冲（重启即失）；生产/非 local 环境必须启用 audit.pg 持久化',
    );
  }
  if (!auditPgEnabled && envName !== 'local' && allowMemoryWithoutPg) {
    auditWarnings.push(
      'audit.allowMemoryWithoutPg=true 显式放行非 local 内存降级；重启即失，仅限内网联调，禁止生产开启',
    );
  }

  // ---- c7 段：只读内存投影 + AG-UI SSE 出口；默认关闭，启用时缺关键配置拒绝启动 ----
  const c7Raw = isPlainObject(cfg.c7) ? cfg.c7 : {};
  const c7NatsRaw = isPlainObject(lookup(c7Raw, 'nats')) ? lookup(c7Raw, 'nats') : {};
  const c7Enabled = Boolean(lookup(c7Raw, 'enabled') ?? false);
  const c7InternalToken = String(lookup(c7Raw, 'internalToken') ?? '');
  const c7OrgId = String(lookup(c7Raw, 'orgId') ?? '');
  const c7NatsUrl = String(lookup(c7NatsRaw, 'url') ?? 'nats://127.0.0.1:4222');
  const c7Stream = String(lookup(c7NatsRaw, 'stream') ?? 'DSH_SESSIONS');
  const c7SubjectPrefix = String(lookup(c7NatsRaw, 'subjectPrefix') ?? 'dsh.session');
  const c7ConnectTimeoutMs = positiveInt(lookup(c7NatsRaw, 'connectTimeoutMs'), 5000, 'c7.nats.connectTimeoutMs');
  const c7ReconnectWaitMs = positiveInt(lookup(c7NatsRaw, 'reconnectWaitMs'), 500, 'c7.nats.reconnectWaitMs');
  const c7MaxReconnectAttempts = nonNegativeInt(
    lookup(c7NatsRaw, 'maxReconnectAttempts'),
    10,
    'c7.nats.maxReconnectAttempts',
  );
  const c7ConsumeMaxMessages = positiveInt(lookup(c7NatsRaw, 'consumeMaxMessages'), 1000, 'c7.nats.consumeMaxMessages');
  const c7CatchUpTimeoutMs = positiveInt(lookup(c7NatsRaw, 'catchUpTimeoutMs'), 5000, 'c7.nats.catchUpTimeoutMs');
  const c7MaxEventsPerSession = positiveInt(
    lookup(c7Raw, 'maxEventsPerSession'),
    10_000,
    'c7.maxEventsPerSession',
  );
  const c7MaxProjectedEventsPerSession = positiveInt(
    lookup(c7Raw, 'maxProjectedEventsPerSession'),
    20_000,
    'c7.maxProjectedEventsPerSession',
  );
  const c7DeltaPageSize = positiveInt(lookup(c7Raw, 'deltaPageSize'), 100, 'c7.deltaPageSize');
  const c7MaxDeltaPageSize = positiveInt(lookup(c7Raw, 'maxDeltaPageSize'), 500, 'c7.maxDeltaPageSize');
  if (c7DeltaPageSize > c7MaxDeltaPageSize) {
    throw new ConfigError('c7.deltaPageSize 不能大于 c7.maxDeltaPageSize');
  }
  const c7HeartbeatMs = nonNegativeInt(lookup(c7Raw, 'heartbeatMs'), 15_000, 'c7.heartbeatMs');
  const c7MaxFrameChars = positiveInt(lookup(c7Raw, 'maxFrameChars'), 512 * 1024, 'c7.maxFrameChars');
  const c7AllowedToolNames = stringListAllowingEmpty(
    lookup(c7Raw, 'allowedToolNames'),
    [],
    'c7.allowedToolNames',
  );
  const c7AllowedArgumentKeys = stringListAllowingEmpty(
    lookup(c7Raw, 'allowedArgumentKeys'),
    [],
    'c7.allowedArgumentKeys',
  );
  const c7Warnings: string[] = [];
  if (c7Enabled) {
    if (!c7InternalToken) {
      throw new ConfigError('c7.enabled=true 但 c7.internalToken 为空；必须注入独立 C7 内部令牌');
    }
    if (/\s/.test(c7InternalToken)) {
      throw new ConfigError('c7.internalToken 不能包含空白字符');
    }
    if (!c7OrgId) {
      throw new ConfigError('c7.enabled=true 但 c7.orgId 为空；必须注入可信单租户映射');
    }
    if (!c7NatsUrl.trim()) {
      throw new ConfigError('c7.enabled=true 但 c7.nats.url 为空');
    }
    if (!/^(nats|tls):\/\//.test(c7NatsUrl)) {
      throw new ConfigError(`c7.nats.url 非法：${c7NatsUrl}（需 nats:// 或 tls://）`);
    }
    for (const [field, value] of [
      ['c7.nats.stream', c7Stream],
      ['c7.nats.subjectPrefix', c7SubjectPrefix],
    ] as const) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) {
        throw new ConfigError(`${field} 非法：${value}`);
      }
    }
    c7Warnings.push(
      'C7 只读内存投影：NATS JetStream 为唯一真相源，进程重启后需 replay；C7 不落盘、不写回',
    );
    c7Warnings.push(
      'C7 session owner 来自进程内 SessionService 句柄；无持久 session registry，重启后未重新 open 的 session 将 fail-closed 404',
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
      agentPresetDefault: String(pick(cfg.engine, 'agentPresetDefault', '')).trim(),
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
      apiKey: facadeApiKey,
      warnings: facadeWarnings,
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
    fourlib: {
      pg: {
        enabled: fourlibPgEnabled,
        url: fourlibPgUrl,
        poolMax: fourlibPgPoolMax,
      },
    },
    gateway: {
      mnemon: { endpoint: mnemonEndpoint, timeoutMs: mnemonTimeoutMs, token: mnemonToken },
      mem0: { endpoint: mem0Endpoint, apiKeyRef: mem0ApiKeyRef, timeoutMs: mem0TimeoutMs },
      knowledge: knowledgeRemote,
      rule: ruleRemote,
      param: paramRemote,
      context: { maxMemory, maxKnowledge, maxRules, maxValueChars },
      warnings: gatewayWarnings,
    },
    mcp: {
      fragment: { hmacSecret },
      endpointWhitelist,
      tokenRefNamespaceWhitelist,
      derivedTokenTtlMs,
      bind: { platformToolAllowlist },
      warnings: mcpWarnings,
    },
    archive: {
      store: {
        type: storeType as 'local' | 'minio',
        localPath: archiveLocalPath,
        endpoint: archiveEndpoint,
        bucket: archiveBucket,
        accessKey: archiveAccessKey,
        secretKey: archiveSecretKey,
        secretRef: archiveSecretRef,
        region: archiveRegion,
        prefix: archivePrefix,
      },
      maxArchiveBytes,
      retainedGenerations,
      workspaceRoot: archiveWorkspaceRoot,
      stateRoot: archiveStateRoot,
      internalToken,
      restoreRetryIntervalMs,
      restoreMaxAttempts,
      warnings: archiveWarnings,
    },
    audit: {
      pg: {
        enabled: auditPgEnabled,
        url: auditPgUrl,
        poolMax: auditPgPoolMax,
        retentionDays: auditRetentionDays,
        pruneIntervalHours: auditPruneIntervalHours,
        partitionByMonth: auditPartitionByMonth,
        redactKeys: auditRedactKeys,
      },
      memory: {
        enabled: auditMemoryEnabled,
        capacity: auditMemoryCapacity,
      },
      ingestToken,
      adminToken,
      allowNoAuth,
      allowMemoryWithoutPg,
      warnings: auditWarnings,
    },
    c7: {
      enabled: c7Enabled,
      internalToken: c7InternalToken,
      orgId: c7OrgId,
      nats: {
        url: c7NatsUrl,
        stream: c7Stream,
        subjectPrefix: c7SubjectPrefix,
        connectTimeoutMs: c7ConnectTimeoutMs,
        reconnectWaitMs: c7ReconnectWaitMs,
        maxReconnectAttempts: c7MaxReconnectAttempts,
        consumeMaxMessages: c7ConsumeMaxMessages,
        catchUpTimeoutMs: c7CatchUpTimeoutMs,
      },
      maxEventsPerSession: c7MaxEventsPerSession,
      maxProjectedEventsPerSession: c7MaxProjectedEventsPerSession,
      deltaPageSize: c7DeltaPageSize,
      maxDeltaPageSize: c7MaxDeltaPageSize,
      heartbeatMs: c7HeartbeatMs,
      maxFrameChars: c7MaxFrameChars,
      allowedToolNames: c7AllowedToolNames,
      allowedArgumentKeys: c7AllowedArgumentKeys,
      warnings: c7Warnings,
    },
  };
}
