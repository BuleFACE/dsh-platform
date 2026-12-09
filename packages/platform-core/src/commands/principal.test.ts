/**
 * B33-I08 单测：principal 解析中间件（唯一鉴权点）。
 *
 * 三支：有令牌放行 → 固定 principal；无令牌 / 错令牌 / 密钥未配置 → 401 fail-closed。
 * token 比对只在本模块；令牌来源经可注入的 `PrincipalTokenProvider` 接缝替换，
 * handler / controller 代码里不出现环境变量键名（结构断言见末组）。
 */

import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  envPrincipalTokenProvider,
  resolveCommandPrincipal,
  type PrincipalTokenProvider,
} from './principal.js';

const API_KEY = 'facade-secret-key';
const FACADE_APIKEY_ENV = 'DSH__FACADE__APIKEY';

function staticProvider(key: string): PrincipalTokenProvider {
  return { getApiKey: () => key };
}

function headers(authorization: string | undefined): Record<string, string | undefined> {
  return { authorization };
}

describe('principal 解析', () => {
  it('有效 Bearer → 固定 service principal，id 为密钥短摘要（不落明文 key）', () => {
    const result = resolveCommandPrincipal(headers(`Bearer ${API_KEY}`), staticProvider(API_KEY));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.principal.kind).toBe('service');
    expect(result.principal.scopes).toEqual(['session:write']);
    const digest = createHash('sha256').update(API_KEY).digest('hex').slice(0, 12);
    expect(result.principal.id).toBe(`key:${digest}`);
    expect(result.principal.id).not.toContain(API_KEY);
  });

  it('scheme 大小写不敏感', () => {
    const result = resolveCommandPrincipal(headers(`bearer ${API_KEY}`), staticProvider(API_KEY));
    expect(result.ok).toBe(true);
  });

  it('缺 authorization 头 → 401', () => {
    const result = resolveCommandPrincipal(headers(undefined), staticProvider(API_KEY));
    expect(result).toEqual({ ok: false, status: 401, code: 'UNAUTHORIZED', message: '缺少有效凭据' });
  });

  it('错令牌 → 401', () => {
    const result = resolveCommandPrincipal(headers('Bearer wrong-key'), staticProvider(API_KEY));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.status).toBe(401);
  });

  it('非 Bearer scheme → 401', () => {
    expect(resolveCommandPrincipal(headers(`Basic ${API_KEY}`), staticProvider(API_KEY)).ok).toBe(false);
    expect(resolveCommandPrincipal(headers(API_KEY), staticProvider(API_KEY)).ok).toBe(false);
  });

  it('多段 / 含空白的令牌 → 401', () => {
    expect(resolveCommandPrincipal(headers('Bearer a b'), staticProvider(API_KEY)).ok).toBe(false);
  });

  it('密钥未配置（空串）→ 一律 401（fail-closed）', () => {
    const result = resolveCommandPrincipal(headers(`Bearer ${API_KEY}`), staticProvider(''));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(401);
  });
});

describe('令牌提供者接缝可替换', () => {
  it('换成另一把密钥的 provider 后，仅该密钥放行，旧密钥被拒', () => {
    const alt = staticProvider('alt-secret-key');
    const ok = resolveCommandPrincipal(headers('Bearer alt-secret-key'), alt);
    expect(ok.ok).toBe(true);
    const rejected = resolveCommandPrincipal(headers(`Bearer ${API_KEY}`), alt);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.status).toBe(401);
  });

  it('默认 env provider 读环境变量；未配置（删除变量）→ getApiKey() 为空串，解析 401', () => {
    const saved = process.env[FACADE_APIKEY_ENV];
    delete process.env[FACADE_APIKEY_ENV];
    try {
      const provider = envPrincipalTokenProvider();
      expect(provider.getApiKey()).toBe('');
      expect(resolveCommandPrincipal(headers(`Bearer ${API_KEY}`), provider).ok).toBe(false);
      process.env[FACADE_APIKEY_ENV] = API_KEY;
      expect(provider.getApiKey()).toBe(API_KEY);
      expect(resolveCommandPrincipal(headers(`Bearer ${API_KEY}`), provider).ok).toBe(true);
    } finally {
      if (saved === undefined) delete process.env[FACADE_APIKEY_ENV];
      else process.env[FACADE_APIKEY_ENV] = saved;
    }
  });
});

describe('handler / controller 不出现令牌环境变量键名', () => {
  const here = dirname(__filename);
  const controllerSource = readFileSync(resolve(here, 'commands.controller.ts'), 'utf8');
  const moduleSource = readFileSync(resolve(here, 'commands.module.ts'), 'utf8');

  it('控制器与模块源码均不引用门面密钥环境变量键名（键名只存在于 principal 提供者）', () => {
    expect(controllerSource).not.toContain(FACADE_APIKEY_ENV);
    expect(moduleSource).not.toContain(FACADE_APIKEY_ENV);
  });
});
