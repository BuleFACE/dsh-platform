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
  schedulerToken: ""
  timeoutMs: 30000
  stream: { heartbeatMs: 15000, idleTimeoutMs: 120000 }
  session: { reusePolicy: warm-pool }
  paths: { openSession: /v1/sessions, stream: /v1/sessions/:id/turns, closeSession: /v1/sessions/:id }
facade:
  basePath: /v1
  models:
    - { id: dsh-default, displayName: DSH 默认, contextLength: 32768 }
scheduler: { warmPool: { min: 0, max: 8 }, sessionPod: { idleTtlSeconds: 900 } }
storage: { mongo: { uri: "mongodb://127.0.0.1:27017/dsh", dbName: dsh } }
audit:
  pg: { enabled: false, url: "postgres://127.0.0.1:5432/dsh", poolMax: 5 }
  ingestToken: ""
  adminToken: ""
`;

describe('配置基线（base + overlay + env）', () => {
  it('无覆盖层时按 base 生效', () => {
    const dir = writeConfigDir({ 'base.yaml': BASE });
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
});
