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
  /** B29-I60：identity / org / butler / events 四组装配面（默认全关，见上方注释块）。 */
  identity: IdentitySurfaceConfig;
  org: OrgSurfaceConfig;
  butler: ButlerSurfaceConfig;
  events: EventsSurfaceConfig;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/* ───────────────────── B29-I60：三组「装配开关」的配置面 ───────────────────── */
/**
 * 从 I60 起，`identity` / `org` / `butler` / `events` 四个**装配面**也进 `PlatformConfig`。
 *
 * 为什么现在才补：这四组的运行时（I18 / I28 / I46 / I35）当初都是**直接读 `process.env`**
 * 的纯函数（`createIdentityRuntime` / `createOrgRuntime` / `parseButlerConfig` / `parseEventsConfig`），
 * 谁也没进 config schema——因为那时 config.loader 不在各自白名单里。I60 是那个白名单。
 *
 * 这里的口径**刻意只有三件事**，不多做：
 *   1. **写默认值**（与各面 `parseXxxConfig` 的默认值逐字相同，改一处必须改两处）；
 *   2. **给部署 yaml 一份权威键名清单**（导出的 `*_ENV_KEYS` 常量，`deploy-keys.test.ts` 拿它当闸）；
 *   3. **只在本面对"显式开启却缺料"时 fail-fast**（enabled=true 但缺 PG/私钥）——
 *      默认全关，所以既有 local/test 部署的启动行为一字不变。
 *
 * **不在这里重算运行时**：运行时仍读 env，`PlatformConfig` 只负责"说出它读了什么"。
 */
export interface IdentitySurfaceConfig {
  enabled: boolean;
  pg: { url: string; poolMax: number };
  es256: { kid: string; privateKey: string; publicKey: string };
  portal: { url: string; jwtSecret: string; maxTokenAgeSeconds: number };
  /** `DSH__IDENTITY__CLIENTSCOPES` 的白名单（服务凭据可用 scope，收敛不放大）。 */
  clientScopes: Record<string, string[]>;
  warnings: string[];
}

export interface OrgSurfaceConfig {
  enabled: boolean;
  pg: { url: string; poolMax: number };
  /** `/v1/orgs`、`/v1/presets`、`/v1/tasks` 的静态令牌；空 = 三个控制器一律 401（fail-closed）。 */
  token: string;
  uid: string;
  /** 空串 = 主体不绑组织（服务主体语义）。 */
  orgId: string;
  warnings: string[];
}

export interface ButlerSurfaceConfig {
  enabled: boolean;
  nats: { url: string };
  ticker: { enabled: boolean; intervalMs: number };
  limits: { maxConcurrentOrgs: number; maxWakesPerHour: number; maxWakeAttempts: number };
  /** 空数组 = 不限制（`BUTLER_ORG_ALLOWLIST` 未配置时）。 */
  orgAllowList: string[];
  selfPrincipals: string[];
  mcpServiceToken: string;
  tickerToken: string;
  pg: { url: string; poolMax: number };
  /** 管家显式模型 id（env `BUTLER_AGENT_MODEL`；模型一级取值，空串 = 未配）。 */
  agentModel: string;
  warnings: string[];
}

export interface EventsSurfaceConfig {
  enabled: boolean;
  natsUrl: string;
  token: string;
  uid: string;
  orgId: string;
  connectTimeoutMs: number;
  ensureStreamAttempts: number;
  warnings: string[];
}

/**
 * 四组装配面读的 env 键（**只读常量，不参与运行**）。
 *
 * 唯一用途：`deploy-keys.test.ts` 拿它和 `deploy/platform-core/01-config.yaml` / `02-secret.yaml`
 * 逐键对账——**这是"演示当天起不来"的最后一道闸**。改运行时键名必须同时改这里和两个 yaml。
 */
export const IDENTITY_ENV_KEYS = [
  'DSH__IDENTITY__ENABLED',
  'DSH__IDENTITY__PG__URL',
  'DSH__IDENTITY__PG__POOLMAX',
  'DSH__IDENTITY__ES256_PRIVATEKEY',
  'DSH__IDENTITY__ES256_PUBLICKEY',
  'DSH__IDENTITY__ES256_KID',
  'DSH__IDENTITY__CLIENTSCOPES',
  'DSH__AUTH__PORTALJWTSECRET',
  'DSH__AUTH__PORTALURL',
  'DSH__AUTH__MAXTOKENAGESECONDS',
] as const;

export const ORG_ENV_KEYS = [
  'DSH__ORG__ENABLED',
  'DSH__ORG__PG__URL',
  'DSH__ORG__PG__POOLMAX',
  'DSH__ORG__TOKEN',
  'DSH__ORG__UID',
  'DSH__ORG__ORGID',
] as const;

export const BUTLER_ENV_KEYS = [
  'BUTLER_ENABLED',
  'BUTLER_NATS_URL',
  'BUTLER_TICKER_ENABLED',
  'BUTLER_TICKER_INTERVAL_MS',
  'BUTLER_MAX_CONCURRENT_ORGS',
  'BUTLER_MAX_WAKES_PER_HOUR',
  'BUTLER_MAX_WAKE_ATTEMPTS',
  'BUTLER_ORG_ALLOWLIST',
  'BUTLER_SELF_PRINCIPALS',
  'DSH_MCP_SERVICE_TOKEN',
  'DSH_TICKER_TOKEN',
] as const;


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
function canonicalKey(base: Plain, key: string): string {  const target = normalizeKey(key);
  for (const k of Object.keys(base)) {
    if (normalizeKey(k) === target) return k;
  }
  return key;
}

/**
 * 扁平表的键：把点也算进归一化里（`a.b` 与 `a_b` 是同一把钥匙）。
 * 不这么做，env 落下的 `es256_privatekey` 与嵌套写法 `es256.privateKey` 会各查各的。
 */
function flatKey(path: string): string {
  return normalizeKey(path).replace(/\./g, '');
}

/**
 * 把一节配置压成「归一化点路径 → 值」的扁平表（B29-I60）。
 *
 * 为什么需要它：`applyEnvOverrides` 只按 `__` 切段，`DSH__IDENTITY__ES256_PRIVATEKEY`
 * 落到的是**平键** `identity.es256_privatekey`，而 yaml 里写的是嵌套 `es256: {privateKey}`。
 * 两种形状归一后其实是同一个键，用这张表读就不会出现「配了却读到空」。
 */
function flattenNormalized(
  obj: unknown,
  prefix = '',
  out = new Map<string, unknown>(),
): Map<string, unknown> {
  if (!isPlainObject(obj)) return out;
  for (const [key, value] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (isPlainObject(value)) {
      flattenNormalized(value, path, out);
      continue;
    }
    const normalized = flatKey(path);
    if (!out.has(normalized)) out.set(normalized, value);
  }
  return out;
}

/**
 * 扁平表取值：表里的键是「归一化点路径」，查询侧也必须同样归一，
 * 否则 `es256.privateKey` 与 env 落下的 `es256_privatekey` 会各查各的。
 */
function fget(flat: Map<string, unknown>, path: string): unknown {
  return flat.get(flatKey(path));
}

/**
 * butler 这一组读的是 `BUTLER_*`（I46 历史口径），不归 `DSH__` 前缀管，
 * 所以 `applyEnvOverrides` 收不到；这里补一次，让 `cfg.butler` 与运行时看到的一致。
 */
function absorbButlerEnv(cfg: Plain, envVars: Record<string, string | undefined>): Plain {
  const read = (name: string): string | undefined => {
    const raw = envVars[name];
    return raw === undefined || raw.trim() === '' ? undefined : raw;
  };
  const patch: Record<string, unknown> = {};
  const put = (target: string, name: string): void => {
    const value = read(name);
    if (value !== undefined) patch[target] = value;
  };
  put('enabled', 'BUTLER_ENABLED');
  put('nats.url', 'BUTLER_NATS_URL');
  put('ticker.enabled', 'BUTLER_TICKER_ENABLED');
  put('ticker.intervalMs', 'BUTLER_TICKER_INTERVAL_MS');
  put('limits.maxConcurrentOrgs', 'BUTLER_MAX_CONCURRENT_ORGS');
  put('limits.maxWakesPerHour', 'BUTLER_MAX_WAKES_PER_HOUR');
  put('limits.maxWakeAttempts', 'BUTLER_MAX_WAKE_ATTEMPTS');
  put('orgAllowList', 'BUTLER_ORG_ALLOWLIST');
  put('selfPrincipals', 'BUTLER_SELF_PRINCIPALS');
  put('mcpServiceToken', 'DSH_MCP_SERVICE_TOKEN');
  put('tickerToken', 'DSH_TICKER_TOKEN');
  put('agentModel', 'BUTLER_AGENT_MODEL');
  // 与 `parseButlerConfig` 一致：butler 的库就是会话库
  const sessionPgUrl = read('DSH__SESSION__PG__URL');
  if (sessionPgUrl !== undefined) patch['pg.url'] = sessionPgUrl;

  const merged: Plain = { ...(isPlainObject(cfg.butler) ? cfg.butler : {}) };
  for (const [path, value] of Object.entries(patch)) {
    const segments = path.split('.');
    let cursor: Plain = merged;
    segments.forEach((segment, index) => {
      if (index === segments.length - 1) {
        // yaml 里显式写了的非空值优先，env 只补缺
        const current = cursor[segment];
        if (current === undefined || current === null || current === '') cursor[segment] = value;
        return;
      }
      if (!isPlainObject(cursor[segment])) cursor[segment] = {};
      cursor = cursor[segment] as Plain;
    });
  }
  return { ...cfg, butler: merged };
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
  // `BUTLER_*` 不在 `DSH__` 前缀下，`applyEnvOverrides` 收不到，单独补（B29-I60）
  merged = absorbButlerEnv(merged, options.envVars ?? {});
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

  // ================= B29-I60：四组装配面的配置面（默认全关） =================
  //
  // 读法统一走 `flattenNormalized`：yaml 里写嵌套（`es256: {privateKey}`）与 env 覆盖
  // 留下的"单下划线平键"（`DSH__IDENTITY__ES256_PRIVATEKEY` → `identity.es256_privatekey`）
  // 归一后是同一个键。不这么做就会踩「yaml 有值但 loader 读不到」的假空值，
  // 进而触发下面 enabled=true 的 fail-fast，把好好一个 Pod 拒在启动门口。
  const identityFlat = flattenNormalized(cfg.identity, 'identity');
  const orgFlat = flattenNormalized(cfg.org, 'org');
  const butlerFlat = flattenNormalized(cfg.butler, 'butler');
  const eventsFlat = flattenNormalized(cfg.events, 'events');

  // ---- identity（I18 装配；缺 PG 或 ES256 私钥时该面 dormant，不拒启动）----
  //
  // 门户三件套的**权威 env 是 `DSH__AUTH__*`**（I13/I14 就是这么读的），
  // 所以这里先认 `identity.portal.*`，再回落 `auth.*`——两处都写时前者优先。
  const identityRaw = isPlainObject(cfg.identity) ? cfg.identity : {};
  const authFlat = flattenNormalized(cfg.auth, 'auth');
  const identityEnabled = Boolean(fget(identityFlat, 'identity.enabled') ?? false);
  const identityPgUrl = String(fget(identityFlat, 'identity.pg.url') ?? '');
  const identityPgPoolMax = positiveInt(
    fget(identityFlat, 'identity.pg.poolMax'),
    5,
    'identity.pg.poolMax',
  );
  const identityKid = String(fget(identityFlat, 'identity.es256.kid') ?? 'dsh-1');
  const identityPrivateKey = String(fget(identityFlat, 'identity.es256.privateKey') ?? '');
  const identityPublicKey = String(fget(identityFlat, 'identity.es256.publicKey') ?? '');
  const identityPortalUrl = String(
    fget(identityFlat, 'identity.portal.url') ??
      fget(authFlat, 'auth.portalUrl') ??
      'http://portal.dsh23.svc.cluster.local:3080',
  );
  const identityPortalSecret = String(
    fget(identityFlat, 'identity.portal.jwtSecret') ?? fget(authFlat, 'auth.portalJwtSecret') ?? '',
  );
  const identityMaxTokenAgeSeconds = positiveInt(
    fget(identityFlat, 'identity.portal.maxTokenAgeSeconds') ?? fget(authFlat, 'auth.maxTokenAgeSeconds'),
    300,
    'identity.portal.maxTokenAgeSeconds',
  );
  const identityClientScopesRaw =
    lookup(identityRaw, 'clientScopes') ?? fget(identityFlat, 'identity.clientScopes');
  const identityClientScopes: Record<string, string[]> = {};
  const absorbScopes = (source: unknown): void => {
    for (const [clientId, scopes] of Object.entries(source as Record<string, unknown>)) {
      if (!Array.isArray(scopes) || scopes.some((scope) => typeof scope !== 'string')) {
        throw new ConfigError(`identity.clientScopes.${clientId} 必须是字符串数组`);
      }
      identityClientScopes[clientId] = [...(scopes as string[])];
    }
  };
  if (typeof identityClientScopesRaw === 'string' && identityClientScopesRaw.trim() !== '') {
    let parsedScopes: unknown;
    try {
      parsedScopes = JSON.parse(identityClientScopesRaw);
    } catch (error) {
      throw new ConfigError(`identity.clientScopes 不是合法 JSON：${String(error)}`);
    }
    if (!isPlainObject(parsedScopes)) {
      throw new ConfigError('identity.clientScopes 必须是对象（{"<clientId>":["event:write"]}）');
    }
    absorbScopes(parsedScopes);
  } else if (isPlainObject(identityClientScopesRaw)) {
    absorbScopes(identityClientScopesRaw);
  }
  const identityWarnings: string[] = [];
  if (identityEnabled && !identityPgUrl.trim()) {
    throw new ConfigError('identity.enabled=true 但 identity.pg.url 为空（DSH__IDENTITY__PG__URL）');
  }
  if (identityEnabled && !identityPrivateKey.trim()) {
    throw new ConfigError(
      'identity.enabled=true 但 identity.es256.privateKey 为空（DSH__IDENTITY__ES256_PRIVATEKEY）',
    );
  }
  if (identityEnabled && !identityPortalSecret.trim()) {
    identityWarnings.push(
      'identity.portal.jwtSecret 为空：/v1/auth/exchange 会 dormant（门户令牌换不出平台令牌）',
    );
  }

  // ---- org（I28 装配；缺 PG 则该面 dormant，三个控制器不挂）----
  const orgEnabled = Boolean(fget(orgFlat, 'org.enabled') ?? false);
  const orgPgUrl = String(fget(orgFlat, 'org.pg.url') ?? '');
  const orgPgPoolMax = positiveInt(fget(orgFlat, 'org.pg.poolMax'), 5, 'org.pg.poolMax');
  const orgToken = String(fget(orgFlat, 'org.token') ?? '');
  const orgUid = String(fget(orgFlat, 'org.uid') ?? 'u-org-admin');
  const orgOrgId = String(fget(orgFlat, 'org.orgId') ?? '');
  const orgWarnings: string[] = [];
  if (orgEnabled && !orgPgUrl.trim()) {
    throw new ConfigError('org.enabled=true 但 org.pg.url 为空（DSH__ORG__PG__URL）');
  }
  if (orgEnabled && !orgToken) {
    orgWarnings.push('org.token 为空：/v1/orgs、/v1/presets、/v1/tasks 一律 401（fail-closed）');
  }
  if (orgEnabled && !orgOrgId) {
    orgWarnings.push('org.orgId 为空：组织主体不绑定组织，跨组织请求不做 403 拦截（仅演示期）');
  }

  // ---- butler（I46；与 `parseButlerConfig` 的默认值逐字相同）----
  // 注意这一组是 `BUTLER_*` 前缀（不是 DSH__），`applyEnvOverrides` 不收；
  // `loadConfig` 里用 `absorbButlerEnv` 把它们先写进 cfg.butler，这里才读得到。
  const butlerEnabled = Boolean(fget(butlerFlat, 'butler.enabled') ?? false);
  const butlerNatsUrl = String(fget(butlerFlat, 'butler.nats.url') ?? 'nats://127.0.0.1:4222');
  const butlerTickerEnabled = Boolean(fget(butlerFlat, 'butler.ticker.enabled') ?? true);
  const butlerTickerIntervalMs = positiveInt(
    fget(butlerFlat, 'butler.ticker.intervalMs'),
    15_000,
    'butler.ticker.intervalMs',
  );
  if (butlerTickerIntervalMs < 1_000) {
    throw new ConfigError(`butler.ticker.intervalMs 非法：${butlerTickerIntervalMs}（下限 1000，低于即忙轮询）`);
  }
  const butlerMaxConcurrentOrgs = positiveInt(
    fget(butlerFlat, 'butler.limits.maxConcurrentOrgs'),
    4,
    'butler.limits.maxConcurrentOrgs',
  );
  const butlerMaxWakesPerHour = positiveInt(
    fget(butlerFlat, 'butler.limits.maxWakesPerHour'),
    20,
    'butler.limits.maxWakesPerHour',
  );
  const butlerMaxWakeAttempts = positiveInt(
    fget(butlerFlat, 'butler.limits.maxWakeAttempts'),
    5,
    'butler.limits.maxWakeAttempts',
  );
  const butlerOrgAllowList = stringListAllowingEmpty(
    fget(butlerFlat, 'butler.orgAllowList'),
    [],
    'butler.orgAllowList',
  );
  const butlerSelfPrincipals = stringListAllowingEmpty(
    fget(butlerFlat, 'butler.selfPrincipals'),
    [],
    'butler.selfPrincipals',
  );
  const butlerMcpServiceToken = String(fget(butlerFlat, 'butler.mcpServiceToken') ?? '');
  const butlerTickerToken = String(fget(butlerFlat, 'butler.tickerToken') ?? '');
  const butlerPgUrl = String(fget(butlerFlat, 'butler.pg.url') ?? '');
  const butlerPgPoolMax = positiveInt(fget(butlerFlat, 'butler.pg.poolMax'), 5, 'butler.pg.poolMax');
  const butlerAgentModel = String(fget(butlerFlat, 'butler.agentModel') ?? '');
  const butlerWarnings: string[] = [];
  if (butlerEnabled && !butlerPgUrl.trim()) {
    throw new ConfigError('butler.enabled=true 但 butler.pg.url 为空（DSH__SESSION__PG__URL）');
  }
  if (butlerEnabled && !butlerTickerToken) {
    butlerWarnings.push('/v1/ticker/fire 令牌为空（DSH_TICKER_TOKEN）：手动触发一律 401');
  }
  if (butlerEnabled && !butlerMcpServiceToken) {
    butlerWarnings.push('/mcp 服务令牌为空（DSH_MCP_SERVICE_TOKEN）：工具面一律 401');
  }

  // ---- events（I35 装配；缺省 **开**——它是演示唯一的人工注入入口）----
  const eventsEnabled = Boolean(fget(eventsFlat, 'events.enabled') ?? true);
  const eventsNatsUrl = String(fget(eventsFlat, 'events.nats.url') ?? '');
  const eventsToken = String(fget(eventsFlat, 'events.token') ?? '');
  const eventsUid = String(fget(eventsFlat, 'events.uid') ?? 'u-events-writer');
  const eventsOrgId = String(fget(eventsFlat, 'events.orgId') ?? '');
  const eventsConnectTimeoutMs = positiveInt(
    fget(eventsFlat, 'events.connectTimeoutMs'),
    10_000,
    'events.connectTimeoutMs',
  );
  const eventsEnsureStreamAttempts = positiveInt(
    fget(eventsFlat, 'events.ensureStreamAttempts'),
    3,
    'events.ensureStreamAttempts',
  );
  const eventsWarnings: string[] = [];
  if (eventsEnabled && !eventsToken) {
    eventsWarnings.push(
      '/v1/events 令牌为空（DSH__EVENTS__TOKEN）：注入端点一律 401——演示时这就是"事件发不出去"',
    );
  }
  if (eventsEnabled && !eventsNatsUrl.trim()) {
    eventsWarnings.push(
      'events.nats.url 为空：运行时按 DSH__EVENTS__NATS__URL → BUTLER_NATS_URL → DSH__C7__NATS__URL → DSH__NATS__URL 回落，全空才用 127.0.0.1:4222',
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
    identity: {
      enabled: identityEnabled,
      pg: { url: identityPgUrl, poolMax: identityPgPoolMax },
      es256: { kid: identityKid, privateKey: identityPrivateKey, publicKey: identityPublicKey },
      portal: {
        url: identityPortalUrl,
        jwtSecret: identityPortalSecret,
        maxTokenAgeSeconds: identityMaxTokenAgeSeconds,
      },
      clientScopes: identityClientScopes,
      warnings: identityWarnings,
    },
    org: {
      enabled: orgEnabled,
      pg: { url: orgPgUrl, poolMax: orgPgPoolMax },
      token: orgToken,
      uid: orgUid,
      orgId: orgOrgId,
      warnings: orgWarnings,
    },
    butler: {
      enabled: butlerEnabled,
      nats: { url: butlerNatsUrl },
      ticker: { enabled: butlerTickerEnabled, intervalMs: butlerTickerIntervalMs },
      limits: {
        maxConcurrentOrgs: butlerMaxConcurrentOrgs,
        maxWakesPerHour: butlerMaxWakesPerHour,
        maxWakeAttempts: butlerMaxWakeAttempts,
      },
      orgAllowList: butlerOrgAllowList,
      selfPrincipals: butlerSelfPrincipals,
      mcpServiceToken: butlerMcpServiceToken,
      tickerToken: butlerTickerToken,
      pg: { url: butlerPgUrl, poolMax: butlerPgPoolMax },
      agentModel: butlerAgentModel,
      warnings: butlerWarnings,
    },
    events: {
      enabled: eventsEnabled,
      natsUrl: eventsNatsUrl,
      token: eventsToken,
      uid: eventsUid,
      orgId: eventsOrgId,
      connectTimeoutMs: eventsConnectTimeoutMs,
      ensureStreamAttempts: eventsEnsureStreamAttempts,
      warnings: eventsWarnings,
    },
  };
}
