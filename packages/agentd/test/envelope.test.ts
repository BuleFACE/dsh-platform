/**
 * B33-I06 · 信封校验单测：复用冻结 schema 与 I02 同口径判据。
 *
 * 样例目录 `docs/design/schemas/samples/`：valid / degraded / invalid 各一 +
 * 三条 command-* 动词样例；另补一条跨字段语义反例（`type` 与 `verb` 不一致）。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadEnvelopeSchema, validateEnvelope } from '../src/envelope.js';
import type { EnvelopeStatus } from '../src/types.js';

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
