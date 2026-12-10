/**
 * B33-I06 · 信封校验单测：复用冻结 schema 与 I02 同口径判据。
 *
 * 样例目录 `docs/design/schemas/samples/`：valid / degraded / invalid 各一 +
 * 三条 command-* 动词样例；另补一条跨字段语义反例（`type` 与 `verb` 不一致）。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadEnvelopeSchema, parseCommandSubject, validateEnvelope } from '../src/envelope.js';
import type { CommandEnvelope, EnvelopeStatus } from '../src/types.js';

function repoRoot(): string {
  return resolve(dirname(__filename), '..', '..', '..');
}

const SAMPLES_DIR = resolve(repoRoot(), 'docs/design/schemas/samples');

const EXPECT_STATUS: Record<string, EnvelopeStatus> = {
  'command-turn.json': 'valid',
  'command-close.json': 'valid',
  'command-resume.json': 'valid',
  'envelope-valid.json': 'valid',
  'envelope-degraded.json': 'degraded',
  'envelope-invalid.json': 'invalid',
};

describe('命令信封校验（冻结 schema）', () => {
  it('schema 文件可加载且为 draft-07 子集', () => {
    const schema = loadEnvelopeSchema();
    expect(schema.$schema).toContain('draft-07');
    expect(schema.additionalProperties).toBe(false);
  });

  it.each(readdirSync(SAMPLES_DIR).filter((f) => f.endsWith('.json')).sort())(
    '样例 %s 分类符合 I02 口径',
    (file) => {
      const envelope = JSON.parse(readFileSync(resolve(SAMPLES_DIR, file), 'utf8')) as unknown;
      const result = validateEnvelope(envelope);
      const expected = EXPECT_STATUS[file];
      expect(expected).toBeDefined();
      expect(result.status).toBe(expected);
      if (result.status === 'invalid') {
        expect(result.issues.length).toBeGreaterThan(0);
      }
    },
  );

  it('跨字段语义反例：type 与 verb 不一致判 invalid', () => {
    const valid = JSON.parse(
      readFileSync(resolve(SAMPLES_DIR, 'command-turn.json'), 'utf8'),
    ) as Record<string, unknown>;
    const result = validateEnvelope({ ...valid, type: 'command.close' });
    expect(result.status).toBe('invalid');
    expect(result.issues.some((i) => i.path === '/type')).toBe(true);
  });

  it('非法 JSON 报文判 invalid，不抛未捕获错误', () => {
    const result = validateEnvelope('{not-json');
    expect(result.status).toBe('invalid');
    expect(result.issues.length).toBeGreaterThan(0);
  });
});

/** v1 最小信封（缺 v2 新增必填项）。 */
function v1Base(over: Partial<CommandEnvelope> = {}): CommandEnvelope {
  return {
    commandId: '01JC4ZAB7N4R8S2T6V0W3X5Y7Z',
    sessionId: 's-mfrggzdfmztw',
    verb: 'turn',
    issuedAt: '2026-12-10T04:00:00.000Z',
    producer: 'platform-core',
    schemaVersion: '1.0',
    ...over,
  };
}

describe('双版本分流（契约 §三（三）v1 兼容读规则）', () => {
  it('v1 缺 v2 必填项：补全默认值后执行，记 upgraded=true', () => {
    const result = validateEnvelope(v1Base());
    expect(result.status).toBe('degraded');
    expect(result.upgraded).toBe(true);
    const env = result.envelope;
    expect(env).not.toBeNull();
    expect(env?.domain).toBe('business');
    expect(env?.type).toBe('command.turn');
    expect(env?.deadlineMs).toBe(120_000);
    expect(env?.caller).toEqual({ kind: 'rest', id: 'unknown' });
    expect(env?.payload).toEqual({});
    expect(env?.upgraded).toBe(true);
  });

  it('v2 严格校验：缺必填即 invalid，不猜不补', () => {
    // 缺 caller。
    const missingCaller: CommandEnvelope = {
      ...v1Base(),
      schemaVersion: '2.0',
      domain: 'business',
      type: 'command.turn',
      deadlineMs: 120_000,
      payload: {},
    };
    const result = validateEnvelope(missingCaller);
    expect(result.status).toBe('invalid');
    expect(result.upgraded).toBe(false);
    expect(result.envelope).toBeNull();
    expect(result.issues.some((i) => i.path === '/' && i.message.includes('caller'))).toBe(true);

    // 完整 v2：通过且不升级。
    const ok = validateEnvelope({
      ...v1Base(),
      schemaVersion: '2.0',
      domain: 'business',
      type: 'command.turn',
      deadlineMs: 120_000,
      caller: { kind: 'rest', id: 'token:c7' },
      payload: {},
    });
    expect(ok.status).toBe('degraded');
    expect(ok.upgraded).toBe(false);
    expect(ok.envelope?.upgraded).toBeFalsy();
  });

  it('未知 / 缺省 schemaVersion 判 invalid（TERM 不重试口径）', () => {
    expect(validateEnvelope({ ...v1Base(), schemaVersion: '3.0' }).status).toBe('invalid');
    const { schemaVersion: _dropped, ...noVersion } = v1Base();
    expect(validateEnvelope(noVersion).status).toBe('invalid');
  });
});

describe('命令主题解析（四段新主题 / 三段旧主题兼容窗口）', () => {
  it('四段新主题：orgId 过字符集，解析出 sid 与 verb，legacy=false', () => {
    const parsed = parseCommandSubject('dsh.cmd.org-a.s-mfrggzdfmztw.turn', 'org-demo');
    expect(parsed).toEqual({
      orgId: 'org-a',
      sessionId: 's-mfrggzdfmztw',
      verb: 'turn',
      legacy: false,
    });
  });

  it('三段旧主题：orgId 取部署默认组织，legacy=true', () => {
    const parsed = parseCommandSubject('dsh.cmd.s-mfrggzdfmztw.turn', 'org-demo');
    expect(parsed).toEqual({
      orgId: 'org-demo',
      sessionId: 's-mfrggzdfmztw',
      verb: 'turn',
      legacy: true,
    });
  });

  it('orgId 字符集非法 / 段数不对 / 前缀不符 / 缺默认组织 → null', () => {
    expect(parseCommandSubject('dsh.cmd.Org-A.sid.turn', 'org-demo')).toBeNull();
    expect(parseCommandSubject('dsh.cmd.org_A.sid.turn', 'org-demo')).toBeNull();
    expect(parseCommandSubject('dsh.cmd.sid.turn')).toBeNull();
    expect(parseCommandSubject('dsh.cmd.org-a.sid')).toBeNull();
    expect(parseCommandSubject('other.cmd.org-a.sid.turn')).toBeNull();
  });
});
