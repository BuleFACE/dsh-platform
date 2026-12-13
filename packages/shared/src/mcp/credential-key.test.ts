import { describe, expect, it } from 'vitest';
import {
  CREDENTIAL_KEY_INVALID,
  CREDENTIAL_REF_KEY_PATTERN,
  CredentialKeyError,
  MCP_CREDENTIAL_KEY_PREFIX,
  credentialKeyFor,
} from './credential-key.js';

/** ULID 规范字形（26 位，Crockford base32）。 */
const ULID = '01J8Z5Q9K4N7P2R6T8V0W3XY4M';

describe('credentialKeyFor · MCP 凭据键约定（B39-I02 / #452）', () => {
  it('ULID 形态：键 = MCP_ + 大写 id，且满足 refs 键规则', () => {
    const key = credentialKeyFor(ULID);
    expect(key).toBe(`${MCP_CREDENTIAL_KEY_PREFIX}${ULID}`);
    expect(CREDENTIAL_REF_KEY_PATTERN.test(key)).toBe(true);
  });

  it('规范化：小写 id 与大写 id 落到同一个键（避免同一连接写两条键）', () => {
    expect(credentialKeyFor(ULID.toLowerCase())).toBe(credentialKeyFor(ULID));
  });

  it('含空格的 connectionId 抛错（有损清洗会制造键碰撞，故拒绝）', () => {
    expect(() => credentialKeyFor('a b')).toThrowError(CredentialKeyError);
    expect(() => credentialKeyFor('a b')).toThrowError(
      expect.objectContaining({ code: CREDENTIAL_KEY_INVALID }),
    );
  });

  it('连字符 / 点号 / 冒号 / 斜杠 一律抛错（不做静默替换）', () => {
    for (const bad of ['a-b', 'a.b', 'a:b', 'a/b', 'a b', 'a\tb']) {
      expect(() => credentialKeyFor(bad)).toThrowError(
        expect.objectContaining({ code: CREDENTIAL_KEY_INVALID }),
      );
    }
  });

  it('空串 / 纯空白 / 首尾空白 抛错', () => {
    for (const bad of ['', ' ', '  ', ` ${ULID}`, `${ULID} `]) {
      expect(() => credentialKeyFor(bad)).toThrowError(
        expect.objectContaining({ code: CREDENTIAL_KEY_INVALID }),
      );
    }
  });

  it('超长（>64）抛错；边界 64 通过', () => {
    expect(() => credentialKeyFor('A'.repeat(65))).toThrowError(
      expect.objectContaining({ code: CREDENTIAL_KEY_INVALID }),
    );
    const key = credentialKeyFor('A'.repeat(64));
    expect(CREDENTIAL_REF_KEY_PATTERN.test(key)).toBe(true);
  });

  it('纯数字 id 也可（前缀 M 保证首字符为字母）', () => {
    expect(credentialKeyFor('123456')).toBe(`${MCP_CREDENTIAL_KEY_PREFIX}123456`);
  });

  it('错误串不回显除 connectionId 规则外的任何内容，且不产生凭据值', () => {
    let caught: unknown;
    try {
      credentialKeyFor('a b');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CredentialKeyError);
    expect(caught instanceof Error ? caught.message : '').toContain('credential key');
  });
});
