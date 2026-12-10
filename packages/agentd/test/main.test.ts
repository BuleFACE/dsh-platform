/**
 * B33-L06 · main.ts env 解析与 fail-closed 校验单测。
 *
 * 覆盖：组织子上限 env 正整数校验；默认组织 env 字符集校验；未设置 / 空串不注入。
 * 不启动消费循环（`require.main === module` 守卫），不连 NATS。
 */
import { describe, expect, it } from 'vitest';
import { readConfigEnv } from '../src/main.js';

const BASE_ENV: NodeJS.ProcessEnv = {
  AGENTD_INTERNAL_TOKEN: 'test-token',
  AGENTD_ENGINE_BASEURL: 'http://engine-bridge:8100',
};

function read(env: NodeJS.ProcessEnv) {
  return readConfigEnv({ ...BASE_ENV, ...env });
}

describe('main.ts env 解析', () => {
  it('缺省：per-org 上限 4，默认组织不注入', () => {
    const config = read({});
    expect(config.maxPerOrg).toBe(4);
    expect(config.defaultOrgId).toBeUndefined();
  });

  it('per-org 上限可配：合法正整数透传', () => {
    expect(read({ AGENTD_MAX_INFLIGHT_PER_ORG: '7' }).maxPerOrg).toBe(7);
  });

  it('per-org 上限非法值（0 / 负数 / 非整数 / 非数字）fail-closed 拒启动', () => {
    for (const bad of ['0', '-3', '1.5', 'abc']) {
      expect(() => read({ AGENTD_MAX_INFLIGHT_PER_ORG: bad })).toThrow(/AGENTD_MAX_INFLIGHT_PER_ORG/);
    }
  });

  it('默认组织合法值（org-dsh-test）校验通过并 trim', () => {
    const config = read({ AGENTD_DEFAULT_ORG_ID: '  org-dsh-test  ' });
    expect(config.defaultOrgId).toBe('org-dsh-test');
  });

  it('默认组织非法值（大小写混合 / 下划线 / 过短 / 过长）fail-closed 拒启动', () => {
    for (const bad of ['Org_1', 'ORG', 'x', 'org-1234567890123456789012345678901234567890']) {
      expect(() => read({ AGENTD_DEFAULT_ORG_ID: bad })).toThrow(/AGENTD_DEFAULT_ORG_ID/);
    }
  });

  it('默认组织未设置或空串：保持现状不注入', () => {
    expect(read({ AGENTD_DEFAULT_ORG_ID: '' }).defaultOrgId).toBeUndefined();
    expect(read({}).defaultOrgId).toBeUndefined();
  });
});
