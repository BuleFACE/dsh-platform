import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import {
  MAX_CANONICAL_PAYLOAD_BYTES,
  MAX_CANONICAL_PAYLOAD_CHARS,
  MAX_CANONICAL_STRING_BYTES,
  compactCanonicalPayload,
} from './canonical-payload.js';
import { canonicalEventFixtures } from '../../shared/src/events/fixtures.js';
import {
  MAX_INLINE_PAYLOAD_BYTES,
  MAX_PAYLOAD_STRING_BYTES,
  validateCanonicalEventInput,
} from '../../shared/src/events/validation.js';
import type { CanonicalEventInput, CanonicalEventType } from '../../shared/src/events/types.js';

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function jsonBytes(value: unknown): number {
  return utf8Bytes(JSON.stringify(value));
}

function payloadWithJsonBytes(total: number): Record<string, unknown> {
  const base = {
    outcome: 'finished',
    text: 'x'.repeat(6_000),
    message: 'y'.repeat(6_000),
    padding: '',
  };
  const baseBytes = jsonBytes(base);
  const padding = 'z'.repeat(total - baseBytes);
  const payload = { ...base, padding };
  expect(jsonBytes(payload)).toBe(total);
  return payload;
}

function maxStringBytes(value: unknown): number {
  if (typeof value === 'string') return utf8Bytes(value);
  if (Array.isArray(value)) {
    return value.reduce((max, item) => Math.max(max, maxStringBytes(item)), 0);
  }
  if (typeof value === 'object' && value !== null) {
    return Object.values(value).reduce<number>(
      (max, item) => Math.max(max, maxStringBytes(item)),
      0,
    );
  }
  return 0;
}

function isWellFormed(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function expectCanonicalBudget(value: unknown): void {
  expect(jsonBytes(value)).toBeLessThanOrEqual(MAX_CANONICAL_PAYLOAD_BYTES);
  expect(maxStringBytes(value)).toBeLessThanOrEqual(MAX_CANONICAL_STRING_BYTES);
}

function sharedIssues(type: CanonicalEventType, payload: unknown): string[] {
  return validateCanonicalEventInput({
    ...canonicalEventFixtures.runStarted,
    type,
    payloadInline: payload as Record<string, unknown>,
  } as CanonicalEventInput);
}

describe('canonical payload 字段级截断', () => {
  it('字节预算与 shared 契约一致', () => {
    expect(MAX_CANONICAL_PAYLOAD_BYTES).toBe(MAX_INLINE_PAYLOAD_BYTES);
    expect(MAX_CANONICAL_STRING_BYTES).toBe(MAX_PAYLOAD_STRING_BYTES);
    expect(MAX_CANONICAL_PAYLOAD_CHARS).toBe(MAX_CANONICAL_PAYLOAD_BYTES);
  });

  it('恰好 16KiB 原样保留，16KiB+1 截断但保留 outcome 与 preview', () => {
    const exact = payloadWithJsonBytes(MAX_CANONICAL_PAYLOAD_BYTES);
    const untouched = compactCanonicalPayload('run.finished', exact);
    expect(untouched).toEqual(exact);

    const oversized = payloadWithJsonBytes(MAX_CANONICAL_PAYLOAD_BYTES + 1);
    const compacted = compactCanonicalPayload('run.finished', oversized) as Record<string, unknown>;
    expect(compacted.outcome).toBe('finished');
    expect(compacted.truncated).toBe(true);
    expect(compacted.originalLength).toBe(MAX_CANONICAL_PAYLOAD_BYTES + 1);
    expect(typeof compacted.preview).toBe('string');
    expectCanonicalBudget(compacted);
  });

  it('长 final 文本只保留 UTF-8 8KiB preview，outcome 不被丢弃', () => {
    const text = 'y'.repeat(100_000);
    const compacted = compactCanonicalPayload('run.finished', {
      outcome: 'finished',
      text,
    }) as Record<string, unknown>;
    expect(compacted.outcome).toBe('finished');
    expect(compacted.truncated).toBe(true);
    expect(typeof compacted.text).toBe('string');
    const preview = compacted.text as string;
    expect(utf8Bytes(preview)).toBeLessThanOrEqual(MAX_CANONICAL_STRING_BYTES);
    expect(preview.length).toBeLessThan(text.length);
    expect(isWellFormed(preview)).toBe(true);
    expectCanonicalBudget(compacted);
  });

  it('长 tool result 保留 callId/status/errorCode，result preview 受 8KiB 约束', () => {
    const compacted = compactCanonicalPayload('tool.call.finished', {
      callId: 'call-1',
      toolName: 'read',
      status: 'failed',
      errorCode: 'E_READ',
      result: 'z'.repeat(100_000),
    }) as Record<string, unknown>;
    expect(compacted.callId).toBe('call-1');
    expect(compacted.toolName).toBe('read');
    expect(compacted.status).toBe('failed');
    expect(compacted.errorCode).toBe('E_READ');
    expect(compacted.truncated).toBe(true);
    expect(compacted.result).toMatchObject({ truncated: true });
    const result = compacted.result as { preview?: string; originalLength?: number };
    expect(result.preview).toBeTruthy();
    expect(utf8Bytes(result.preview as string)).toBeLessThanOrEqual(MAX_CANONICAL_STRING_BYTES);
    expect(result.originalLength).toBeGreaterThan(100_000);
    expectCanonicalBudget(compacted);
  });

  it('不可序列化 payload 保留控制字段并显式标记，不抛出', () => {
    const compacted = compactCanonicalPayload('run.finished', {
      outcome: 'finished',
      text: 'ok',
      circular: BigInt(7),
    }) as Record<string, unknown>;
    expect(compacted.outcome).toBe('finished');
    expect(compacted.truncated).toBe(true);
    expect(compacted.unserializable).toBe(true);
    expect(typeof compacted.preview).toBe('string');
    expect(() => JSON.stringify(compacted)).not.toThrow();
    expectCanonicalBudget(compacted);
  });

  it('非对象超大 payload 也给 truncated 与受控 preview', () => {
    const compacted = compactCanonicalPayload('text.delta', 'q'.repeat(40_000)) as Record<
      string,
      unknown
    >;
    expect(compacted.truncated).toBe(true);
    expect(compacted.originalType).toBe('string');
    expect(utf8Bytes(compacted.preview as string)).toBeLessThanOrEqual(1_024);
    expectCanonicalBudget(compacted);
  });

  it.each([
    ['ASCII 8193', 'x'.repeat(8_193), 8_192],
    ['ASCII 9000', 'x'.repeat(9_000), 8_192],
  ])('%s：preview 不超过 8KiB 且不切断字符', (_label, text, expectedBytes) => {
    const compacted = compactCanonicalPayload('text.delta', {
      index: 0,
      text,
    }) as Record<string, unknown>;
    expect(utf8Bytes(compacted.text as string)).toBe(expectedBytes);
    expect(isWellFormed(compacted.text as string)).toBe(true);
    expect(compacted.index).toBe(0);
    expectCanonicalBudget(compacted);
  });

  it.each([
    ['CJK 2731', 2_731],
    ['CJK 4000', 4_000],
  ])('%s：按码点截断到 8190 字节，无孤立代理项', (_label, count) => {
    const text = '中'.repeat(count);
    const compacted = compactCanonicalPayload('text.delta', { text }) as Record<string, unknown>;
    const preview = compacted.text as string;
    expect(utf8Bytes(preview)).toBeLessThanOrEqual(MAX_CANONICAL_STRING_BYTES);
    expect(utf8Bytes(preview)).toBe(8_190);
    expect(preview).toHaveLength(2_730);
    expect(isWellFormed(preview)).toBe(true);
    expectCanonicalBudget(compacted);
  });

  it('emoji 2049：保留完整代理对，preview 恰为 8192 字节', () => {
    const compacted = compactCanonicalPayload('text.delta', {
      text: '😀'.repeat(2_049),
    }) as Record<string, unknown>;
    const preview = compacted.text as string;
    expect(preview).toHaveLength(4_096);
    expect(utf8Bytes(preview)).toBe(8_192);
    expect(isWellFormed(preview)).toBe(true);
    expectCanonicalBudget(compacted);
  });

  it('字符串恰好 8192 字节且总 payload 未超限时原样保留', () => {
    const text = 'x'.repeat(MAX_CANONICAL_STRING_BYTES);
    const payload = { outcome: 'finished', text };
    const compacted = compactCanonicalPayload('run.finished', payload);
    expect(compacted).toEqual(payload);
    expect((compacted as { truncated?: unknown }).truncated).toBeUndefined();
  });

  it('bridge 截断输出直接通过 shared canonical 校验，不出现 shared-invalid', () => {
    const cases: Array<[CanonicalEventType, Record<string, unknown>]> = [
      ['run.finished', { outcome: 'finished', text: 'x'.repeat(9_000) }],
      [
        'tool.call.finished',
        {
          callId: 'call-1',
          tool: 'read',
          toolName: 'read',
          status: 'failed',
          errorCode: 'E_READ',
          result: 'z'.repeat(20_000),
        },
      ],
      [
        'run.error',
        {
          code: 'E_BOOM',
          message: 'boom',
          stderr: 'stack'.repeat(3_000),
        },
      ],
      ['text.delta', { index: 0, nativeType: 'text', text: '😀'.repeat(2_049) }],
      ['run.started', { resumed: false, cwd: '/root/workspace' }],
    ];

    for (const [type, payload] of cases) {
      const compacted = compactCanonicalPayload(type, payload);
      expectCanonicalBudget(compacted);
      expect(sharedIssues(type, compacted)).toEqual([]);
    }

    expect(sharedIssues('run.finished', compactCanonicalPayload('run.finished', 'x'.repeat(40_000)))).toEqual([]);
  });
});
