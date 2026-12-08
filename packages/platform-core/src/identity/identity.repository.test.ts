import { describe, expect, it } from 'vitest';
import { isUlid } from '@dsh/shared';
import {
  AGENT_STATUSES,
  CREDENTIAL_STATUSES,
  IDENTITY_REPOSITORY,
  IdentityConflictError,
  IdentityRepository,
  SCRYPT_PARAMS,
  canTransitionAgent,
  generateSecret,
  hashSecret,
  isAgentStatus,
  isCredentialStatus,
  verifySecret,
  type PgPoolLike,
} from './identity.repository.js';

class FakePool implements PgPoolLike {
  readonly calls: { text: string; params?: unknown[] }[] = [];
  private readonly queue: { rows: Record<string, unknown>[] }[] = [];

  enqueue(result: { rows: Record<string, unknown>[] }): this {
    this.queue.push(result);
    return this;
  }

  fail(error: unknown): this {
    this.queue.push({ rows: [], ...{ __error: error } } as never);
    this.errors.push(error);
    return this;
  }

  private readonly errors: unknown[] = [];

  async query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> {
    this.calls.push({ text, params });
    if (this.errors.length > 0 && this.queue.length > 0) {
      const err = this.errors.shift();
      this.queue.shift();
      throw err;
    }
    const next = this.queue.shift();
    if (next === undefined) return { rows: [] };
    return next;
  }

  get lastCall(): { text: string; params?: unknown[] } {
    return this.calls[this.calls.length - 1];
  }
}

function agentRow(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    agent_id: 'agt_01HXYZ00000000000000000000',
    org_id: 'org-1',
    display_name: '运维管家',
    responsible_id: 'u-1',
    status: 'active',
    created_at: '2026-12-04T01:00:00Z',
    retired_at: null,
    ...overrides,
  };
}

function credentialRow(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    credential_id: 'cred_01HXYZ00000000000000000000',
    agent_id: 'agt_01HXYZ00000000000000000000',
    secret_hash: 'scrypt$16384$8$1$c2FsdA$aGFzaA',
    status: 'active',
    expires_at: null,
    created_at: '2026-12-04T01:00:00Z',
    ...overrides,
  };
}

describe('枚举与状态机', () => {
  it('三态 agent / 两态 credential', () => {
    expect(AGENT_STATUSES).toEqual(['active', 'suspended', 'retired']);
    expect(CREDENTIAL_STATUSES).toEqual(['active', 'revoked']);
    for (const s of AGENT_STATUSES) expect(isAgentStatus(s)).toBe(true);
    for (const s of CREDENTIAL_STATUSES) expect(isCredentialStatus(s)).toBe(true);
    expect(isAgentStatus('disabled')).toBe(false);
    expect(isCredentialStatus('expired')).toBe(false);
  });

  it('active ⇄ suspended，两者都能 retired，retired 是终态', () => {
    expect(canTransitionAgent('active', 'suspended')).toBe(true);
    expect(canTransitionAgent('suspended', 'active')).toBe(true);
    expect(canTransitionAgent('active', 'retired')).toBe(true);
    expect(canTransitionAgent('suspended', 'retired')).toBe(true);
    expect(canTransitionAgent('retired', 'active')).toBe(false);
    expect(canTransitionAgent('retired', 'suspended')).toBe(false);
    expect(canTransitionAgent('active', 'active')).toBe(false);
  });

  it('DI token 稳定', () => {
    expect(IDENTITY_REPOSITORY).toBe('IDENTITY_REPOSITORY');
  });
});

describe('scrypt 哈希（禁 argon2/bcrypt）', () => {
  it('参数是 Node 文档的交互式档 N=16384/r=8/p=1/keylen=32', () => {
    expect(SCRYPT_PARAMS).toEqual({ N: 16384, r: 8, p: 1, keylen: 32 });
  });

  it('哈希串自描述：scrypt$N$r$p$salt$hash，同一明文两次哈希不同（带盐）', async () => {
    const a = await hashSecret('dsh_sk_secret');
    const b = await hashSecret('dsh_sk_secret');
    expect(a).toMatch(/^scrypt\$16384\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    expect(a).not.toBe(b);
    expect(a).not.toContain('dsh_sk_secret');
  });

  it('正确明文通过、错误明文不通过', async () => {
    const stored = await hashSecret('dsh_sk_secret');
    expect(await verifySecret('dsh_sk_secret', stored)).toBe(true);
    expect(await verifySecret('dsh_sk_secreT', stored)).toBe(false);
    expect(await verifySecret('', stored)).toBe(false);
    expect(await verifySecret('dsh_sk_secret', null)).toBe(false);
    expect(await verifySecret('dsh_sk_secret', '')).toBe(false);
  });

  it('坏哈希串一律 false（不抛错、不泄露原因）', async () => {
    for (const bad of [
      'plaintext',
      'bcrypt$1$2$3$4$5',
      'argon2id$v=19$m=65536$c2FsdA$aGFzaA',
      'scrypt$0$8$1$c2FsdA$aGFzaA',
      'scrypt$x$8$1$c2FsdA$aGFzaA',
      'scrypt$16384$8$1$c2FsdA',
    ]) {
      expect(await verifySecret('dsh_sk_secret', bad)).toBe(false);
    }
  });

  it('换参数后老哈希仍可校验（参数读自哈希串，不读全局）', async () => {
    const stored = await hashSecret('dsh_sk_secret', { N: 1024, r: 8, p: 1 });
    expect(stored.startsWith('scrypt$1024$8$1$')).toBe(true);
    expect(await verifySecret('dsh_sk_secret', stored)).toBe(true);
  });

  it('空明文哈希直接抛错（不会写出一个空口令的凭据）', async () => {
    await expect(hashSecret('')).rejects.toThrow(/secret 不能为空/);
  });

  it('generateSecret 带前缀、长度稳定、两次不同', () => {
    const a = generateSecret();
    const b = generateSecret();
    expect(a.startsWith('dsh_sk_')).toBe(true);
    expect(a.length).toBe('dsh_sk_'.length + 43);
    expect(a).not.toBe(b);
  });
});

describe('createAgent', () => {
  it('默认生成 agt_+ULID，字段原样落库', async () => {
    const pool = new FakePool().enqueue({ rows: [agentRow()] });
    const repo = new IdentityRepository(pool);
    const agent = await repo.createAgent({
      orgId: 'org-1',
      displayName: '运维管家',
      responsibleId: 'u-1',
    });
    const params = pool.lastCall.params as Array<string | null>;
    expect(params[0].startsWith('agt_')).toBe(true);
    expect(isUlid(params[0].slice(4))).toBe(true);
    expect(params.slice(1)).toEqual(['org-1', '运维管家', 'u-1', null, 'member']);
    expect(agent.status).toBe('active');
    expect(agent.presetId).toBeNull();
  });

  it('带 presetId 建 agent：preset_id 落库并回读；不带则写 null', async () => {
    const boundPool = new FakePool().enqueue({
      rows: [agentRow({ preset_id: 'ps-1' })],
    });
    const bound = await new IdentityRepository(boundPool).createAgent({
      orgId: 'org-1',
      displayName: '绑定管家',
      responsibleId: 'u-1',
      presetId: '  ps-1  ',
    });
    const boundParams = boundPool.lastCall.params as Array<string | null>;
    expect(boundParams.slice(1)).toEqual(['org-1', '绑定管家', 'u-1', 'ps-1', 'member']);
    expect(bound.presetId).toBe('ps-1');

    const plainPool = new FakePool().enqueue({ rows: [agentRow()] });
    const plain = await new IdentityRepository(plainPool).createAgent({
      orgId: 'org-1',
      displayName: '裸管家',
      responsibleId: 'u-1',
    });
    const plainParams = plainPool.lastCall.params as Array<string | null>;
    expect(plainParams.slice(1)).toEqual(['org-1', '裸管家', 'u-1', null, 'member']);
    expect(plain.presetId).toBeNull();
  });

  it('显式 agentId 必须是 agt_+ULID，否则抛错且不查库', async () => {
    const pool = new FakePool();
    const repo = new IdentityRepository(pool);
    await expect(
      repo.createAgent({ orgId: 'o', displayName: 'd', responsibleId: 'r', agentId: 'agent-7' }),
    ).rejects.toThrow(/agentId 非法/);
    await expect(
      repo.createAgent({ orgId: 'o', displayName: 'd', responsibleId: 'r', agentId: 'agt_notaulid' }),
    ).rejects.toThrow(/agentId 非法/);
    expect(pool.calls).toHaveLength(0);
  });

  it('空字段不查库', async () => {
    const pool = new FakePool();
    const repo = new IdentityRepository(pool);
    await expect(repo.createAgent({ orgId: '', displayName: 'd', responsibleId: 'r' })).rejects.toThrow(/orgId/);
    await expect(repo.createAgent({ orgId: 'o', displayName: '', responsibleId: 'r' })).rejects.toThrow(
      /displayName/,
    );
    await expect(repo.createAgent({ orgId: 'o', displayName: 'd', responsibleId: '' })).rejects.toThrow(
      /responsibleId/,
    );
    expect(pool.calls).toHaveLength(0);
  });

  it('23505 归一成 IdentityConflictError；其它 PG 错误不吞', async () => {
    const pool = new FakePool().fail(Object.assign(new Error('dup'), { code: '23505' }));
    const repo = new IdentityRepository(pool);
    await expect(
      repo.createAgent({ orgId: 'o', displayName: 'd', responsibleId: 'r' }),
    ).rejects.toBeInstanceOf(IdentityConflictError);

    const pool2 = new FakePool().fail(Object.assign(new Error('boom'), { code: '42P01' }));
    const repo2 = new IdentityRepository(pool2);
    await expect(repo2.createAgent({ orgId: 'o', displayName: 'd', responsibleId: 'r' })).rejects.toThrow(
      /boom/,
    );
  });
});

describe('getAgent / listAgents', () => {
  it('未命中返回 null；命中映射字段（含 presetId 回读）', async () => {
    const pool = new FakePool().enqueue({ rows: [] });
    const repo = new IdentityRepository(pool);
    expect(await repo.getAgent('agt_x')).toBeNull();

    pool.enqueue({ rows: [agentRow({ status: 'suspended', preset_id: 'ps-1' })] });
    const agent = await repo.getAgent('agt_x');
    expect(agent).toMatchObject({ orgId: 'org-1', status: 'suspended', responsibleId: 'u-1', presetId: 'ps-1' });

    pool.enqueue({ rows: [agentRow()] });
    const plain = await repo.getAgent('agt_x');
    expect(plain?.presetId).toBeNull();
  });

  it('DB 返回非法 status 抛错', async () => {
    const pool = new FakePool().enqueue({ rows: [agentRow({ status: 'disabled' })] });
    const repo = new IdentityRepository(pool);
    await expect(repo.getAgent('agt_x')).rejects.toThrow(/状态非法/);
  });

  it('listAgents：不传 status 只按 org；传了加状态过滤；limit 走占位符', async () => {
    const pool = new FakePool().enqueue({ rows: [agentRow()] });
    const repo = new IdentityRepository(pool);
    await repo.listAgents('org-1');
    expect(pool.lastCall.text).toContain('WHERE org_id = $1');
    expect(pool.lastCall.params).toEqual(['org-1', 100]);

    pool.enqueue({ rows: [] });
    await repo.listAgents('org-1', { status: 'retired', limit: 5 });
    expect(pool.lastCall.text).toContain('WHERE org_id = $1 AND status = $2');
    expect(pool.lastCall.params).toEqual(['org-1', 'retired', 5]);
  });

  it('listAgents 非法入参不查库', async () => {
    const pool = new FakePool();
    const repo = new IdentityRepository(pool);
    await expect(repo.listAgents('')).rejects.toThrow(/orgId/);
    await expect(repo.listAgents('org-1', { limit: 0 })).rejects.toThrow(/limit/);
    await expect(repo.listAgents('org-1', { status: 'disabled' as unknown as 'active' })).rejects.toThrow(
      /status 非法/,
    );
    expect(pool.calls).toHaveLength(0);
  });
});

describe('setAgentStatus', () => {
  it('合法迁移走条件 UPDATE（带旧状态）', async () => {
    const pool = new FakePool()
      .enqueue({ rows: [agentRow({ status: 'active' })] })
      .enqueue({ rows: [agentRow({ status: 'suspended' })] });
    const repo = new IdentityRepository(pool);
    const agent = await repo.setAgentStatus('agt_x', 'suspended');
    expect(agent.status).toBe('suspended');
    expect(pool.calls[1].text).toContain('WHERE agent_id = $1 AND status = $2');
    expect(pool.calls[1].params).toEqual(['agt_x', 'active', 'suspended']);
  });

  it('进入 retired 写 retired_at；SQL 用 CASE 仅在退役时戳 now()', async () => {
    const pool = new FakePool()
      .enqueue({ rows: [agentRow({ status: 'active' })] })
      .enqueue({ rows: [agentRow({ status: 'retired', retired_at: '2026-12-04T02:00:00.000Z' })] });
    const repo = new IdentityRepository(pool);
    const retired = await repo.setAgentStatus('agt_x', 'retired');
    expect(retired.status).toBe('retired');
    expect(retired.retiredAt).toBe('2026-12-04T02:00:00.000Z');
    expect(pool.calls[1].text).toContain("retired_at = CASE WHEN $3 = 'retired' THEN now() ELSE retired_at END");
  });

  it('非法迁移 / 不存在 / 并发冲突都抛错', async () => {
    const pool = new FakePool().enqueue({ rows: [agentRow({ status: 'retired' })] });
    const repo = new IdentityRepository(pool);
    await expect(repo.setAgentStatus('agt_x', 'active')).rejects.toThrow(/非法迁移/);

    const pool2 = new FakePool().enqueue({ rows: [] });
    const repo2 = new IdentityRepository(pool2);
    await expect(repo2.setAgentStatus('agt_x', 'suspended')).rejects.toThrow(/不存在/);

    const pool3 = new FakePool()
      .enqueue({ rows: [agentRow({ status: 'active' })] })
      .enqueue({ rows: [] });
    const repo3 = new IdentityRepository(pool3);
    await expect(repo3.setAgentStatus('agt_x', 'suspended')).rejects.toThrow(/并发冲突/);
  });
});

describe('issueCredential', () => {
  it('返回明文一次 + 凭据视图（无 secret_hash），库里只存哈希', async () => {
    const pool = new FakePool()
      .enqueue({ rows: [agentRow()] }) // getAgent
      .enqueue({ rows: [credentialRow()] }); // insert
    const repo = new IdentityRepository(pool);
    const { credential, secret } = await repo.issueCredential({ agentId: 'agt_x' });

    expect(secret.startsWith('dsh_sk_')).toBe(true);
    expect(credential).toEqual({
      credentialId: 'cred_01HXYZ00000000000000000000',
      agentId: 'agt_01HXYZ00000000000000000000',
      status: 'active',
      expiresAt: null,
      createdAt: '2026-12-04T01:00:00.000Z',
    });
    expect(JSON.stringify(credential)).not.toContain('secret');

    const params = pool.lastCall.params as string[];
    expect(params[0].startsWith('cred_')).toBe(true);
    expect(isUlid(params[0].slice(5))).toBe(true);
    expect(params[2]).toMatch(/^scrypt\$16384\$8\$1\$/);
    expect(params[2]).not.toContain(secret);
    expect(await verifySecret(secret, params[2])).toBe(true);
    expect(params[3]).toBeNull();
  });

  it('传入 secret 时用它；expiresAt 转 ISO', async () => {
    const pool = new FakePool()
      .enqueue({ rows: [agentRow()] })
      .enqueue({ rows: [credentialRow({ expires_at: '2027-01-01T00:00:00Z' })] });
    const repo = new IdentityRepository(pool);
    const { secret } = await repo.issueCredential({
      agentId: 'agt_x',
      secret: 'dsh_sk_fixed',
      expiresAt: new Date('2027-01-01T00:00:00Z'),
    });
    expect(secret).toBe('dsh_sk_fixed');
    const params = pool.lastCall.params as string[];
    expect(params[3]).toBe('2027-01-01T00:00:00.000Z');
    expect(await verifySecret('dsh_sk_fixed', params[2])).toBe(true);
  });

  it('agent 不存在 / 已退休 → 抛错（不发 INSERT）', async () => {
    const pool = new FakePool().enqueue({ rows: [] });
    const repo = new IdentityRepository(pool);
    await expect(repo.issueCredential({ agentId: 'agt_x' })).rejects.toThrow(/agent 不存在/);
    expect(pool.calls).toHaveLength(1);

    const pool2 = new FakePool().enqueue({ rows: [agentRow({ status: 'retired' })] });
    const repo2 = new IdentityRepository(pool2);
    await expect(repo2.issueCredential({ agentId: 'agt_x' })).rejects.toThrow(/已退休/);
    expect(pool2.calls).toHaveLength(1);
  });

  it('非法 expiresAt / 空 secret 抛错', async () => {
    const pool = new FakePool().enqueue({ rows: [agentRow()] });
    const repo = new IdentityRepository(pool);
    await expect(
      repo.issueCredential({ agentId: 'agt_x', expiresAt: new Date('nope') }),
    ).rejects.toThrow(/expiresAt/);

    const pool2 = new FakePool().enqueue({ rows: [agentRow()] });
    const repo2 = new IdentityRepository(pool2);
    await expect(repo2.issueCredential({ agentId: 'agt_x', secret: '' })).rejects.toThrow(
      /secret 不能为空/,
    );
  });
});

describe('listCredentials / revokeCredential', () => {
  it('默认只列 active；includeRevoked 才带吊销的', async () => {
    const pool = new FakePool().enqueue({ rows: [credentialRow()] });
    const repo = new IdentityRepository(pool);
    await repo.listCredentials('agt_x');
    expect(pool.lastCall.text).toContain("AND status = 'active'");
    expect(pool.lastCall.params).toEqual(['agt_x', 100]);

    pool.enqueue({ rows: [] });
    await repo.listCredentials('agt_x', { includeRevoked: true, limit: 3 });
    expect(pool.lastCall.text).not.toContain("status = 'active'");
    expect(pool.lastCall.params).toEqual(['agt_x', 3]);
  });

  it('输出绝不含 secret_hash', async () => {
    const pool = new FakePool().enqueue({ rows: [credentialRow()] });
    const repo = new IdentityRepository(pool);
    const list = await repo.listCredentials('agt_x');
    expect(JSON.stringify(list)).not.toContain('scrypt');
  });

  it('revokeCredential 条件 UPDATE；已吊销/不存在抛错', async () => {
    const pool = new FakePool().enqueue({ rows: [credentialRow({ status: 'revoked' })] });
    const repo = new IdentityRepository(pool);
    const revoked = await repo.revokeCredential('cred_x');
    expect(revoked.status).toBe('revoked');
    expect(pool.lastCall.text).toContain("SET status = 'revoked'");
    expect(pool.lastCall.text).toContain("AND status = 'active'");

    const pool2 = new FakePool().enqueue({ rows: [] });
    const repo2 = new IdentityRepository(pool2);
    await expect(repo2.revokeCredential('cred_x')).rejects.toThrow(/不存在或已吊销/);
  });
});

describe('verifyCredential：换令牌路径', () => {
  const agent = agentRow();
  const secret = 'dsh_sk_probe';
  let stored = '';
  const now = new Date('2026-12-04T12:00:00Z');

  it('正确凭据通过，返回 agent + credential（含哈希的行不外泄）', async () => {
    stored = await hashSecret(secret);
    const pool = new FakePool()
      .enqueue({ rows: [agent] })
      .enqueue({ rows: [credentialRow({ secret_hash: stored })] });
    const repo = new IdentityRepository(pool);
    const result = await repo.verifyCredential({ agentId: 'agt_x', secret, now });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.agent.status).toBe('active');
      expect(result.credential.credentialId).toBe('cred_01HXYZ00000000000000000000');
      expect(JSON.stringify(result)).not.toContain('scrypt');
    }
  });

  it('agent 不存在 → agent-missing；非 active → agent-not-active', async () => {
    const pool = new FakePool().enqueue({ rows: [] });
    const repo = new IdentityRepository(pool);
    expect(await repo.verifyCredential({ agentId: 'agt_x', secret })).toEqual({
      ok: false,
      reason: 'agent-missing',
    });

    const pool2 = new FakePool().enqueue({ rows: [agentRow({ status: 'suspended' })] });
    const repo2 = new IdentityRepository(pool2);
    expect(await repo2.verifyCredential({ agentId: 'agt_x', secret })).toEqual({
      ok: false,
      reason: 'agent-not-active',
    });
  });

  it('没有任何 active 凭据 → no-credential；有但不匹配 → mismatch', async () => {
    const pool = new FakePool().enqueue({ rows: [agent] }).enqueue({ rows: [] });
    const repo = new IdentityRepository(pool);
    expect(await repo.verifyCredential({ agentId: 'agt_x', secret })).toEqual({
      ok: false,
      reason: 'no-credential',
    });

    const pool2 = new FakePool()
      .enqueue({ rows: [agent] })
      .enqueue({ rows: [credentialRow({ secret_hash: await hashSecret('other') })] });
    const repo2 = new IdentityRepository(pool2);
    expect(await repo2.verifyCredential({ agentId: 'agt_x', secret })).toEqual({
      ok: false,
      reason: 'mismatch',
    });
  });

  it('多把凭据：任一匹配即通过', async () => {
    const pool = new FakePool()
      .enqueue({ rows: [agent] })
      .enqueue({
        rows: [
          credentialRow({ credential_id: 'cred_new', secret_hash: await hashSecret('nope') }),
          credentialRow({ credential_id: 'cred_old', secret_hash: await hashSecret(secret) }),
        ],
      });
    const repo = new IdentityRepository(pool);
    const result = await repo.verifyCredential({ agentId: 'agt_x', secret, now });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.credential.credentialId).toBe('cred_old');
  });

  it('过期闸：now >= expiresAt → expired，且不同 now 结论不同', async () => {
    const row = credentialRow({
      secret_hash: await hashSecret(secret),
      expires_at: '2026-12-04T11:00:00Z',
    });
    const pool = new FakePool().enqueue({ rows: [agent] }).enqueue({ rows: [row] });
    const repo = new IdentityRepository(pool);
    expect(await repo.verifyCredential({ agentId: 'agt_x', secret, now })).toEqual({
      ok: false,
      reason: 'expired',
    });

    const pool2 = new FakePool()
      .enqueue({ rows: [agent] })
      .enqueue({ rows: [row] });
    const repo2 = new IdentityRepository(pool2);
    const early = new Date('2026-12-04T10:59:59Z');
    expect((await repo2.verifyCredential({ agentId: 'agt_x', secret, now: early })).ok).toBe(true);
  });

  it('空 agentId / 空 secret 直接 mismatch，不查库', async () => {
    const pool = new FakePool();
    const repo = new IdentityRepository(pool);
    expect(await repo.verifyCredential({ agentId: '', secret })).toEqual({ ok: false, reason: 'mismatch' });
    expect(await repo.verifyCredential({ agentId: 'agt_x', secret: '' })).toEqual({
      ok: false,
      reason: 'mismatch',
    });
    expect(pool.calls).toHaveLength(0);
  });

  it('只查 active 凭据（吊销的不进比对）', async () => {
    const pool = new FakePool()
      .enqueue({ rows: [agent] })
      .enqueue({ rows: [credentialRow({ secret_hash: await hashSecret(secret) })] });
    const repo = new IdentityRepository(pool);
    await repo.verifyCredential({ agentId: 'agt_x', secret });
    expect(pool.calls[1].text).toContain("status = 'active'");
  });
});

describe('I-timefix：时间列毫秒不丢', () => {
  it('mapAgent 的 created_at 是 Date（pg 原样返回）→ createdAt 保留毫秒，且不是 Date.toString()', async () => {
    const pool = new FakePool().enqueue({
      rows: [agentRow({ created_at: new Date('2026-12-04T07:26:42.033Z') })],
    });
    const repo = new IdentityRepository(pool);
    const agent = await repo.getAgent('agt_01HXYZ00000000000000000000');
    expect(agent?.createdAt).toBe('2026-12-04T07:26:42.033Z');
    expect(JSON.stringify(agent)).not.toContain('GMT');
  });

  it('mapCredential 的 created_at / expires_at 同样保毫秒；expires_at 为 null 仍是 null', async () => {
    const pool = new FakePool().enqueue({
      rows: [
        credentialRow({
          created_at: new Date('2026-12-04T07:26:42.033Z'),
          expires_at: new Date('2027-01-01T00:00:00.369Z'),
        }),
      ],
    });
    const repo = new IdentityRepository(pool);
    const listed = await repo.listCredentials('agt_01HXYZ00000000000000000000');
    expect(listed[0]?.createdAt).toBe('2026-12-04T07:26:42.033Z');
    expect(listed[0]?.expiresAt).toBe('2027-01-01T00:00:00.369Z');

    const pool2 = new FakePool().enqueue({ rows: [credentialRow({ expires_at: null })] });
    const repo2 = new IdentityRepository(pool2);
    const listed2 = await repo2.listCredentials('agt_01HXYZ00000000000000000000');
    expect(listed2[0]?.expiresAt).toBeNull();
  });
});
