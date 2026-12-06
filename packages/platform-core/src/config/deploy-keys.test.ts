/**
 * B29-I60 的两道闸（这是本条存在的理由，别删）：
 *
 * 1. **配置面键名 ↔ 部署 yaml 对账**：`01-config.yaml` / `02-secret.yaml` /
 *    `04-platform-core.yaml` 合起来必须能把 `config.loader.ts` 导出的
 *    `*_ENV_KEYS` 全部**送进容器**。演示当天"起不来"最常见的原因不是代码，
 *    而是 yaml 里少一个 env 键、或键名差一位（配置读到空串，运行时静默 dormant）。
 * 2. **Deployment 引用的 Secret 键必须存在**：`04` 里 `optional: false` 的
 *    `secretKeyRef` 只要有一个键不在 `02`，Pod 就永远起不来——I63 加
 *    `session-pg-url` 时漏了模板，本条补上并用用例钉住。
 *
 * `PENDING_DEPLOYMENT_ENV` 是**已知缺口登记表**：凭据已在 02-secret.yaml 里、但 04 还没挂成
 * env 的键必须登记在这里，用例会红着提醒"谁补 04 谁删表项"，不静默放行。
 * **B29-I60fix 已把这张表清空**（9 个键全部挂进 04）；`REQUIRED_SECRET_ENV` 接棒，
 * 反过来钉死"这 9 个 env 必须存在、且必须指到那把确定的 02 键"。
 */

import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseAllDocuments } from 'yaml';
import { EVENTS_ENV_KEYS } from '../org/events/events.module.js';
import {
  BUTLER_ENV_KEYS,
  IDENTITY_ENV_KEYS,
  ORG_ENV_KEYS,
  type PlatformConfig,
  loadConfig,
} from './config.loader.js';

// src/config → src → platform-core → packages → <repo root>/deploy/platform-core
// 用文件位置而不是 `process.cwd()`：从别的工作树借 node_modules 跑用例时 cwd 会变。
const DEPLOY_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../../../deploy/platform-core');

/** 一个 yaml 文件可能有多份文档（`---` 分隔），全部读出来。 */
function readYamlDocs(name: string): Record<string, unknown>[] {
  const text = readFileSync(join(DEPLOY_DIR, name), 'utf8');
  return parseAllDocuments(text)
    .map((doc) => doc.toJS() as Record<string, unknown>)
    .filter((doc) => doc !== null && typeof doc === 'object');
}

function readYaml(name: string, kind: string): Record<string, unknown> {
  const docs = readYamlDocs(name);
  const found = docs.filter((doc) => doc.kind === kind);
  expect(found.length, `${name} 里没有 kind=${kind} 的文档`).toBeGreaterThan(0);
  return found[0];
}

const configMap = readYaml('01-config.yaml', 'ConfigMap');
const secret = readYaml('02-secret.yaml', 'Secret');
const deployment = readYaml('04-platform-core.yaml', 'Deployment');

const configKeys = Object.keys((configMap.data as Record<string, string>) ?? {});
const secretKeys = Object.keys((secret.stringData as Record<string, string>) ?? {});

/** 04 里 `name: ENV` + `valueFrom.secretKeyRef.key: k` 的配对。 */
function envSecretPairs(node: unknown, found: Array<{ env: string; key: string }> = []): typeof found {
  if (Array.isArray(node)) {
    for (const item of node) envSecretPairs(item, found);
    return found;
  }
  if (node !== null && typeof node === 'object') {
    const record = node as Record<string, unknown>;
    const valueFrom = record.valueFrom;
    const ref =
      valueFrom !== null && typeof valueFrom === 'object'
        ? (valueFrom as Record<string, unknown>).secretKeyRef
        : undefined;
    if (
      typeof record.name === 'string' &&
      ref !== null &&
      typeof ref === 'object' &&
      typeof (ref as Record<string, unknown>).key === 'string'
    ) {
      found.push({ env: record.name, key: String((ref as Record<string, unknown>).key) });
    }
    for (const value of Object.values(record)) envSecretPairs(value, found);
  }
  return found;
}

const pairs = envSecretPairs(deployment);

/** 04 里直接写死的 env 名（`value:` 形式）。 */
function envInlineNames(node: unknown, found: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const item of node) envInlineNames(item, found);
    return found;
  }
  if (node !== null && typeof node === 'object') {
    const record = node as Record<string, unknown>;
    if (typeof record.name === 'string' && 'value' in record) {
      found.push(record.name);
    }
    for (const value of Object.values(record)) envInlineNames(value, found);
  }
  return found;
}

/** 真正能进容器的 env 名：01 经 envFrom 全量 + 04 的 value / secretKeyRef。 */
const reachableEnvNames = new Set<string>([
  ...configKeys,
  ...envInlineNames(deployment),
  ...pairs.map((pair) => pair.env),
]);

/**
 * 已知缺口：凭据已在 02，但 04 还没挂 env。
 * **B29-I60fix 之后为空**——9 个键都挂上了。留着这张表是因为它比注释更有用：
 * 将来任何"先补 02、后补 04"的改动都得在这里显式登记一笔，用例红着提醒删表项。
 */
const PENDING_DEPLOYMENT_ENV: Record<string, string> = {};

/**
 * B29-I60fix 的正向闸：identity / org / events / butler 四面**必须**挂进 04，
 * 且必须是这一把 02 键（不是随手指一个同义键）。值 = `04.env[].valueFrom.secretKeyRef.key`。
 */
const REQUIRED_SECRET_ENV: Record<string, string> = {
  DSH__IDENTITY__PG__URL: 'session-pg-url',
  DSH__IDENTITY__ES256_PRIVATEKEY: 'identity-es256-private-key',
  DSH__IDENTITY__ES256_PUBLICKEY: 'identity-es256-public-key',
  DSH__AUTH__PORTALJWTSECRET: 'portal-jwt-secret',
  DSH__ORG__PG__URL: 'session-pg-url',
  DSH__ORG__TOKEN: 'org-token',
  DSH__EVENTS__TOKEN: 'events-token',
  DSH_TICKER_TOKEN: 'ticker-token',
  DSH_MCP_SERVICE_TOKEN: 'mcp-service-token',
};

describe('B29-I60 · 配置面键名 ↔ 部署 yaml 对账', () => {
  it('01 是 ConfigMap、02 是 Secret，且都有键', () => {
    expect(configMap.kind).toBe('ConfigMap');
    expect(secret.kind).toBe('Secret');
    expect(configKeys.length).toBeGreaterThan(20);
    expect(secretKeys.length).toBeGreaterThan(20);
  });

  it('04 引用的每个 Secret 键都真的存在（缺一个 Pod 就起不来）', () => {
    const referenced = [...new Set(pairs.map((pair) => pair.key))];
    expect(referenced.length).toBeGreaterThan(10);
    const missing = referenced.filter((key) => !secretKeys.includes(key));
    expect(missing, `04-platform-core.yaml 引用了但 02-secret.yaml 没有：${missing.join(', ')}`).toEqual([]);
  });

  it('四组装配面的每个 env 键都能进容器（或明确登记为待补 04）', () => {
    const declared = [...IDENTITY_ENV_KEYS, ...ORG_ENV_KEYS, ...BUTLER_ENV_KEYS, ...EVENTS_ENV_KEYS];
    const missing = declared.filter((key) => !reachableEnvNames.has(key));
    expect([...missing].sort(), '缺口与 PENDING_DEPLOYMENT_ENV 不一致').toEqual(
      Object.keys(PENDING_DEPLOYMENT_ENV).sort(),
    );
  });

  it('I60fix：九把敏感 env 都进了 04，且逐把指到确定的 02 键', () => {
    const actual = new Map(pairs.map((pair) => [pair.env, pair.key]));
    const problems = Object.entries(REQUIRED_SECRET_ENV)
      .filter(([env, key]) => actual.get(env) !== key)
      .map(([env, key]) => `${env}→ 期望 ${key}，实际 ${actual.get(env) ?? '未挂'}`);
    expect(problems, `04-platform-core.yaml 缺挂或挂错键：${problems.join('；')}`).toEqual([]);
    // 挂进去的必须全是 optional:false（缺料就 fail-fast，不做静默 dormant）
    const optionalFalse = new Set<string>();
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) {
        for (const item of node) walk(item);
        return;
      }
      if (node === null || typeof node !== 'object') return;
      const record = node as Record<string, unknown>;
      const ref = (record.valueFrom as Record<string, unknown> | undefined)?.secretKeyRef as
        | Record<string, unknown>
        | undefined;
      if (typeof record.name === 'string' && ref && ref.optional === false) optionalFalse.add(record.name);
      for (const value of Object.values(record)) walk(value);
    };
    walk(deployment);
    const relaxed = Object.keys(REQUIRED_SECRET_ENV).filter((env) => !optionalFalse.has(env));
    expect(relaxed, `这些 env 没写 optional:false：${relaxed.join(', ')}`).toEqual([]);
  });

  it('待补清单里的键，凭据已在 02（不是两头都空）', () => {
    const dangling = Object.entries(PENDING_DEPLOYMENT_ENV)
      .filter(([, secretKey]) => !secretKeys.includes(secretKey))
      .map(([env, secretKey]) => `${env}→${secretKey}`);
    expect(dangling, `02-secret.yaml 里没有这些键：${dangling.join(', ')}`).toEqual([]);
  });

  it('yaml 里没有配置面清单之外的"野生"键（防手写错一位）', () => {
    const known = new Set<string>([
      ...IDENTITY_ENV_KEYS,
      ...ORG_ENV_KEYS,
      ...BUTLER_ENV_KEYS,
      ...EVENTS_ENV_KEYS,
    ]);
    const prefixes = ['DSH__IDENTITY__', 'DSH__ORG__', 'DSH__AUTH__', 'DSH__EVENTS__', 'BUTLER_'];
    const strays = [...configKeys, ...secretKeys].filter(
      (key) => prefixes.some((prefix) => key.startsWith(prefix)) && !known.has(key),
    );
    expect(strays, `这些键不在任何 *_ENV_KEYS 清单里：${strays.join(', ')}`).toEqual([]);
  });

  it('events 七个键与 I35 模块导出的清单逐字相同（本条最容易漂的地方）', () => {
    expect(EVENTS_ENV_KEYS).toEqual([
      'DSH__EVENTS__ENABLED',
      'DSH__EVENTS__NATS__URL',
      'DSH__EVENTS__TOKEN',
      'DSH__EVENTS__UID',
      'DSH__EVENTS__ORGID',
      'DSH__EVENTS__CONNECT_TIMEOUT_MS',
      'DSH__EVENTS__ENSURE_STREAM_ATTEMPTS',
    ]);
    const nonSecret = EVENTS_ENV_KEYS.filter((key) => key !== 'DSH__EVENTS__TOKEN');
    const missingFromConfigMap = nonSecret.filter((key) => !configKeys.includes(key));
    expect(missingFromConfigMap, `01-config.yaml 缺：${missingFromConfigMap.join(', ')}`).toEqual([]);
    expect(secretKeys, '02-secret.yaml 缺 events-token').toContain('events-token');
  });

  it('02 里全是占位值或空串（这一版不进真凭据）', () => {
    const stringData = (secret.stringData as Record<string, string>) ?? {};
    const suspicious = Object.entries(stringData)
      .filter(([, value]) => value !== '' && !value.startsWith('CHANGE_ME_'))
      .map(([key]) => key);
    expect(suspicious, `这些键不是占位：${suspicious.join(', ')}`).toEqual([]);
  });
});

/* ───────────── 四组装配面的默认值与守卫（loader 侧的第二个闸） ───────────── */

const BASE_YAML = `
app: { name: dsh-platform, env: base }
server: { host: 0.0.0.0, port: 3100, basePath: "" }
logging: { level: info }
engine:
  adapter: mock
  resolver: static
  baseUrl: "http://127.0.0.1:8100"
  schedulerUrl: "http://127.0.0.1:8200"
  schedulerToken: "test-scheduler-token"
  timeoutMs: 30000
  stream: { heartbeatMs: 15000, idleTimeoutMs: 120000 }
  session: { reusePolicy: warm-pool }
  paths: { openSession: /v1/sessions, stream: /v1/sessions/:id/turns, closeSession: /v1/sessions/:id }
facade:
  basePath: /v1
  apiKey: "test-facade-key"
  models:
    - { id: dsh-default, displayName: DSH 默认, contextLength: 32768 }
scheduler: { warmPool: { min: 0, max: 8 }, sessionPod: { idleTtlSeconds: 900 } }
storage: { mongo: { uri: "mongodb://127.0.0.1:27017/dsh", dbName: dsh } }
fourlib:
  pg: { enabled: false, url: "postgres://127.0.0.1:5432/dsh_fourlib", poolMax: 5 }
gateway:
  mnemon: { endpoint: "", timeoutMs: 3000, token: "" }
  mem0: { endpoint: "", apiKeyRef: "", timeoutMs: 3000 }
  context: { maxMemory: 20, maxKnowledge: 10, maxRules: 20, maxValueChars: 2000 }
mcp:
  fragment: { hmacSecret: "test-fragment" }
  endpointWhitelist: [mcp-hub]
  tokenRefNamespaceWhitelist: ["mcp:hub:"]
  derivedTokenTtlMs: 1800000
archive:
  store: { type: local, localPath: "./.archive-store" }
  maxArchiveBytes: 209715200
  retainedGenerations: 10
  workspaceRoot: /workspace
  stateRoot: /root/.dsh
  internalToken: "test-archive"
  restoreRetryIntervalMs: 500
  restoreMaxAttempts: 20
audit:
  pg: { enabled: false, url: "postgres://127.0.0.1:5432/dsh", poolMax: 5 }
  ingestToken: "test-ingest"
  adminToken: "test-admin"
  allowMemoryWithoutPg: true
`;

function configDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-i60-'));
  writeFileSync(join(dir, 'base.yaml'), BASE_YAML, 'utf8');
  return dir;
}

function load(envVars: Record<string, string> = {}): PlatformConfig {
  return loadConfig({ configDir: configDir(), env: 'base', envVars });
}

describe('B29-I60 · 四组装配面的默认值与守卫', () => {
  it('默认全关（identity/org/butler 关，events 开），默认值与各 parseXxxConfig 一致', () => {
    const cfg = load();
    expect(cfg.identity.enabled).toBe(false);
    expect(cfg.identity.es256.kid).toBe('dsh-1');
    expect(cfg.identity.portal.maxTokenAgeSeconds).toBe(300);
    expect(cfg.identity.pg.poolMax).toBe(5);

    expect(cfg.org.enabled).toBe(false);
    expect(cfg.org.uid).toBe('u-org-admin');

    expect(cfg.butler.enabled).toBe(false);
    expect(cfg.butler.ticker.enabled).toBe(true);
    expect(cfg.butler.ticker.intervalMs).toBe(15_000);
    expect(cfg.butler.limits).toEqual({
      maxConcurrentOrgs: 4,
      maxWakesPerHour: 20,
      maxWakeAttempts: 5,
    });
    expect(cfg.butler.nats.url).toBe('nats://127.0.0.1:4222');

    expect(cfg.events.enabled).toBe(true);
    expect(cfg.events.uid).toBe('u-events-writer');
    expect(cfg.events.connectTimeoutMs).toBe(10_000);
    expect(cfg.events.ensureStreamAttempts).toBe(3);
    // events 开但没令牌/地址 → 只警告，不拒启动（演示期最常见的"发不出去"就落在这里）
    expect(cfg.events.warnings.length).toBeGreaterThan(0);
  });

  it('env 覆盖两种形状都读得到：嵌套 DSH__A__B 与带单下划线的 ES256_PRIVATEKEY', () => {
    const cfg = load({
      DSH__IDENTITY__ENABLED: 'true',
      DSH__IDENTITY__PG__URL: 'postgres://u:p@pg:5432/dsh',
      DSH__IDENTITY__ES256_PRIVATEKEY: 'PRIVATE-PEM',
      DSH__IDENTITY__ES256_PUBLICKEY: 'PUBLIC-PEM',
      DSH__IDENTITY__ES256_KID: 'dsh-7',
      DSH__AUTH__PORTALURL: 'http://portal:3080',
      DSH__AUTH__MAXTOKENAGESECONDS: '120',
      DSH__IDENTITY__CLIENTSCOPES: '{"svc-demo":["event:write"]}',
    });
    expect(cfg.identity.enabled).toBe(true);
    expect(cfg.identity.pg.url).toBe('postgres://u:p@pg:5432/dsh');
    // 这四个都是"单段带下划线"的 env 名，落到平键上；读不到就是假空值 bug
    expect(cfg.identity.es256.privateKey).toBe('PRIVATE-PEM');
    expect(cfg.identity.es256.publicKey).toBe('PUBLIC-PEM');
    expect(cfg.identity.es256.kid).toBe('dsh-7');
    expect(cfg.identity.portal.maxTokenAgeSeconds).toBe(120);
    expect(cfg.identity.portal.url).toBe('http://portal:3080');
    expect(cfg.identity.clientScopes).toEqual({ 'svc-demo': ['event:write'] });
  });

  it('BUTLER_* 前缀（不在 DSH__ 下）也能进 PlatformConfig，且 yaml 显式值优先', () => {
    const cfg = load({
      BUTLER_ENABLED: 'true',
      BUTLER_NATS_URL: 'nats://nats:4222',
      BUTLER_TICKER_INTERVAL_MS: '5000',
      BUTLER_MAX_WAKES_PER_HOUR: '9',
      DSH__SESSION__PG__URL: 'postgres://u:p@pg:5432/dsh',
      DSH_TICKER_TOKEN: 'tick',
      DSH_MCP_SERVICE_TOKEN: 'mcp',
    });
    expect(cfg.butler.enabled).toBe(true);
    expect(cfg.butler.nats.url).toBe('nats://nats:4222');
    expect(cfg.butler.ticker.intervalMs).toBe(5_000);
    expect(cfg.butler.limits.maxWakesPerHour).toBe(9);
    expect(cfg.butler.pg.url).toBe('postgres://u:p@pg:5432/dsh');
    expect(cfg.butler.tickerToken).toBe('tick');
    expect(cfg.butler.mcpServiceToken).toBe('mcp');
    expect(cfg.butler.warnings).toEqual([]);
  });

  it('identity.org 显式开启却缺料 → 拒启动（不静默 dormant）', () => {
    expect(() => load({ DSH__IDENTITY__ENABLED: 'true' })).toThrow(/identity\.pg\.url/);
    expect(() =>
      load({ DSH__IDENTITY__ENABLED: 'true', DSH__IDENTITY__PG__URL: 'postgres://u:p@pg:5432/dsh' }),
    ).toThrow(/ES256_PRIVATEKEY/);
    expect(() => load({ DSH__ORG__ENABLED: 'true' })).toThrow(/org\.pg\.url/);
  });

  it('butler 显式开启却缺库 → 拒启动；ticker 间隔低于 1000ms → 拒', () => {
    expect(() => load({ BUTLER_ENABLED: 'true' })).toThrow(/butler\.pg\.url/);
    expect(() => load({ BUTLER_TICKER_INTERVAL_MS: '500' })).toThrow(/下限 1000/);
  });

  it('org 开但令牌/组织为空 → 只警告（演示期允许，不拦启动）', () => {
    const cfg = load({
      DSH__ORG__ENABLED: 'true',
      DSH__ORG__PG__URL: 'postgres://u:p@pg:5432/dsh',
    });
    expect(cfg.org.warnings.length).toBe(2);
  });
});

