import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { SchedulerConfig } from './types.js';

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

/** 键名规范化：大小写不敏感，并去掉下划线/连字符，使 camelCase 与 snake_case 写法互认。 */
function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, '');
}

/** 在 base 中找与 key 规范化后同形的既有键名；找不到则原样返回 key。 */
function canonicalKey(baseObj: Plain, key: string): string {
  const target = normalizeKey(key);
  for (const k of Object.keys(baseObj)) {
    if (normalizeKey(k) === target) return k;
  }
  return key;
}

/** 深合并：overlay 覆盖 base，数组整体替换；键名规范化后归并。 */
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

/** 环境变量段名转 camelCase：EXTERNAL_HOST → externalHost，WARM_POOL → warmPool。 */
function toCamel(segment: string): string {
  const parts = segment.toLowerCase().split('_').filter(Boolean);
  return parts.map((p, i) => (i === 0 ? p : p.charAt(0).toUpperCase() + p.slice(1))).join('');
}

/**
 * 环境变量覆盖：DSH__K8S__EXTERNAL_HOST / DSH__SCHEDULER__K8S__ARCHIVEPLATFORMURL 层级下沉。
 * 本服务配置树无顶层 `scheduler` 段；前缀 `SCHEDULER`（对应 base.yaml 的 `scheduler:` 分组）
 * 视为别名段自动剥离。键名大小写/下划线不敏感归并，详见 deepMerge。
 */
export function applyEnvOverrides(config: SchedulerConfig, envVars: Record<string, string | undefined>): SchedulerConfig {
  let result: Plain = JSON.parse(JSON.stringify(config));
  for (const [name, value] of Object.entries(envVars)) {
    if (!name.startsWith('DSH__') || value === undefined) continue;
    let segments = name.slice('DSH__'.length).split('__').filter(Boolean);
    if (segments[0] && segments[0].toLowerCase() === 'scheduler') segments = segments.slice(1);
    const path = segments.map(toCamel);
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
  return result as unknown as SchedulerConfig;
}

function readYaml(path: string): Plain {
  if (!existsSync(path)) return {};
  const parsed = parseYaml(readFileSync(path, 'utf8'));
  return isPlainObject(parsed) ? parsed : {};
}

const DEFAULTS: SchedulerConfig = {
  app: { name: 'dsh-scheduler', env: 'base' },
  server: { host: '0.0.0.0', port: 8200 },
  logging: { level: 'info' },
  token: '',
  warmPool: { min: 0, max: 8, size: 8 },
  autoscaler: {
    enabled: true,
    scaleUpQueueThreshold: 1,
    scaleUpWatermark: 0.75,
    scaleDownWatermark: 0.25,
    scaleUpStep: 2,
    scaleDownStep: 1,
    scaleUpCooldownSeconds: 30,
    scaleDownCooldownSeconds: 120,
    scaleUpStreak: 1,
    scaleDownStreak: 3,
  },
  sessionPod: {
    idleTtlSeconds: 900,
    reapIntervalSeconds: 30,
    maxSessionsPerUser: 4,
    globalMaxSessions: 8,
    queueMax: 8,
    busyLockTimeoutSeconds: 120,
    queueRetryAfterSeconds: 30,
  },
  http: { maxBodyBytes: 1 << 20 },
  k8s: {
    mode: 'incluster',
    kubeconfigPath: '',
    namespace: 'dsh-engine',
    deploymentName: 'warmpool',
    enginePort: 8100,
    externalHost: '',
    probeIntervalSeconds: 15,
    probeTimeoutMs: 3000,
    probeConcurrency: 1,
    probeFailureThreshold: 2,
    apiTimeoutMs: 5000,
    kubectlTimeoutMs: 180_000,
    reconcileIntervalSeconds: 10,
    statePath: '/data/scheduler-state.json',
    revision: 'phase1-v1',
    image: 'dsh-engine:phase1-v1',
    cpuRequest: '500m',
    memoryRequest: '512Mi',
    cpuLimit: '2',
    memoryLimit: '2Gi',
    secretName: 'dsh-engine-secret',
    archivePlatformUrl: '',
    kubectlCmd: 'kubectl',
  },
};

export interface LoadConfigOptions {
  configDir: string;
  env: string;
  envVars?: Record<string, string | undefined>;
}

export function loadConfig(options: LoadConfigOptions): SchedulerConfig {
  const dir = isAbsolute(options.configDir) ? options.configDir : join(process.cwd(), options.configDir);
  const basePath = join(dir, 'base.yaml');
  const base = readYaml(basePath);
  const overlay = readYaml(join(dir, `${options.env}.yaml`));

  // 只取 scheduler 段（本服务归属），server/app/logging 取顶层；其余段归其他工作线。
  const merged = deepMerge(base, overlay);
  const scheduler = isPlainObject(merged.scheduler) ? merged.scheduler : {};
  const warmPool = isPlainObject(scheduler.warmPool) ? scheduler.warmPool : {};
  const autoscaler = isPlainObject(scheduler.autoscaler) ? scheduler.autoscaler : {};
  const sessionPod = isPlainObject(scheduler.sessionPod) ? scheduler.sessionPod : {};
  const http = isPlainObject(scheduler.http) ? scheduler.http : {};
  const k8s = isPlainObject(scheduler.k8s) ? scheduler.k8s : {};

  const config: SchedulerConfig = {
    app: { name: String(pick(base, 'name', DEFAULTS.app.name)), env: options.env },
    server: {
      host: String(pick(merged.server, 'host', DEFAULTS.server.host)),
      port: Number(pick(merged.server, 'port', DEFAULTS.server.port)),
    },
    logging: { level: String(pick(merged.logging, 'level', DEFAULTS.logging.level)) },
    token: String(pick(scheduler, 'token', '')),
    warmPool: {
      min: Number(pick(warmPool, 'min', DEFAULTS.warmPool.min)),
      max: Number(pick(warmPool, 'max', DEFAULTS.warmPool.max)),
      size: Number(pick(warmPool, 'size', DEFAULTS.warmPool.size)),
    },
    autoscaler: {
      enabled: pick(autoscaler, 'enabled', DEFAULTS.autoscaler.enabled) !== false,
      scaleUpQueueThreshold: Number(pick(autoscaler, 'scaleUpQueueThreshold', DEFAULTS.autoscaler.scaleUpQueueThreshold)),
      scaleUpWatermark: Number(pick(autoscaler, 'scaleUpWatermark', DEFAULTS.autoscaler.scaleUpWatermark)),
      scaleDownWatermark: Number(pick(autoscaler, 'scaleDownWatermark', DEFAULTS.autoscaler.scaleDownWatermark)),
      scaleUpStep: Number(pick(autoscaler, 'scaleUpStep', DEFAULTS.autoscaler.scaleUpStep)),
      scaleDownStep: Number(pick(autoscaler, 'scaleDownStep', DEFAULTS.autoscaler.scaleDownStep)),
      scaleUpCooldownSeconds: Number(pick(autoscaler, 'scaleUpCooldownSeconds', DEFAULTS.autoscaler.scaleUpCooldownSeconds)),
      scaleDownCooldownSeconds: Number(pick(autoscaler, 'scaleDownCooldownSeconds', DEFAULTS.autoscaler.scaleDownCooldownSeconds)),
      scaleUpStreak: Number(pick(autoscaler, 'scaleUpStreak', DEFAULTS.autoscaler.scaleUpStreak)),
      scaleDownStreak: Number(pick(autoscaler, 'scaleDownStreak', DEFAULTS.autoscaler.scaleDownStreak)),
    },
    sessionPod: {
      idleTtlSeconds: Number(pick(sessionPod, 'idleTtlSeconds', DEFAULTS.sessionPod.idleTtlSeconds)),
      reapIntervalSeconds: Number(pick(sessionPod, 'reapIntervalSeconds', DEFAULTS.sessionPod.reapIntervalSeconds)),
      maxSessionsPerUser: Number(pick(sessionPod, 'maxSessionsPerUser', DEFAULTS.sessionPod.maxSessionsPerUser)),
      globalMaxSessions: Number(pick(sessionPod, 'globalMaxSessions', DEFAULTS.sessionPod.globalMaxSessions)),
      queueMax: Number(pick(sessionPod, 'queueMax', DEFAULTS.sessionPod.queueMax)),
      busyLockTimeoutSeconds: Number(pick(sessionPod, 'busyLockTimeoutSeconds', DEFAULTS.sessionPod.busyLockTimeoutSeconds)),
      queueRetryAfterSeconds: Number(pick(sessionPod, 'queueRetryAfterSeconds', DEFAULTS.sessionPod.queueRetryAfterSeconds)),
    },
    http: {
      maxBodyBytes: Number(pick(http, 'maxBodyBytes', DEFAULTS.http.maxBodyBytes)),
    },
    k8s: {
      ...DEFAULTS.k8s,
      ...(k8s as Record<string, unknown>),
      probeConcurrency: Number(pick(k8s, 'probeConcurrency', DEFAULTS.k8s.probeConcurrency)),
      apiTimeoutMs: Number(pick(k8s, 'apiTimeoutMs', DEFAULTS.k8s.apiTimeoutMs)),
      kubectlTimeoutMs: Number(pick(k8s, 'kubectlTimeoutMs', DEFAULTS.k8s.kubectlTimeoutMs)),
      archivePlatformUrl: String(pick(k8s, 'archivePlatformUrl', DEFAULTS.k8s.archivePlatformUrl)),
    } as SchedulerConfig['k8s'],
  };

  const envConfig = applyEnvOverrides(config, options.envVars ?? {});
  validate(envConfig);
  return envConfig;
}

function pick<T>(obj: unknown, key: string, fallback: T): T {
  const value = isPlainObject(obj) ? obj[key] : undefined;
  return (value === undefined ? fallback : value) as T;
}

/**
 * 鉴权启动守卫结果：
 * - ok：token 已配置；
 * - warn-local-empty：local 环境空 token，允许启动但打 WARN；
 * - fail-nonlocal-empty：非 local 环境空 token，fail-fast 拒绝启动。
 */
export type TokenGuardResult = 'ok' | 'warn-local-empty' | 'fail-nonlocal-empty';

/** 鉴权 token 启动守卫判定（环境口径沿用 cfg.app.env，与 externalHost 守卫一致）。 */
export function evaluateTokenGuard(cfg: SchedulerConfig): TokenGuardResult {
  if (cfg.token && cfg.token.trim()) return 'ok';
  return cfg.app.env === 'local' ? 'warn-local-empty' : 'fail-nonlocal-empty';
}

function validate(cfg: SchedulerConfig): void {
  const { port } = cfg.server;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError(`server.port 非法：${String(port)}`);
  const { min, max, size } = cfg.warmPool;
  if (min < 0 || max < min || size < min || size > max) {
    throw new ConfigError(`warmPool 非法：min=${min} max=${max} size=${size}`);
  }
  const a = cfg.autoscaler;
  if (a.scaleUpQueueThreshold < 0) throw new ConfigError('autoscaler.scaleUpQueueThreshold 不能为负');
  if (!(a.scaleUpWatermark >= 0 && a.scaleUpWatermark <= 1)) throw new ConfigError('autoscaler.scaleUpWatermark 必须落在 [0,1]');
  if (!(a.scaleDownWatermark >= 0 && a.scaleDownWatermark <= 1)) throw new ConfigError('autoscaler.scaleDownWatermark 必须落在 [0,1]');
  if (a.scaleDownWatermark >= a.scaleUpWatermark) throw new ConfigError('autoscaler.scaleDownWatermark 必须小于 scaleUpWatermark');
  if (a.scaleUpStep < 1) throw new ConfigError('autoscaler.scaleUpStep 不能小于 1');
  if (a.scaleDownStep < 1) throw new ConfigError('autoscaler.scaleDownStep 不能小于 1');
  if (a.scaleUpCooldownSeconds < 0) throw new ConfigError('autoscaler.scaleUpCooldownSeconds 不能为负');
  if (a.scaleDownCooldownSeconds < 0) throw new ConfigError('autoscaler.scaleDownCooldownSeconds 不能为负');
  if (a.scaleUpStreak < 1) throw new ConfigError('autoscaler.scaleUpStreak 不能小于 1');
  if (a.scaleDownStreak < 1) throw new ConfigError('autoscaler.scaleDownStreak 不能小于 1');
  if (cfg.sessionPod.idleTtlSeconds < 0) throw new ConfigError('sessionPod.idleTtlSeconds 不能为负');
  if (cfg.sessionPod.reapIntervalSeconds < 1) throw new ConfigError('sessionPod.reapIntervalSeconds 不能小于 1');
  if (cfg.sessionPod.maxSessionsPerUser < 1) throw new ConfigError('sessionPod.maxSessionsPerUser 不能小于 1');
  if (cfg.sessionPod.globalMaxSessions < 1) throw new ConfigError('sessionPod.globalMaxSessions 不能小于 1');
  if (cfg.sessionPod.queueMax < 0) throw new ConfigError('sessionPod.queueMax 不能为负');
  if (cfg.sessionPod.busyLockTimeoutSeconds < 1) throw new ConfigError('sessionPod.busyLockTimeoutSeconds 不能小于 1');
  if (cfg.k8s.probeConcurrency < 1) throw new ConfigError('k8s.probeConcurrency 不能小于 1');
  if (cfg.k8s.apiTimeoutMs < 1) throw new ConfigError('k8s.apiTimeoutMs 不能小于 1');
  if (cfg.k8s.kubectlTimeoutMs < 1) throw new ConfigError('k8s.kubectlTimeoutMs 不能小于 1');
  if (cfg.http.maxBodyBytes < 1) throw new ConfigError('http.maxBodyBytes 不能小于 1');
  if (!cfg.k8s.externalHost && cfg.app.env !== 'local') {
    throw new ConfigError('k8s.externalHost 必填（engineUrl 对外可达地址，禁止写死）');
  }
  if (evaluateTokenGuard(cfg) === 'fail-nonlocal-empty') {
    throw new ConfigError('token 为空：非 local 环境必须配置 X-Scheduler-Token（Secret/环境注入）');
  }
}

export function resolveConfigDir(): string {
  if (process.env.DSH_CONFIG_DIR) return process.env.DSH_CONFIG_DIR;
  // dist/config → dist → scheduler → packages → 仓库根（与 platform-core 同层级约定）
  return join(__dirname, '..', '..', '..', '..', 'config');
}

export function resolveEnvName(): string {
  return process.env.DSH_ENV ?? 'local';
}
