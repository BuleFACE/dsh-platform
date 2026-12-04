import { describe, expect, it } from 'vitest';
import type { PlatformConfig } from '../config/config.loader.js';
import type { C7Config } from './c7.types.js';
import { C7Authorizer } from './authorizer.js';
import type { SessionService } from '../session/session.service.js';
import type { SessionBinding, SessionBindingRepository } from '../session/session-binding.js';

function c7Config(overrides: Partial<C7Config> = {}): C7Config {
  return {
    enabled: true,
    internalToken: 'c7-secret-token',
    orgId: 'org-1',
    nats: {
      url: 'nats://127.0.0.1:4222',
      stream: 'DSH_SESSIONS',
      subjectPrefix: 'dsh.session',
      connectTimeoutMs: 3_000,
      reconnectWaitMs: 1_000,
      maxReconnectAttempts: 10,
      consumeMaxMessages: 32,
      catchUpTimeoutMs: 5_000,
    },
    maxEventsPerSession: 5_000,
    maxProjectedEventsPerSession: 10_000,
    deltaPageSize: 100,
    maxDeltaPageSize: 500,
    heartbeatMs: 15_000,
    maxFrameChars: 524_288,
    allowedToolNames: [],
    allowedArgumentKeys: [],
    warnings: [],
    ...overrides,
  };
}

function platformConfig(overrides: Partial<C7Config> = {}): PlatformConfig {
  return { c7: c7Config(overrides) } as unknown as PlatformConfig;
}

function sessionsWith(handle: { userId?: string } | undefined): SessionService {
  return { getHandle: () => handle } as unknown as SessionService;
}

function binding(overrides: Partial<SessionBinding> = {}): SessionBinding {
  return {
    sessionId: 'sess-1',
    orgId: 'org-1',
    userId: 'user-pg',
    principalType: 'user',
    principalId: 'user-pg',
    executorId: 'local',
    homeId: 'legacy',
    state: 'active',
    sourceVersion: 3,
    projectedAt: null,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

/** fake 仓储：get 解析为 value；value 为 Error 时抛出（模拟 PG 不可达）。 */
function repoReturning(value: SessionBinding | null | Error): SessionBindingRepository {
  return {
    get: async () => {
      if (value instanceof Error) throw value;
      return value;
    },
  } as unknown as SessionBindingRepository;
}

describe('C7Authorizer fail-closed 授权（进程内句柄快路径）', () => {
  it('C7 未启用返回 404，且不依赖 token', async () => {
    const authorizer = new C7Authorizer(platformConfig({ enabled: false }), sessionsWith({ userId: 'user-1' }));
    await expect(authorizer.authorize('sess-1', undefined)).resolves.toMatchObject({ allowed: false, status: 404, code: 'C7_DISABLED' });
  });

  it('缺失/错误/含空白 token 一律 401，无匿名回退', async () => {
    const authorizer = new C7Authorizer(platformConfig(), sessionsWith({ userId: 'user-1' }));
    await expect(authorizer.authorize('sess-1', undefined)).resolves.toMatchObject({ allowed: false, status: 401 });
    await expect(authorizer.authorize('sess-1', '')).resolves.toMatchObject({ allowed: false, status: 401 });
    await expect(authorizer.authorize('sess-1', 'wrong-token')).resolves.toMatchObject({ allowed: false, status: 401 });
    await expect(authorizer.authorize('sess-1', 'c7-secret-token ')).resolves.toMatchObject({ allowed: false, status: 401 });
  });

  it('缺少可信 org 映射时 403', async () => {
    const authorizer = new C7Authorizer(platformConfig({ orgId: '' }), sessionsWith({ userId: 'user-1' }));
    await expect(authorizer.authorize('sess-1', 'c7-secret-token')).resolves.toMatchObject({
      allowed: false,
      status: 403,
      code: 'SESSION_FORBIDDEN',
    });
  });

  it('无 SessionService 且无 PG 仓储、或句柄不在本进程时 404', async () => {
    await expect(new C7Authorizer(platformConfig()).authorize('sess-1', 'c7-secret-token')).resolves.toMatchObject({
      allowed: false,
      status: 404,
      code: 'SESSION_NOT_FOUND',
    });
    const authorizer = new C7Authorizer(platformConfig(), sessionsWith(undefined));
    await expect(authorizer.authorize('sess-1', 'c7-secret-token')).resolves.toMatchObject({
      allowed: false,
      status: 404,
      code: 'SESSION_NOT_FOUND',
    });
  });

  it('句柄 userId 为空或 anonymous 时 403', async () => {
    for (const handle of [{}, { userId: '' }, { userId: '   ' }, { userId: 'Anonymous' }]) {
      const authorizer = new C7Authorizer(platformConfig(), sessionsWith(handle));
      await expect(authorizer.authorize('sess-1', 'c7-secret-token')).resolves.toMatchObject({
        allowed: false,
        status: 403,
        code: 'SESSION_FORBIDDEN',
      });
    }
  });

  it('成功时 org 只来自配置、principal 只来自服务端句柄', async () => {
    const authorizer = new C7Authorizer(platformConfig(), sessionsWith({ userId: ' user-1 ' }));
    await expect(authorizer.authorize('sess-1', 'c7-secret-token')).resolves.toEqual({
      allowed: true,
      viewer: {
        orgId: 'org-1',
        userId: 'user-1',
        principal: { type: 'user', id: 'user-1' },
      },
    });
  });
});

describe('C7Authorizer 序4 · PG session_binding 归属回退（DP-4，严格 fail-closed）', () => {
  it('句柄未命中但 PG 绑定存在（org 一致、active）→ 放行，userId 取自绑定', async () => {
    const authorizer = new C7Authorizer(
      platformConfig(),
      sessionsWith(undefined),
      repoReturning(binding({ userId: ' user-pg ' })),
    );
    await expect(authorizer.authorize('sess-1', 'c7-secret-token')).resolves.toEqual({
      allowed: true,
      viewer: { orgId: 'org-1', userId: 'user-pg', principal: { type: 'user', id: 'user-pg' } },
    });
  });

  it('suspended 绑定仍可授权（非终态）', async () => {
    const authorizer = new C7Authorizer(platformConfig(), sessionsWith(undefined), repoReturning(binding({ state: 'suspended' })));
    await expect(authorizer.authorize('sess-1', 'c7-secret-token')).resolves.toMatchObject({ allowed: true });
  });

  it('绑定 org 与配置 org 不一致 → 404（不泄露跨 org 存在性）', async () => {
    const authorizer = new C7Authorizer(platformConfig(), sessionsWith(undefined), repoReturning(binding({ orgId: 'org-other' })));
    await expect(authorizer.authorize('sess-1', 'c7-secret-token')).resolves.toMatchObject({
      allowed: false,
      status: 404,
      code: 'SESSION_NOT_FOUND',
    });
  });

  it.each(['terminated', 'expired'] as const)('终态绑定 %s → 404（会话已结束）', async (state) => {
    const authorizer = new C7Authorizer(platformConfig(), sessionsWith(undefined), repoReturning(binding({ state })));
    await expect(authorizer.authorize('sess-1', 'c7-secret-token')).resolves.toMatchObject({
      allowed: false,
      status: 404,
      code: 'SESSION_NOT_FOUND',
    });
  });

  it('PG 无绑定（null）→ 404', async () => {
    const authorizer = new C7Authorizer(platformConfig(), sessionsWith(undefined), repoReturning(null));
    await expect(authorizer.authorize('sess-1', 'c7-secret-token')).resolves.toMatchObject({
      allowed: false,
      status: 404,
      code: 'SESSION_NOT_FOUND',
    });
  });

  it('PG 不可达/查询抛错 → 404，绝不降级放行（fail-closed 核心）', async () => {
    const authorizer = new C7Authorizer(
      platformConfig(),
      sessionsWith(undefined),
      repoReturning(new Error('ECONNREFUSED 127.0.0.1:5433')),
    );
    await expect(authorizer.authorize('sess-1', 'c7-secret-token')).resolves.toMatchObject({
      allowed: false,
      status: 404,
      code: 'SESSION_NOT_FOUND',
    });
  });

  it('绑定 userId 为空 → 403（绑定存在但无可信主体）', async () => {
    const authorizer = new C7Authorizer(platformConfig(), sessionsWith(undefined), repoReturning(binding({ userId: '  ' })));
    await expect(authorizer.authorize('sess-1', 'c7-secret-token')).resolves.toMatchObject({
      allowed: false,
      status: 403,
      code: 'SESSION_FORBIDDEN',
    });
  });

  it('进程内句柄优先于 PG 绑定（live 快路径，即便绑定 userId 不同）', async () => {
    const authorizer = new C7Authorizer(
      platformConfig(),
      sessionsWith({ userId: 'user-live' }),
      repoReturning(binding({ userId: 'user-pg' })),
    );
    await expect(authorizer.authorize('sess-1', 'c7-secret-token')).resolves.toMatchObject({
      allowed: true,
      viewer: { userId: 'user-live' },
    });
  });

  it('进程内句柄存在但 userId 为空时不回退 PG，直接 403', async () => {
    const authorizer = new C7Authorizer(
      platformConfig(),
      sessionsWith({ userId: '' }),
      repoReturning(binding({ userId: 'user-pg' })),
    );
    await expect(authorizer.authorize('sess-1', 'c7-secret-token')).resolves.toMatchObject({
      allowed: false,
      status: 403,
      code: 'SESSION_FORBIDDEN',
    });
  });

  it('绑定的主体类型不再被硬编码成 user：agent 会话读三元组', async () => {
    const authorizer = new C7Authorizer(
      platformConfig(),
      sessionsWith(undefined),
      repoReturning(binding({ principalType: 'agent', principalId: 'agt_1', userId: 'user-owner' })),
    );
    await expect(authorizer.authorize('sess-1', 'c7-secret-token')).resolves.toEqual({
      allowed: true,
      viewer: { orgId: 'org-1', userId: 'user-owner', principal: { type: 'agent', id: 'agt_1' } },
    });
  });
});

describe('C7Authorizer B29-I47 · 断言档（多组织，绑定是唯一真相源）', () => {
  const TOKEN = 'c7-secret-token';

  it('断言 org 与绑定一致 → 放行，viewer.orgId 取绑定 org', async () => {
    const authorizer = new C7Authorizer(
      platformConfig({ orgId: 'org-1' }),
      sessionsWith(undefined),
      repoReturning(binding({ orgId: 'org-b', principalType: 'agent', principalId: 'agt_9', userId: 'u-9' })),
    );
    await expect(authorizer.authorize('sess-1', TOKEN, { orgId: 'org-b' })).resolves.toEqual({
      allowed: true,
      viewer: { orgId: 'org-b', userId: 'u-9', principal: { type: 'agent', id: 'agt_9' } },
    });
  });

  it('两组织各查各自的会话：org-a / org-b 都放行（不再有一个必 404）', async () => {
    const rows: Record<string, SessionBinding> = {
      'sess-a': binding({ sessionId: 'sess-a', orgId: 'org-a' }),
      'sess-b': binding({ sessionId: 'sess-b', orgId: 'org-b' }),
    };
    const repo = {
      get: async (id: string) => rows[id] ?? null,
    } as unknown as SessionBindingRepository;
    const authorizer = new C7Authorizer(platformConfig({ orgId: '' }), sessionsWith(undefined), repo);
    await expect(authorizer.authorize('sess-a', TOKEN, { orgId: 'org-a' })).resolves.toMatchObject({
      allowed: true,
      viewer: { orgId: 'org-a' },
    });
    await expect(authorizer.authorize('sess-b', TOKEN, { orgId: 'org-b' })).resolves.toMatchObject({
      allowed: true,
      viewer: { orgId: 'org-b' },
    });
    // 拿 org-a 去查 org-b 的会话 → 不可见
    await expect(authorizer.authorize('sess-b', TOKEN, { orgId: 'org-a' })).resolves.toMatchObject({
      allowed: false,
      status: 404,
      code: 'SESSION_NOT_FOUND',
    });
  });

  it('断言 org 与绑定 org 不一致 → 404（不泄露跨 org 存在性）', async () => {
    const authorizer = new C7Authorizer(platformConfig(), sessionsWith(undefined), repoReturning(binding({ orgId: 'org-b' })));
    await expect(authorizer.authorize('sess-1', TOKEN, { orgId: 'org-a' })).resolves.toMatchObject({
      allowed: false,
      status: 404,
      code: 'SESSION_NOT_FOUND',
    });
  });

  it('断言档下进程内句柄不能绕过绑定：绑定 org 不匹配仍 404', async () => {
    const authorizer = new C7Authorizer(
      platformConfig({ orgId: 'org-1' }),
      sessionsWith({ userId: 'user-live' }),
      repoReturning(binding({ orgId: 'org-b' })),
    );
    await expect(authorizer.authorize('sess-1', TOKEN, { orgId: 'org-a' })).resolves.toMatchObject({
      allowed: false,
      status: 404,
    });
  });

  it('断言给出但绑定仓储休眠 → 404（不拿断言当授权依据）', async () => {
    const authorizer = new C7Authorizer(platformConfig(), sessionsWith({ userId: 'user-live' }));
    await expect(authorizer.authorize('sess-1', TOKEN, { orgId: 'org-1' })).resolves.toMatchObject({
      allowed: false,
      status: 404,
      code: 'SESSION_NOT_FOUND',
    });
  });

  it('断言给出但 PG 无绑定 / 抛错 → 404（fail-closed）', async () => {
    const noRow = new C7Authorizer(platformConfig(), sessionsWith(undefined), repoReturning(null));
    await expect(noRow.authorize('sess-1', TOKEN, { orgId: 'org-1' })).resolves.toMatchObject({
      allowed: false,
      status: 404,
    });
    const broken = new C7Authorizer(platformConfig(), sessionsWith(undefined), repoReturning(new Error('ECONNREFUSED')));
    await expect(broken.authorize('sess-1', TOKEN, { orgId: 'org-1' })).resolves.toMatchObject({
      allowed: false,
      status: 404,
    });
  });

  it.each(['terminated', 'expired'] as const)('断言档下终态绑定 %s → 404', async (state) => {
    const authorizer = new C7Authorizer(platformConfig(), sessionsWith(undefined), repoReturning(binding({ state })));
    await expect(authorizer.authorize('sess-1', TOKEN, { orgId: 'org-1' })).resolves.toMatchObject({
      allowed: false,
      status: 404,
    });
  });

  it('断言 org 形状非法（空串/空白/含点号）→ 403', async () => {
    const authorizer = new C7Authorizer(platformConfig(), sessionsWith(undefined), repoReturning(binding()));
    for (const orgId of ['', '  ', 'org a', 'org.a']) {
      await expect(authorizer.authorize('sess-1', TOKEN, { orgId })).resolves.toMatchObject({
        allowed: false,
        status: 403,
        code: 'SESSION_FORBIDDEN',
      });
    }
  });

  it('断言主体与绑定三元组不一致 → 403；一致 → 放行', async () => {
    const b = binding({ principalType: 'agent', principalId: 'agt_1', userId: 'u-1' });
    const authorizer = new C7Authorizer(platformConfig(), sessionsWith(undefined), repoReturning(b));
    await expect(
      authorizer.authorize('sess-1', TOKEN, { orgId: 'org-1', principal: { type: 'user', id: 'agt_1' } }),
    ).resolves.toMatchObject({ allowed: false, status: 403, code: 'SESSION_FORBIDDEN' });
    await expect(
      authorizer.authorize('sess-1', TOKEN, { orgId: 'org-1', principal: { type: 'user', id: 'u-1' } }),
    ).resolves.toMatchObject({ allowed: false, status: 403, code: 'SESSION_FORBIDDEN' });
    await expect(
      authorizer.authorize('sess-1', TOKEN, { orgId: 'org-1', principal: { type: 'agent', id: 'agt_1' } }),
    ).resolves.toMatchObject({ allowed: true, viewer: { principal: { type: 'agent', id: 'agt_1' } } });
  });

  it('绑定三元组不可识别（类型非法/主体 id 空）→ 403', async () => {
    const bad = binding({ principalType: 'robot' as never, principalId: 'x' });
    const authorizer = new C7Authorizer(platformConfig(), sessionsWith(undefined), repoReturning(bad));
    await expect(authorizer.authorize('sess-1', TOKEN, { orgId: 'org-1' })).resolves.toMatchObject({
      allowed: false,
      status: 403,
      code: 'SESSION_FORBIDDEN',
    });
  });

  it('断言档不跳过令牌校验：错令牌仍 401', async () => {
    const authorizer = new C7Authorizer(platformConfig(), sessionsWith(undefined), repoReturning(binding()));
    await expect(authorizer.authorize('sess-1', 'wrong', { orgId: 'org-1' })).resolves.toMatchObject({
      allowed: false,
      status: 401,
    });
  });
});
