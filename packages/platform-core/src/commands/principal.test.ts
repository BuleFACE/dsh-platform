/**
 * B33-I08 单测：principal 解析中间件（唯一鉴权点）。
 *
 * 三支：有令牌放行 → 固定 principal；无令牌 / 错令牌 / 密钥未配置 → 401 fail-closed。
 * token 比对只在本模块；handler 不碰凭据（结构约束在回执 grep 扫描中复核）。
 */

import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { resolveCommandPrincipal } from './principal.js';

const API_KEY = 'facade-secret-key';

function headers(authorization: string | undefined): Record<string, string | undefined> {
  return { authorization };
}

describe('principal 解析', () => {
  it('有效 Bearer → 固定 service principal，id 为密钥短摘要（不落明文 key）', () => {
    const result = resolveCommandPrincipal(headers(`Bearer ${API_KEY}`), { apiKey: API_KEY });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.principal.kind).toBe('service');
    expect(result.principal.scopes).toEqual(['session:write']);
    const digest = createHash('sha256').update(API_KEY).digest('hex').slice(0, 12);
    expect(result.principal.id).toBe(`key:${digest}`);
    expect(result.principal.id).not.toContain(API_KEY);
  });

  it('scheme 大小写不敏感', () => {
    const result = resolveCommandPrincipal(headers(`bearer ${API_KEY}`), { apiKey: API_KEY });
    expect(result.ok).toBe(true);
  });

  it('缺 authorization 头 → 401', () => {
    const result = resolveCommandPrincipal(headers(undefined), { apiKey: API_KEY });
    expect(result).toEqual({ ok: false, status: 401, code: 'UNAUTHORIZED', message: '缺少有效凭据' });
  });

  it('错令牌 → 401', () => {
    const result = resolveCommandPrincipal(headers('Bearer wrong-key'), { apiKey: API_KEY });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.status).toBe(401);
  });

  it('非 Bearer scheme → 401', () => {
    expect(resolveCommandPrincipal(headers(`Basic ${API_KEY}`), { apiKey: API_KEY }).ok).toBe(false);
    expect(resolveCommandPrincipal(headers(API_KEY), { apiKey: API_KEY }).ok).toBe(false);
  });

  it('多段 / 含空白的令牌 → 401', () => {
    expect(resolveCommandPrincipal(headers('Bearer a b'), { apiKey: API_KEY }).ok).toBe(false);
  });

  it('密钥未配置（空串）→ 一律 401（fail-closed）', () => {
    const result = resolveCommandPrincipal(headers(`Bearer ${API_KEY}`), { apiKey: '' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(401);
  });
});
