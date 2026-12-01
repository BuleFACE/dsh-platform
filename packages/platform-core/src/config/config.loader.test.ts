import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, applyEnvOverrides, deepMerge, loadConfig } from './config.loader.js';

function writeConfigDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-config-'));
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content, 'utf8');
  }
  return dir;
}

const BASE = `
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
  # 夹具基线：base 环境不启审计 PG，逃生舱放行内存降级；审计 PG fail-fast 守卫由 CR-018 用例单独覆盖
  allowMemoryWithoutPg: true
`;

describe('配置基线（base + overlay + env）', () => {
  it('无覆盖层时按 base 生效', () => {    const dir = writeConfigDir({ 'base.yaml': BASE });
    const cfg = loadConfig({ configDir: dir, env: 'base' });
    expect(cfg.engine.adapter).toBe('mock');
    expect(cfg.engine.resolver).toBe('static');
    expect(cfg.server.port).toBe(3100);
    expect(cfg.app.env).toBe('base');
  });

  it('overlay 只覆盖差异键，其余继承 base', () => {
    const dir = writeConfigDir({
      'base.yaml': BASE,
      'local.yaml': `
app: { env: local }
engine: { adapter: mock, baseUrl: "http://127.0.0.1:3100/mock" }
`,
    });
    const cfg = loadConfig({ configDir: dir, env: 'local' });
    expect(cfg.engine.adapter).toBe('mock');
    expect(cfg.engine.timeoutMs).toBe(30000); // 未被覆盖，来自 base
    expect(cfg.facade.models[0]?.id).toBe('dsh-default');
  });

  it('环境变量优先级最高且进行类型转换', () => {
    const dir = writeConfigDir({ 'base.yaml': BASE, 'local.yaml': 'app: { env: local }' });
    const cfg = loadConfig({
      configDir: dir,
      env: 'local',
      envVars: { DSH__SERVER__PORT: '3200', DSH__ENGINE__ADAPTER: 'mock', DSH__LOGGING__LEVEL: 'debug' },
    });
    expect(cfg.server.port).toBe(3200);
    expect(cfg.engine.adapter).toBe('mock');
    expect(cfg.logging.level).toBe('debug');
    expect(typeof cfg.server.port).toBe('number');
  });

  it('缺少 overlay 时报错，避免静默降级', () => {
    const dir = writeConfigDir({ 'base.yaml': BASE });
    expect(() => loadConfig({ configDir: dir, env: 'prod' })).toThrow(ConfigError);
  });

  it('非法端口被拦截', () => {
    const dir = writeConfigDir({ 'base.yaml': BASE, 'local.yaml': 'server: { port: 0 }' });
    expect(() => loadConfig({ configDir: dir, env: 'local' })).toThrow(ConfigError);
  });

  it('deepMerge 数组整体替换而非拼接', () => {
    const merged = deepMerge({ a: [1, 2], b: { c: 1 } }, { a: [3], b: { d: 2 } });
    expect(merged.a).toEqual([3]);
    expect(merged.b).toEqual({ c: 1, d: 2 });
  });

  it('applyEnvOverrides 忽略非 DSH__ 前缀变量', () => {
    const out = applyEnvOverrides({ server: { port: 1 } }, { NODE_ENV: 'x', DSH__SERVER__PORT: '2' });
    expect(out.server.port).toBe(2);
  });

  it('audit 段默认值与环境覆盖', () => {
    const dir = writeConfigDir({
      'base.yaml': BASE,
      'local.yaml': `
audit:
  pg: { enabled: true, url: "postgres://127.0.0.1:5432/audit", poolMax: 10 }
  ingestToken: "ingest-secret"
  adminToken: "admin-secret"
`,
    });
    const cfg = loadConfig({ configDir: dir, env: 'local' });
    expect(cfg.audit.pg.enabled).toBe(true);
    expect(cfg.audit.pg.url).toBe('postgres://127.0.0.1:5432/audit');
    expect(cfg.audit.pg.poolMax).toBe(10);
    expect(cfg.audit.ingestToken).toBe('ingest-secret');
    expect(cfg.audit.adminToken).toBe('admin-secret');
  });

  it('scheduler 解析器配置读取', () => {
    const dir = writeConfigDir({
      'base.yaml': BASE,
      'local.yaml': 'engine: { resolver: scheduler, schedulerUrl: "http://sched:8200", schedulerToken: "t" }',
    });
    const cfg = loadConfig({ configDir: dir, env: 'local' });
    expect(cfg.engine.resolver).toBe('scheduler');
    expect(cfg.engine.schedulerUrl).toBe('http://sched:8200');
    expect(cfg.engine.schedulerToken).toBe('t');
  });

  it('非法 engine.adapter 被拦截', () => {
    const dir = writeConfigDir({ 'base.yaml': BASE, 'local.yaml': 'engine: { adapter: "rpc" }' });
    expect(() => loadConfig({ configDir: dir, env: 'local' })).toThrow(ConfigError);
  });

  it('非法 engine.resolver 被拦截', () => {
    const dir = writeConfigDir({ 'base.yaml': BASE, 'local.yaml': 'engine: { resolver: "ring" }' });
    expect(() => loadConfig({ configDir: dir, env: 'local' })).toThrow(ConfigError);
  });

  it('facade.toolCallMode 默认 passthrough', () => {
    const dir = writeConfigDir({ 'base.yaml': BASE });
    const cfg = loadConfig({ configDir: dir, env: 'base' });
    expect(cfg.facade.toolCallMode).toBe('passthrough');
  });

  it('overlay 可把 facade.toolCallMode 切到 suppress', () => {
    const dir = writeConfigDir({
      'base.yaml': BASE,
      'local.yaml': 'facade: { toolCallMode: "suppress" }',
    });
    const cfg = loadConfig({ configDir: dir, env: 'local' });
    expect(cfg.facade.toolCallMode).toBe('suppress');
  });

  it('非法 facade.toolCallMode 被拦截', () => {
    const dir = writeConfigDir({ 'base.yaml': BASE, 'local.yaml': 'facade: { toolCallMode: "shadow" }' });
    expect(() => loadConfig({ configDir: dir, env: 'local' })).toThrow(ConfigError);
  });

  it('local 环境 facade.apiKey 为空允许启动并产出 WARN', () => {
    const dir = writeConfigDir({
      'base.yaml': BASE,
      'local.yaml': 'app: { env: local }\nfacade: { apiKey: "" }',
    });
    const cfg = loadConfig({ configDir: dir, env: 'local' });
    expect(cfg.facade.apiKey).toBe('');
    expect(cfg.facade.warnings.length).toBeGreaterThan(0);
    expect(cfg.facade.warnings.join('\n')).toContain('facade.apiKey');
  });

  it('非 local 环境 facade.apiKey 为空 → 启动拒绝（ConfigError）', () => {
    const dir = writeConfigDir({
      'base.yaml': BASE,
      'prod.yaml': 'app: { env: prod }\nfacade: { apiKey: "" }',
    });
    expect(() => loadConfig({ configDir: dir, env: 'prod' })).toThrow(ConfigError);
  });

  it('env 键规范化覆盖 facade.apiKey（camel/snake 两种写法）', () => {
    const dir = writeConfigDir({ 'base.yaml': BASE, 'local.yaml': 'app: { env: local }' });
    const camel = loadConfig({
      configDir: dir,
      env: 'local',
      envVars: { DSH__FACADE__APIKEY: 'env-key' },
    });
    expect(camel.facade.apiKey).toBe('env-key');

    const snake = loadConfig({
      configDir: dir,
      env: 'local',
      envVars: { DSH__FACADE__API_KEY: 'env-key' },
    });
    expect(snake.facade.apiKey).toBe('env-key');
  });

  it('env 键名规范化：camelCase 与 snake_case 写法都能覆盖 audit.ingestToken', () => {
    const dir = writeConfigDir({ 'base.yaml': BASE, 'local.yaml': 'app: { env: local }' });
    const camel = loadConfig({
      configDir: dir,
      env: 'local',
      envVars: { DSH__AUDIT__INGESTTOKEN: 'env-ingest' },
    });
    expect(camel.audit.ingestToken).toBe('env-ingest');

    const snake = loadConfig({
      configDir: dir,
      env: 'local',
      envVars: { DSH__AUDIT__INGEST_TOKEN: 'env-ingest' },
    });
    expect(snake.audit.ingestToken).toBe('env-ingest');
  });

  it('同款规范化覆盖 engine.schedulerToken 与 facade.basePath（两种写法）', () => {
    const dir = writeConfigDir({ 'base.yaml': BASE, 'local.yaml': 'app: { env: local }' });
    const camel = loadConfig({
      configDir: dir,
      env: 'local',
      envVars: { DSH__ENGINE__SCHEDULERTOKEN: 'env-sched', DSH__FACADE__BASEPATH: '/api' },
    });
    expect(camel.engine.schedulerToken).toBe('env-sched');
    expect(camel.facade.basePath).toBe('/api');

    const snake = loadConfig({
      configDir: dir,
      env: 'local',
      envVars: { DSH__ENGINE__SCHEDULER_TOKEN: 'env-sched', DSH__FACADE__BASE_PATH: '/api' },
    });
    expect(snake.engine.schedulerToken).toBe('env-sched');
    expect(snake.facade.basePath).toBe('/api');
  });

  it('非 local 环境双空 token → 启动/校验拒绝（ConfigError）', () => {
    const emptyBase = BASE.replace('ingestToken: "test-ingest"', 'ingestToken: ""').replace(
      'adminToken: "test-admin"',
      'adminToken: ""',
    );
    const dir = writeConfigDir({ 'base.yaml': emptyBase, 'prod.yaml': 'app: { env: prod }' });
    expect(() => loadConfig({ configDir: dir, env: 'prod' })).toThrow(ConfigError);
  });

  it('allowNoAuth=true 显式放行非 local 空 token，且产出醒目 WARN 告警', () => {
    const emptyBase = BASE.replace('ingestToken: "test-ingest"', 'ingestToken: ""').replace(
      'adminToken: "test-admin"',
      'adminToken: ""',
    );
    const dir = writeConfigDir({
      'base.yaml': emptyBase,
      'prod.yaml': 'app: { env: prod }\naudit: { allowNoAuth: true }\nfacade: { apiKey: "prod-key" }',
    });
    const cfg = loadConfig({ configDir: dir, env: 'prod' });
    expect(cfg.audit.allowNoAuth).toBe(true);
    expect(cfg.audit.warnings.length).toBeGreaterThan(0);
    expect(cfg.audit.warnings.join('\n')).toContain('allowNoAuth');
  });

  it('local 环境空 token 允许启动，但产出 WARN 告警', () => {
    const emptyBase = BASE.replace('ingestToken: "test-ingest"', 'ingestToken: ""').replace(
      'adminToken: "test-admin"',
      'adminToken: ""',
    );
    const dir = writeConfigDir({ 'base.yaml': emptyBase, 'local.yaml': 'app: { env: local }' });
    const cfg = loadConfig({ configDir: dir, env: 'local' });
    expect(cfg.audit.warnings.length).toBeGreaterThan(0);
    expect(cfg.audit.warnings.join('\n')).toContain('local');
  });

  it('gateway/mcp/archive 默认值随 BASE 生效', () => {
    const dir = writeConfigDir({ 'base.yaml': BASE });
    const cfg = loadConfig({ configDir: dir, env: 'base' });
    expect(cfg.gateway.mnemon.timeoutMs).toBe(3000);
    expect(cfg.gateway.context.maxMemory).toBe(20);
    expect(cfg.mcp.endpointWhitelist).toEqual(['mcp-hub']);
    expect(cfg.mcp.derivedTokenTtlMs).toBe(1800000);
    expect(cfg.archive.store.type).toBe('local');
    expect(cfg.archive.retainedGenerations).toBe(10);
    expect(cfg.archive.restoreMaxAttempts).toBe(20);
  });

  it('local 空 hmacSecret/internalToken 允许启动并产出 WARN', () => {
    const dir = writeConfigDir({
      'base.yaml': BASE,
      'local.yaml':
        'app: { env: local }\nmcp: { fragment: { hmacSecret: "" } }\narchive: { internalToken: "" }',
    });
    const cfg = loadConfig({ configDir: dir, env: 'local' });
    expect(cfg.mcp.warnings.join('\n')).toContain('hmacSecret');
    expect(cfg.archive.warnings.join('\n')).toContain('internalToken');
  });

  it('非 local 空 hmacSecret → 启动拒绝', () => {
    const dir = writeConfigDir({
      'base.yaml': BASE,
      'prod.yaml': 'app: { env: prod }\nmcp: { fragment: { hmacSecret: "" } }',
    });
    expect(() => loadConfig({ configDir: dir, env: 'prod' })).toThrow(ConfigError);
  });

  it('非 local 空 internalToken → 启动拒绝', () => {
    const dir = writeConfigDir({
      'base.yaml': BASE,
      'prod.yaml': 'app: { env: prod }\narchive: { internalToken: "" }',
    });
    expect(() => loadConfig({ configDir: dir, env: 'prod' })).toThrow(ConfigError);
  });

  it('archive.store.type 枚举校验：minio 放行（段 2 预留），非法值拒绝', () => {
    const ok = writeConfigDir({
      'base.yaml': BASE,
      'local.yaml': 'app: { env: local }\narchive: { store: { type: minio } }',
    });
    expect(loadConfig({ configDir: ok, env: 'local' }).archive.store.type).toBe('minio');
    const bad = writeConfigDir({
      'base.yaml': BASE,
      'local.yaml': 'app: { env: local }\narchive: { store: { type: ftp } }',
    });
    expect(() => loadConfig({ configDir: bad, env: 'local' })).toThrow(ConfigError);
  });

  it('minio 非 local 缺 endpoint/bucket/凭据 → 启动拒绝', () => {
    const dir = writeConfigDir({
      'base.yaml': BASE,
      'prod.yaml': 'app: { env: prod }\narchive: { store: { type: minio } }',
    });
    expect(() => loadConfig({ configDir: dir, env: 'prod' })).toThrow(ConfigError);
  });

  it('minio 非 local 配齐 endpoint/bucket/AK/SK → 字段映射生效', () => {
    const dir = writeConfigDir({
      'base.yaml': BASE,
      'prod.yaml':
        'app: { env: prod }\narchive: { store: { type: minio, endpoint: "http://10.0.0.2:9000", bucket: dsh-archive, accessKey: ak, secretKey: sk } }',
    });
    const cfg = loadConfig({ configDir: dir, env: 'prod' });
    expect(cfg.archive.store).toMatchObject({
      type: 'minio',
      endpoint: 'http://10.0.0.2:9000',
      bucket: 'dsh-archive',
      accessKey: 'ak',
      secretKey: 'sk',
      region: 'us-east-1',
      prefix: '',
    });
  });

  it('minio 凭据可走 secretRef 占位（非 local 放行）；env 覆盖注入 store 字段', () => {
    const dir = writeConfigDir({
      'base.yaml': BASE,
      'prod.yaml': 'app: { env: prod }\narchive: { store: { type: minio, endpoint: "http://10.0.0.2:9000", bucket: dsh-archive, secretRef: "k8s-secret/minio" } }',
    });
    const cfg = loadConfig({ configDir: dir, env: 'prod' });
    expect(cfg.archive.store.secretRef).toBe('k8s-secret/minio');

    const envDir = writeConfigDir({
      'base.yaml': BASE,
      'local.yaml': 'app: { env: local }\narchive: { store: { type: minio } }',
    });
    const fromEnv = loadConfig({
      configDir: envDir,
      env: 'local',
      envVars: {
        DSH__ARCHIVE__STORE__ENDPOINT: 'http://10.0.0.3:9000',
        DSH__ARCHIVE__STORE__BUCKET: 'env-bucket',
        DSH__ARCHIVE__STORE__ACCESSKEY: 'env-ak',
        DSH__ARCHIVE__STORE__SECRETKEY: 'env-sk',
      },
    });
    expect(fromEnv.archive.store.endpoint).toBe('http://10.0.0.3:9000');
    expect(fromEnv.archive.store.bucket).toBe('env-bucket');
    expect(fromEnv.archive.store.accessKey).toBe('env-ak');
  });

  it('minio local 缺字段 → 不拒绝，产出 WARN', () => {
    const dir = writeConfigDir({
      'base.yaml': BASE,
      'local.yaml': 'app: { env: local }\narchive: { store: { type: minio } }',
    });
    const cfg = loadConfig({ configDir: dir, env: 'local' });
    expect(cfg.archive.warnings.join('\n')).toContain('minio');
  });

  it('mcp 白名单非空数组 + ttlMs 正整数校验', () => {
    const empty = writeConfigDir({
      'base.yaml': BASE,
      'local.yaml': 'app: { env: local }\nmcp: { endpointWhitelist: [] }',
    });
    expect(() => loadConfig({ configDir: empty, env: 'local' })).toThrow(ConfigError);
    const ttl = writeConfigDir({
      'base.yaml': BASE,
      'local.yaml': 'app: { env: local }\nmcp: { derivedTokenTtlMs: 0 }',
    });
    expect(() => loadConfig({ configDir: ttl, env: 'local' })).toThrow(ConfigError);
  });

  it('archive 数值上限正整数校验', () => {
    const bad = writeConfigDir({
      'base.yaml': BASE,
      'local.yaml': 'app: { env: local }\narchive: { maxArchiveBytes: -1, retainedGenerations: 0 }',
    });
    expect(() => loadConfig({ configDir: bad, env: 'local' })).toThrow(ConfigError);
  });

  it('env 覆盖 hmacSecret（camel/snake 两种写法同效）', () => {
    const dir = writeConfigDir({ 'base.yaml': BASE, 'local.yaml': 'app: { env: local }' });
    const camel = loadConfig({
      configDir: dir,
      env: 'local',
      envVars: { DSH__MCP__FRAGMENT__HMACSECRET: 'env-secret' },
    });
    expect(camel.mcp.fragment.hmacSecret).toBe('env-secret');
    const snake = loadConfig({
      configDir: dir,
      env: 'local',
      envVars: { DSH__MCP__FRAGMENT__HMAC_SECRET: 'env-secret2' },
    });
    expect(snake.mcp.fragment.hmacSecret).toBe('env-secret2');
  });
});

describe('四库远端配置段（knowledge / rule / param）', () => {
  it('缺省关闭且 endpoint/token 为空，不拒绝启动', () => {
    const dir = writeConfigDir({ 'base.yaml': BASE, 'local.yaml': 'app: { env: local }' });
    const cfg = loadConfig({ configDir: dir, env: 'local' });
    expect(cfg.gateway.knowledge).toEqual({ enabled: false, endpoint: '', token: '', timeoutMs: 3000, limit: 100 });
    expect(cfg.gateway.rule.enabled).toBe(false);
    expect(cfg.gateway.param.enabled).toBe(false);
  });

  it('enabled=true 但 endpoint 为空必须 fail-closed', () => {
    const dir = writeConfigDir({
      'base.yaml': BASE,
      'local.yaml': 'app: { env: local }\ngateway:\n  knowledge: { enabled: true, endpoint: "", token: "", timeoutMs: 3000, limit: 100 }\n',
    });
    expect(() => loadConfig({ configDir: dir, env: 'local' })).toThrow(/gateway\.knowledge\.enabled=true 但 endpoint 为空/);
  });

  it('env 覆盖 endpoint/token/timeout/limit，类型与拼装都生效', () => {
    const dir = writeConfigDir({
      'base.yaml': BASE,
      'local.yaml': 'app: { env: local }\ngateway:\n  rule: { enabled: true, endpoint: "http://127.0.0.1:4310", token: "", timeoutMs: 3000, limit: 100 }\n',
    });
    const cfg = loadConfig({
      configDir: dir,
      env: 'local',
      envVars: {
        DSH__GATEWAY__RULE__TOKEN: 'sim-token',
        DSH__GATEWAY__RULE__TIMEOUTMS: '800',
        DSH__GATEWAY__RULE__LIMIT: '50',
      },
    });
    expect(cfg.gateway.rule).toEqual({
      enabled: true,
      endpoint: 'http://127.0.0.1:4310',
      token: 'sim-token',
      timeoutMs: 800,
      limit: 50,
    });
  });

  it('limit 超过 500 拒绝', () => {
    const dir = writeConfigDir({
      'base.yaml': BASE,
      'local.yaml': 'app: { env: local }\ngateway:\n  param: { enabled: false, limit: 501 }\n',
    });
    expect(() => loadConfig({ configDir: dir, env: 'local' })).toThrow(/gateway\.param\.limit 非法：501/);
  });
});

describe('非 local 配置自检（关键键逐个拒启）', () => {
  it('schedulerToken 为空拒绝启动', () => {
    const dir = writeConfigDir({
      'base.yaml': BASE,
      'prod.yaml': 'app: { env: prod }\nengine: { schedulerToken: "" }\n',
    });
    expect(() => loadConfig({ configDir: dir, env: 'prod' })).toThrow(/engine\.schedulerToken 为空/);
  });

  it('fourlib.pg.url 为空拒绝启动', () => {
    const dir = writeConfigDir({
      'base.yaml': BASE,
      'prod.yaml': 'app: { env: prod }\nfourlib:\n  pg: { enabled: true, url: "" }\n',
    });
    expect(() => loadConfig({ configDir: dir, env: 'prod' })).toThrow(/fourlib\.pg\.url 为空/);
  });
});

describe('CR-018 审计 PG 非 local fail-fast 守卫', () => {
  it('非 local 未启用审计 PG → 启动拒绝（ConfigError）', () => {
    const dir = writeConfigDir({
      'base.yaml': BASE,
      'prod.yaml': 'app: { env: prod }\naudit: { allowMemoryWithoutPg: false }\n',
    });
    expect(() => loadConfig({ configDir: dir, env: 'prod' })).toThrow(/audit\.pg 未启用/);
  });

  it('local 未配审计 PG → 正常内存模式启动，产出内存降级 WARN', () => {
    const dir = writeConfigDir({ 'base.yaml': BASE, 'local.yaml': 'app: { env: local }' });
    const cfg = loadConfig({ configDir: dir, env: 'local' });
    expect(cfg.audit.pg.enabled).toBe(false);
    expect(cfg.audit.memory.enabled).toBe(true);
    expect(cfg.audit.warnings.join('\n')).toContain('内存环形缓冲');
  });

  it('逃生舱 audit.allowMemoryWithoutPg=true：非 local 放行并打醒目 WARN', () => {
    const dir = writeConfigDir({
      'base.yaml': BASE,
      'prod.yaml': 'app: { env: prod }\naudit: { allowMemoryWithoutPg: true }\n',
    });
    const cfg = loadConfig({ configDir: dir, env: 'prod' });
    expect(cfg.audit.allowMemoryWithoutPg).toBe(true);
    expect(cfg.audit.warnings.length).toBeGreaterThan(0);
    expect(cfg.audit.warnings.join('\n')).toContain('allowMemoryWithoutPg');
  });

  it('逃生舱环境变量 DSH__AUDIT__ALLOWMEMORYWITHOUTPG / 下划线写法均可放行', () => {
    const dir = writeConfigDir({ 'base.yaml': BASE, 'prod.yaml': 'app: { env: prod }' });
    const camel = loadConfig({
      configDir: dir,
      env: 'prod',
      envVars: { DSH__AUDIT__ALLOWMEMORYWITHOUTPG: 'true' },
    });
    expect(camel.audit.allowMemoryWithoutPg).toBe(true);

    const snake = loadConfig({
      configDir: dir,
      env: 'prod',
      envVars: { DSH__AUDIT__ALLOW_MEMORY_WITHOUT_PG: 'true' },
    });
    expect(snake.audit.allowMemoryWithoutPg).toBe(true);
  });

  it('非 local 启用审计 PG 但 url 为空 → 启动拒绝（ConfigError）', () => {
    const dir = writeConfigDir({
      'base.yaml': BASE,
      'prod.yaml': 'app: { env: prod }\naudit: { pg: { enabled: true, url: "" } }\n',
    });
    expect(() => loadConfig({ configDir: dir, env: 'prod' })).toThrow(/audit\.pg\.enabled=true 但 url 为空/);
  });
});

describe('C7 配置：默认关闭，启用时 fail-closed', () => {
  it('未配置 c7 时默认关闭且不产生 warnings', () => {
    const dir = writeConfigDir({ 'base.yaml': BASE });
    const cfg = loadConfig({ configDir: dir, env: 'base' });
    expect(cfg.c7.enabled).toBe(false);
    expect(cfg.c7.internalToken).toBe('');
    expect(cfg.c7.orgId).toBe('');
    expect(cfg.c7.nats.url).toBe('nats://127.0.0.1:4222');
    expect(cfg.c7.nats.stream).toBe('DSH_SESSIONS');
    expect(cfg.c7.nats.subjectPrefix).toBe('dsh.session');
    expect(cfg.c7.allowedToolNames).toEqual([]);
    expect(cfg.c7.warnings).toEqual([]);
  });

  it('启用时读取 token/org/nats 与逗号分隔 allowlist，并输出只读语义 warning', () => {
    const dir = writeConfigDir({
      'base.yaml': BASE,
      'local.yaml': `
app: { env: local }
c7:
  enabled: true
  internalToken: "c7-secret-token"
  orgId: org-1
  allowedToolNames: "search, read"
  allowedArgumentKeys: "query,path"
  deltaPageSize: 50
  maxDeltaPageSize: 200
  nats:
    url: "tls://nats.internal:4222"
    stream: DSH_SESSIONS
    subjectPrefix: tenant.events
`,
    });
    const cfg = loadConfig({ configDir: dir, env: 'local' });
    expect(cfg.c7.enabled).toBe(true);
    expect(cfg.c7.internalToken).toBe('c7-secret-token');
    expect(cfg.c7.orgId).toBe('org-1');
    expect(cfg.c7.nats.url).toBe('tls://nats.internal:4222');
    expect(cfg.c7.nats.subjectPrefix).toBe('tenant.events');
    expect(cfg.c7.allowedToolNames).toEqual(['search', 'read']);
    expect(cfg.c7.allowedArgumentKeys).toEqual(['query', 'path']);
    expect(cfg.c7.deltaPageSize).toBe(50);
    expect(cfg.c7.warnings.length).toBeGreaterThan(0);
    expect(cfg.c7.warnings.join('\n')).toContain('不落盘');
  });

  it('enabled=true 但缺 internalToken 拒绝启动', () => {
    const dir = writeConfigDir({
      'base.yaml': BASE,
      'local.yaml': 'app: { env: local }\nc7: { enabled: true, orgId: org-1 }\n',
    });
    expect(() => loadConfig({ configDir: dir, env: 'local' })).toThrow(/internalToken 为空/);
  });

  it('internalToken 含空白字符拒绝启动', () => {
    const dir = writeConfigDir({
      'base.yaml': BASE,
      'local.yaml':
        'app: { env: local }\nc7: { enabled: true, internalToken: "bad token", orgId: org-1 }\n',
    });
    expect(() => loadConfig({ configDir: dir, env: 'local' })).toThrow(/空白字符/);
  });

  it('enabled=true 但缺 orgId 拒绝启动', () => {
    const dir = writeConfigDir({
      'base.yaml': BASE,
      'local.yaml':
        'app: { env: local }\nc7: { enabled: true, internalToken: "c7-secret-token" }\n',
    });
    expect(() => loadConfig({ configDir: dir, env: 'local' })).toThrow(/orgId 为空/);
  });

  it('enabled=true 但 nats.url 为空或协议非法拒绝启动', () => {
    const base = 'app: { env: local }\nc7: { enabled: true, internalToken: "t", orgId: org-1, nats: { url: ';
    const emptyDir = writeConfigDir({
      'base.yaml': BASE,
      'local.yaml': `${base}"" } }\n`,
    });
    expect(() => loadConfig({ configDir: emptyDir, env: 'local' })).toThrow(/nats\.url 为空/);

    const badDir = writeConfigDir({
      'base.yaml': BASE,
      'local.yaml': `${base}"http://nats:4222" } }\n`,
    });
    expect(() => loadConfig({ configDir: badDir, env: 'local' })).toThrow(/url 非法/);
  });

  it('deltaPageSize 大于 maxDeltaPageSize 拒绝启动', () => {
    const dir = writeConfigDir({
      'base.yaml': BASE,
      'local.yaml': `
app: { env: local }
c7:
  enabled: true
  internalToken: "c7-secret-token"
  orgId: org-1
  deltaPageSize: 200
  maxDeltaPageSize: 100
`,
    });
    expect(() => loadConfig({ configDir: dir, env: 'local' })).toThrow(
      /c7\.deltaPageSize 不能大于 c7\.maxDeltaPageSize/,
    );
  });

  it('enabled=false 时缺 token/org 不阻塞启动', () => {
    const dir = writeConfigDir({
      'base.yaml': BASE,
      'local.yaml': 'app: { env: local }\nc7: { enabled: false }\n',
    });
    const cfg = loadConfig({ configDir: dir, env: 'local' });
    expect(cfg.c7.enabled).toBe(false);
    expect(cfg.c7.warnings).toEqual([]);
  });
});
