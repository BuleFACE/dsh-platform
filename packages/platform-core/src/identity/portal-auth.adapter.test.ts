import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CLOCK_SKEW_MS,
  DEFAULT_MAX_TOKEN_AGE_SECONDS,
  DEFAULT_TIMEOUT_MS,
  PORTAL_AUTH_ADAPTER,
  PORTAL_ENV_KEYS,
  PORTAL_PATHS,
  PORTAL_REFRESH_COOKIE,
  PortalAuthAdapter,
  PortalAuthError,
  portalAuthAdapterFromEnv,
  type FetchLike,
  type FetchResponseLike,
  type PortalErrorCode,
} from './portal-auth.adapter.js';

const SECRET = 'portal-shared-jwt-secret-for-tests';
const NOW_MS = 1_800_000_000_000;

/** 记录调用并按队列返回 canned 响应的假 fetch。 */
class FakeFetch {
  readonly calls: { url: string; init: Parameters<FetchLike>[1] }[] = [];
  private readonly queue: FetchResponseLike[] = [];

  enqueue(res: FetchResponseLike): this {
    this.queue.push(res);
    return this;
  }

  readonly impl: FetchLike = async (url, init) => {
    this.calls.push({ url, init });
    const next = this.queue.shift();
    if (next === undefined) {
      return { status: 200, headers: { get: () => null }, json: async () => ({}) };
    }
    return next;
  };

  get lastCall(): { url: string; init: Parameters<FetchLike>[1] } {
    return this.calls[this.calls.length - 1] as { url: string; init: Parameters<FetchLike>[1] };
  }
}

function jsonResponse(
  body: unknown,
  status = 200,
  setCookie: string | null = null,
): FetchResponseLike {
  return {
    status,
    headers: { get: (name: string) => (name.toLowerCase() === 'set-cookie' ? setCookie : null) },
    json: async () => body,
  };
}

function makeAdapter(fake: FakeFetch, overrides: Partial<{ maxTokenAgeSeconds: number; timeoutMs: number }> = {}) {
  return new PortalAuthAdapter({
    baseUrl: 'http://portal.dsh23.svc.cluster.local:3080/',
    jwtSecret: SECRET,
    fetchImpl: fake.impl,
    now: () => NOW_MS,
    ...overrides,
  });
}

function signHs256(payload: Record<string, unknown>, secret = SECRET, header: Record<string, unknown> = { alg: 'HS256', typ: 'JWT' }): string {
  const h = Buffer.from(JSON.stringify(header)).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url');
  return `${h}.${p}.${sig}`;
}

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'u-1',
    username: 'alice',
    provider: 'local',
    email: 'alice@example.com',
    issuedAtMs: NOW_MS - 1000,
    ...overrides,
  };
}

function expectPortalError(fn: () => unknown, code: PortalErrorCode): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(PortalAuthError);
  expect((caught as PortalAuthError).code).toBe(code);
}

async function expectPortalErrorAsync(fn: () => Promise<unknown>, code: PortalErrorCode): Promise<void> {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(PortalAuthError);
  expect((caught as PortalAuthError).code).toBe(code);
}

describe('门户路径与常量（唯一出现门户地址的地方）', () => {
  it('三个路径与 cookie 名固定', () => {
    expect(PORTAL_PATHS.login).toBe('/api/auth/login');
    expect(PORTAL_PATHS.refresh).toBe('/api/auth/refresh');
    expect(PORTAL_PATHS.user).toBe('/api/user');
    expect(PORTAL_REFRESH_COOKIE).toBe('refreshToken');
    expect(PORTAL_AUTH_ADAPTER).toBe('PORTAL_AUTH_ADAPTER');
  });

  it('两档超时/最大年龄默认值稳定', () => {
    expect(DEFAULT_TIMEOUT_MS).toBe(8000);
    expect(DEFAULT_MAX_TOKEN_AGE_SECONDS).toBe(900);
  });
});

describe('login：转发到门户，不落密码', () => {
  it('URL 归一（尾斜杠不产生 //），POST + JSON，带 token 与轮换 cookie 返回', async () => {
    const fake = new FakeFetch();
    const adapter = makeAdapter(fake);
    fake.enqueue(
      jsonResponse({ token: 'access-1', user: { id: 'u-1', username: 'alice', email: 'a@e.com', provider: 'local' } }, 200, `${PORTAL_REFRESH_COOKIE}=rt-1; Path=/; HttpOnly; SameSite=Strict`),
    );

    const session = await adapter.login('alice@example.com', 'pw');

    expect(fake.lastCall.url).toBe('http://portal.dsh23.svc.cluster.local:3080/api/auth/login');
    expect(fake.lastCall.init.method).toBe('POST');
    expect(fake.lastCall.init.headers['content-type']).toBe('application/json');
    // same-origin 守卫：两个头都不许带
    expect(fake.lastCall.init.headers.origin).toBeUndefined();
    expect(fake.lastCall.init.headers['sec-fetch-site']).toBeUndefined();
    expect(JSON.parse(String(fake.lastCall.init.body))).toEqual({
      email: 'alice@example.com',
      password: 'pw',
    });
    expect(fake.lastCall.init.signal).toBeDefined();

    expect(session.accessToken).toBe('access-1');
    expect(session.refreshCookie).toBe('refreshToken=rt-1');
    expect(session.user?.username).toBe('alice');
  });

  it('401/403 → invalid-credentials（不把门户原文透出去）', async () => {
    const fake = new FakeFetch();
    const adapter = makeAdapter(fake);
    fake.enqueue(jsonResponse({ message: 'Invalid credentials' }, 401));
    await expectPortalErrorAsync(() => adapter.login('alice', 'bad'), 'invalid-credentials');
  });

  it('入参为空 → bad-request，且不发请求', async () => {
    const fake = new FakeFetch();
    const adapter = makeAdapter(fake);
    await expectPortalErrorAsync(() => adapter.login('', 'pw'), 'bad-request');
    await expectPortalErrorAsync(() => adapter.login('alice', ''), 'bad-request');
    expect(fake.calls).toHaveLength(0);
  });

  it('200 但没有 token → bad-response', async () => {
    const fake = new FakeFetch();
    const adapter = makeAdapter(fake);
    fake.enqueue(jsonResponse({ user: { id: 'u-1', username: 'alice' } }, 200));
    await expectPortalErrorAsync(() => adapter.login('alice', 'pw'), 'bad-response');
  });

  it('500 → upstream-status 且带上游状态码', async () => {
    const fake = new FakeFetch();
    const adapter = makeAdapter(fake);
    fake.enqueue(jsonResponse({}, 500));
    let caught: PortalAuthError | undefined;
    try {
      await adapter.login('alice', 'pw');
    } catch (error) {
      caught = error as PortalAuthError;
    }
    expect(caught?.code).toBe('upstream-status');
    expect(caught?.upstreamStatus).toBe(500);
  });

  it('响应不是对象 → bad-response', async () => {
    const fake = new FakeFetch();
    const adapter = makeAdapter(fake);
    fake.enqueue({ status: 200, headers: { get: () => null }, json: async () => 'not-json-object' });
    await expectPortalErrorAsync(() => adapter.login('alice', 'pw'), 'bad-response');
  });
});

describe('refresh：cookie 转发与轮换', () => {
  it('带上 Cookie 头，返回轮换后的新 cookie（值不同）', async () => {
    const fake = new FakeFetch();
    const adapter = makeAdapter(fake);
    fake.enqueue(
      jsonResponse({ token: 'access-2' }, 200, `${PORTAL_REFRESH_COOKIE}=rt-2; Path=/; HttpOnly`),
    );

    const session = await adapter.refresh('refreshToken=rt-1');

    expect(fake.lastCall.url).toBe('http://portal.dsh23.svc.cluster.local:3080/api/auth/refresh');
    expect(fake.lastCall.init.headers.cookie).toBe('refreshToken=rt-1');
    expect(session.accessToken).toBe('access-2');
    expect(session.refreshCookie).toBe('refreshToken=rt-2');
    expect(session.refreshCookie).not.toBe('refreshToken=rt-1');
  });

  it('只给 cookie 值也能补成完整 cookie', async () => {
    const fake = new FakeFetch();
    const adapter = makeAdapter(fake);
    fake.enqueue(jsonResponse({ token: 'access-3' }, 200));
    await adapter.refresh('rt-9');
    expect(fake.lastCall.init.headers.cookie).toBe('refreshToken=rt-9');
  });

  it('空 cookie → bad-request，不发请求', async () => {
    const fake = new FakeFetch();
    const adapter = makeAdapter(fake);
    await expectPortalErrorAsync(() => adapter.refresh('   '), 'bad-request');
    expect(fake.calls).toHaveLength(0);
  });

  it('cookie 已失效（401）→ invalid-credentials', async () => {
    const fake = new FakeFetch();
    const adapter = makeAdapter(fake);
    fake.enqueue(jsonResponse({}, 401));
    await expectPortalErrorAsync(() => adapter.refresh('refreshToken=old'), 'invalid-credentials');
  });

  it('无 Set-Cookie 时 refreshCookie 为 null（调用方据此知道没轮换成功）', async () => {
    const fake = new FakeFetch();
    const adapter = makeAdapter(fake);
    fake.enqueue(jsonResponse({ token: 'access-4' }, 200, null));
    const session = await adapter.refresh('refreshToken=rt-1');
    expect(session.refreshCookie).toBeNull();
  });
});

describe('getUser：反查组织/角色所依赖的用户体', () => {
  it('GET /api/user + Bearer，解析用户体', async () => {
    const fake = new FakeFetch();
    const adapter = makeAdapter(fake);
    fake.enqueue(
      jsonResponse({ id: 'u-1', username: 'alice', email: 'a@e.com', provider: 'local', role: 'ADMIN' }),
    );
    const user = await adapter.getUser('access-1');
    expect(fake.lastCall.url).toBe('http://portal.dsh23.svc.cluster.local:3080/api/user');
    expect(fake.lastCall.init.method).toBe('GET');
    expect(fake.lastCall.init.headers.authorization).toBe('Bearer access-1');
    expect(user).toEqual({ id: 'u-1', username: 'alice', email: 'a@e.com', provider: 'local' });
  });

  it('缺 id / 缺 username → bad-response', async () => {
    const fake = new FakeFetch();
    const adapter = makeAdapter(fake);
    fake.enqueue(jsonResponse({ username: 'alice' }));
    await expectPortalErrorAsync(() => adapter.getUser('access-1'), 'bad-response');
    fake.enqueue(jsonResponse({ id: 'u-1' }));
    await expectPortalErrorAsync(() => adapter.getUser('access-1'), 'bad-response');
  });

  it('401 → invalid-credentials；空 token → bad-request', async () => {
    const fake = new FakeFetch();
    const adapter = makeAdapter(fake);
    fake.enqueue(jsonResponse({}, 401));
    await expectPortalErrorAsync(() => adapter.getUser('expired'), 'invalid-credentials');
    await expectPortalErrorAsync(() => adapter.getUser(''), 'bad-request');
  });
});

describe('verifyAccessToken：本地 HS256 验签（不发网络请求）', () => {
  it('合法令牌 → claims 正确，且 fetch 零调用', () => {
    const fake = new FakeFetch();
    const adapter = makeAdapter(fake);
    const token = signHs256(claims());

    const verified = adapter.verifyAccessToken(token);

    expect(verified.id).toBe('u-1');
    expect(verified.username).toBe('alice');
    expect(verified.provider).toBe('local');
    expect(verified.email).toBe('alice@example.com');
    expect(verified.issuedAtMs).toBe(NOW_MS - 1000);
    expect(verified.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(fake.calls).toHaveLength(0);
  });

  it('claims 里没有 role/org 不会被凭空补出来（只有门户那五个字段）', () => {
    const adapter = makeAdapter(new FakeFetch());
    const verified = adapter.verifyAccessToken(signHs256(claims()));
    expect(Object.keys(verified).sort()).toEqual(
      ['email', 'fingerprint', 'id', 'issuedAtMs', 'provider', 'username'].sort(),
    );
  });

  it('alg 不是 HS256（none/RS256）→ bad-token', () => {
    const adapter = makeAdapter(new FakeFetch());
    expectPortalError(() => adapter.verifyAccessToken(signHs256(claims(), SECRET, { alg: 'none', typ: 'JWT' })), 'bad-token');
    expectPortalError(() => adapter.verifyAccessToken(signHs256(claims(), SECRET, { alg: 'RS256', typ: 'JWT' })), 'bad-token');
  });

  it('密钥不对 → bad-token', () => {
    const adapter = makeAdapter(new FakeFetch());
    expectPortalError(() => adapter.verifyAccessToken(signHs256(claims(), 'other-secret')), 'bad-token');
  });

  it('payload 被改（提权 username）→ bad-token', () => {
    const adapter = makeAdapter(new FakeFetch());
    const [h, , s] = signHs256(claims()).split('.') as [string, string, string];
    const tampered = Buffer.from(JSON.stringify(claims({ username: 'root' }))).toString('base64url');
    expectPortalError(() => adapter.verifyAccessToken(`${h}.${tampered}.${s}`), 'bad-token');
  });

  it('缺字段 / 空段 / 非三段 → bad-token', () => {
    const adapter = makeAdapter(new FakeFetch());
    expectPortalError(() => adapter.verifyAccessToken(''), 'bad-token');
    expectPortalError(() => adapter.verifyAccessToken('a.b'), 'bad-token');
    expectPortalError(() => adapter.verifyAccessToken('a..b'), 'bad-token');
    const withoutId: Record<string, unknown> = { ...claims() };
    delete withoutId.id;
    expectPortalError(() => adapter.verifyAccessToken(signHs256(withoutId)), 'bad-token');
    expectPortalError(() => adapter.verifyAccessToken(signHs256(claims({ issuedAtMs: 'now' }))), 'bad-token');
  });

  it('签发过久（超过 maxTokenAge）→ stale-token；默认 900s 边界', () => {
    const adapter = makeAdapter(new FakeFetch());
    const tooOld = signHs256(claims({ issuedAtMs: NOW_MS - DEFAULT_MAX_TOKEN_AGE_SECONDS * 1000 - 1 }));
    expectPortalError(() => adapter.verifyAccessToken(tooOld), 'stale-token');
    const justInTime = signHs256(claims({ issuedAtMs: NOW_MS - DEFAULT_MAX_TOKEN_AGE_SECONDS * 1000 + 1 }));
    expect(adapter.verifyAccessToken(justInTime).id).toBe('u-1');
  });

  it('issuedAtMs 在未来超出偏差 → bad-token；偏差内放行', () => {
    const adapter = makeAdapter(new FakeFetch());
    expectPortalError(
      () => adapter.verifyAccessToken(signHs256(claims({ issuedAtMs: NOW_MS + CLOCK_SKEW_MS + 1 }))),
      'bad-token',
    );
    expect(
      adapter.verifyAccessToken(signHs256(claims({ issuedAtMs: NOW_MS + CLOCK_SKEW_MS - 1 }))).id,
    ).toBe('u-1');
  });

  it('带了 exp 且已过期 → expired-token（exp 比 issuedAtMs 更严）', () => {
    const adapter = makeAdapter(new FakeFetch());
    const token = signHs256(claims({ exp: Math.floor(NOW_MS / 1000) - 1 }));
    expectPortalError(() => adapter.verifyAccessToken(token), 'expired-token');
  });

  it('exp 未到期但 issuedAtMs 过久 → 仍 stale-token（两道闸都要过）', () => {
    const adapter = makeAdapter(new FakeFetch());
    const token = signHs256(
      // 签发 20 分钟前（> 默认 900s），但 exp 还有 1 小时 → 必须被 issuedAtMs 那道闸拦下
      claims({ issuedAtMs: NOW_MS - 20 * 60 * 1000, exp: Math.floor(NOW_MS / 1000) + 3600 }),
    );
    expectPortalError(() => adapter.verifyAccessToken(token), 'stale-token');
  });
});

describe('构造与超时', () => {
  it('缺 baseUrl / 缺 jwtSecret → bad-config（不给默认门户地址、不给默认密钥）', () => {
    expectPortalError(() => new PortalAuthAdapter({ baseUrl: '', jwtSecret: SECRET }), 'bad-config');
    expectPortalError(() => new PortalAuthAdapter({ baseUrl: 'http://p', jwtSecret: '' }), 'bad-config');
    expectPortalError(
      () => new PortalAuthAdapter({ baseUrl: 'http://p', jwtSecret: SECRET, timeoutMs: 0 }),
      'bad-config',
    );
  });

  it('超时 → timeout（AbortSignal 触发后不再等）', async () => {
    const hangingFetch: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const adapter = new PortalAuthAdapter({
      baseUrl: 'http://portal',
      jwtSecret: SECRET,
      fetchImpl: hangingFetch,
      timeoutMs: 20,
      now: () => NOW_MS,
    });
    await expectPortalErrorAsync(() => adapter.login('alice', 'pw'), 'timeout');
  });

  it('fetch 直接抛错（网络不通）→ upstream-status', async () => {
    const adapter = new PortalAuthAdapter({
      baseUrl: 'http://portal',
      jwtSecret: SECRET,
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    await expectPortalErrorAsync(() => adapter.login('alice', 'pw'), 'upstream-status');
  });

  it('portalBaseUrl 归一尾斜杠', () => {
    const adapter = makeAdapter(new FakeFetch());
    expect(adapter.portalBaseUrl).toBe('http://portal.dsh23.svc.cluster.local:3080');
  });
});

describe('portalAuthAdapterFromEnv：只从 env/Secret 读', () => {
  it('缺 baseUrl / 缺 jwtSecret → 抛错并点明变量名', () => {
    expect(() => portalAuthAdapterFromEnv({ [PORTAL_ENV_KEYS.jwtSecret]: SECRET })).toThrow(
      PORTAL_ENV_KEYS.baseUrl,
    );
    expect(() => portalAuthAdapterFromEnv({ [PORTAL_ENV_KEYS.baseUrl]: 'http://p' })).toThrow(
      PORTAL_ENV_KEYS.jwtSecret,
    );
  });

  it('齐备 → 可验签；timeoutMs 非法时退回默认值', () => {
    const fake = new FakeFetch();
    const adapter = portalAuthAdapterFromEnv(
      {
        [PORTAL_ENV_KEYS.baseUrl]: 'http://portal:3080',
        [PORTAL_ENV_KEYS.jwtSecret]: SECRET,
        [PORTAL_ENV_KEYS.timeoutMs]: 'not-a-number',
      },
      fake.impl,
      () => NOW_MS,
    );
    expect(adapter.portalBaseUrl).toBe('http://portal:3080');
    expect(adapter.verifyAccessToken(signHs256(claims())).id).toBe('u-1');
  });
});
