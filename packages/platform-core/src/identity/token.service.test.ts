import { createPrivateKey, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { isUlid } from '@dsh/shared';
import {
  CLOCK_SKEW_SECONDS,
  TOKEN_ENV_KEYS,
  TOKEN_SERVICE,
  TOKEN_TTL_SECONDS,
  TokenError,
  TokenService,
  generateEs256KeyPair,
  isTokenActorType,
  isTokenTier,
  tokenServiceFromEnv,
  type TokenErrorCode,
} from './token.service.js';

const keys = generateEs256KeyPair();
const otherKeys = generateEs256KeyPair();

/** 固定时钟：默认停在 2026-12-04T00:00:00Z，测试里可推。 */
function fixedClock(startSeconds = 1_800_000_000) {
  let nowMs = startSeconds * 1000;
  return {
    now: () => nowMs,
    advance: (seconds: number) => {
      nowMs += seconds * 1000;
    },
  };
}

function makeService(
  overrides: {
    privateKeyPem?: string;
    publicKeyPem?: string;
    kid?: string;
    now?: () => number;
  } = {},
) {
  return createService(overrides);
}

function createService(opts: {
  privateKeyPem?: string;
  publicKeyPem?: string;
  kid?: string;
  now?: () => number;
} = {}) {
  return new TokenService({
    privateKeyPem: opts.privateKeyPem ?? keys.privateKeyPem,
    publicKeyPem: opts.publicKeyPem ?? keys.publicKeyPem,
    kid: opts.kid ?? 'k-2026-12',
    ...(opts.now === undefined ? {} : { now: opts.now }),
  });
}

/** 断言抛 TokenError 且 code 匹配。 */
function expectTokenError(fn: () => unknown, code: TokenErrorCode): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(TokenError);
  expect((caught as TokenError).code).toBe(code);
}

function decodeSegment(segment: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as Record<string, unknown>;
}

describe('两档 TTL 与常量口径', () => {
  it('agent = 43200s（12h）、service = 300s（5min）', () => {
    expect(TOKEN_TTL_SECONDS.agent).toBe(43200);
    expect(TOKEN_TTL_SECONDS.service).toBe(300);
  });

  it('tier / actorType 只认两档两型', () => {
    expect(isTokenTier('agent')).toBe(true);
    expect(isTokenTier('user')).toBe(false);
    expect(isTokenActorType('service')).toBe(true);
    expect(isTokenActorType(null)).toBe(false);
  });

  it('DI token 与 kid 常量稳定（I18 装配依赖这两个名字）', () => {
    expect(TOKEN_SERVICE).toBe('TOKEN_SERVICE');
    expect(TOKEN_ENV_KEYS.privateKey).toBe('DSH__IDENTITY__ES256_PRIVATEKEY');
    expect(TOKEN_ENV_KEYS.kid).toBe('DSH__IDENTITY__ES256_KID');
  });
});

describe('签发：claims 与头', () => {
  it('agent 令牌：三段时间、ES256/typ/kid、exp−iat=43200、jti 为 tok_+ULID', () => {
    const clock = fixedClock();
    const service = makeService({ now: clock.now });
    const issued = service.issue({ subject: 'agt_01HX', orgId: 'org-1', actorType: 'agent' });

    const parts = issued.token.split('.');
    expect(parts).toHaveLength(3);
    const header = decodeSegment(parts[0]);
    expect(header.alg).toBe('ES256');
    expect(header.typ).toBe('JWT');
    expect(header.kid).toBe('k-2026-12');
    // 头里不许带 jwk/jku 之类可被采信的密钥材料
    expect(header.jwk).toBeUndefined();
    expect(header.jku).toBeUndefined();

    const payload = decodeSegment(parts[1]);
    expect(payload.iss).toBe('dsh');
    expect(payload.sub).toBe('agt_01HX');
    expect(payload.org).toBe('org-1');
    expect(payload.act).toBe('agent');
    expect(payload.epoch).toBe(0);
    expect(Number(payload.exp) - Number(payload.iat)).toBe(43200);

    expect(issued.tier).toBe('agent');
    expect(issued.expiresAt).toBe(new Date((1_800_000_000 + 43200) * 1000).toISOString());
    expect(issued.tokenId.startsWith('tok_')).toBe(true);
    expect(isUlid(issued.tokenId.slice(4))).toBe(true);
  });

  it('service 令牌 TTL 走 300s 档', () => {
    const service = makeService();
    const issued = service.issue({ subject: 'svc_abc', orgId: 'org-1', actorType: 'service' });
    expect(issued.tier).toBe('service');
    const payload = decodeSegment(issued.token.split('.')[1]);
    expect(Number(payload.exp) - Number(payload.iat)).toBe(300);
  });

  it('epoch 透传；两次签发的 jti 不同', () => {
    const service = makeService();
    const a = service.issue({ subject: 'agt_1', orgId: 'org-1', actorType: 'agent', epoch: 7 });
    const b = service.issue({ subject: 'agt_1', orgId: 'org-1', actorType: 'agent', epoch: 7 });
    expect(decodeSegment(a.token.split('.')[1]).epoch).toBe(7);
    expect(a.tokenId).not.toBe(b.tokenId);
    expect(a.token).not.toBe(b.token);
  });

  it('非法入参拒绝：空 subject / 空 orgId / 负 epoch / 非整数 epoch / 非法 actorType', () => {
    const service = makeService();
    expectTokenError(() => service.issue({ subject: '', orgId: 'o', actorType: 'agent' }), 'bad-claims');
    expectTokenError(() => service.issue({ subject: 's', orgId: '', actorType: 'agent' }), 'bad-claims');
    expectTokenError(
      () => service.issue({ subject: 's', orgId: 'o', actorType: 'agent', epoch: -1 }),
      'bad-claims',
    );
    expectTokenError(
      () => service.issue({ subject: 's', orgId: 'o', actorType: 'agent', epoch: 1.5 }),
      'bad-claims',
    );
    expectTokenError(
      () => service.issue({ subject: 's', orgId: 'o', actorType: 'bot' as 'agent' }),
      'bad-claims',
    );
  });
});

describe('验签：正常路径', () => {
  it('签完即验，claims 全对，指纹稳定且不回吐原文', () => {
    const clock = fixedClock();
    const service = makeService({ now: clock.now });
    const issued = service.issue({ subject: 'agt_01HX', orgId: 'org-1', actorType: 'agent', epoch: 3 });

    const verified = service.verify(issued.token);
    expect(verified.subject).toBe('agt_01HX');
    expect(verified.orgId).toBe('org-1');
    expect(verified.actorType).toBe('agent');
    expect(verified.epoch).toBe(3);
    expect(verified.tokenId).toBe(issued.tokenId);
    expect(verified.expiresAt).toBe(1_800_000_000 + 43200);
    expect(verified.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(verified.fingerprint).toBe(service.verify(issued.token).fingerprint);
    expect(verified.fingerprint.length).toBeLessThan(issued.token.length);
  });

  it('省略公钥时由私钥导出，仍能自验', () => {
    const service = makeService({ publicKeyPem: '' });
    const issued = service.issue({ subject: 'agt_1', orgId: 'org-1', actorType: 'agent' });
    expect(service.verify(issued.token).subject).toBe('agt_1');
  });

  it('kid 轮换：旧 kid 签的令牌在新服务上按 unknown-kid 拒（不会静默换钥）', () => {
    const oldService = makeService({ kid: 'k-old' });
    const issued = oldService.issue({ subject: 'agt_1', orgId: 'org-1', actorType: 'agent' });
    const newService = makeService({ kid: 'k-new' });
    expectTokenError(() => newService.verify(issued.token), 'unknown-kid');
  });
});

describe('验签：拒绝路径（每个 code 至少一条）', () => {
  const service = makeService();
  const issued = service.issue({ subject: 'agt_1', orgId: 'org-1', actorType: 'agent' });
  const [h, p, s] = issued.token.split('.') as [string, string, string];

  it('空令牌 / 非三段 / 空段 → malformed', () => {
    expectTokenError(() => service.verify(''), 'malformed');
    expectTokenError(() => service.verify('abc.def'), 'malformed');
    expectTokenError(() => service.verify('abc..def'), 'malformed');
    expectTokenError(() => service.verify('...'), 'malformed');
  });

  it('超长令牌 → too-long（先拒，不进解析）', () => {
    expectTokenError(() => service.verify('a'.repeat(8193)), 'too-long');
  });

  it('alg=none / HS256 → bad-alg（算法混淆防护）', () => {
    const noneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT', kid: 'k-2026-12' })).toString(
      'base64url',
    );
    expectTokenError(() => service.verify(`${noneHeader}.${p}.${s}`), 'bad-alg');

    const hsHeader = Buffer.from(
      JSON.stringify({ alg: 'HS256', typ: 'JWT', kid: 'k-2026-12' }),
    ).toString('base64url');
    expectTokenError(() => service.verify(`${hsHeader}.${p}.${s}`), 'bad-alg');
  });

  it('typ 不是 JWT → bad-typ', () => {
    const header = Buffer.from(
      JSON.stringify({ alg: 'ES256', typ: 'JWE', kid: 'k-2026-12' }),
    ).toString('base64url');
    expectTokenError(() => service.verify(`${header}.${p}.${s}`), 'bad-typ');
  });

  it('payload 被改（提权 org）→ bad-signature', () => {
    const tampered = Buffer.from(
      JSON.stringify({
        iss: 'dsh',
        sub: 'agt_1',
        org: 'org-999',
        act: 'agent',
        epoch: 0,
        iat: 1_800_000_000,
        exp: 1_800_043_200,
        jti: 'tok_x',
      }),
    ).toString('base64url');
    expectTokenError(() => service.verify(`${h}.${tampered}.${s}`), 'bad-signature');
  });

  it('签名被截断/伪造 → bad-signature', () => {
    expectTokenError(() => service.verify(`${h}.${p}.AAAA`), 'bad-signature');
  });

  it('别的密钥对签的令牌 → bad-signature（不被自己的公钥接受）', () => {
    const foreign = makeService({
      privateKeyPem: otherKeys.privateKeyPem,
      publicKeyPem: otherKeys.publicKeyPem,
      kid: 'k-2026-12',
    });
    const foreignToken = foreign.issue({ subject: 'agt_1', orgId: 'org-1', actorType: 'agent' }).token;
    expectTokenError(() => service.verify(foreignToken), 'bad-signature');
  });

  it('过期 → expired（过期就是过期，不给宽限）', () => {
    const clock = fixedClock();
    const clocked = makeService({ now: clock.now });
    const token = clocked.issue({ subject: 'agt_1', orgId: 'org-1', actorType: 'agent' }).token;
    clock.advance(TOKEN_TTL_SECONDS.agent);
    expectTokenError(() => clocked.verify(token), 'expired');
  });

  it('iat 在未来超出时钟偏差 → not-yet-valid；偏差内放行', () => {
    const clock = fixedClock();
    const clocked = makeService({ now: clock.now });
    const token = clocked.issue({ subject: 'agt_1', orgId: 'org-1', actorType: 'agent' }).token;
    clock.advance(-(CLOCK_SKEW_SECONDS - 1));
    expect(clocked.verify(token).subject).toBe('agt_1');
    clock.advance(-10);
    expectTokenError(() => clocked.verify(token), 'not-yet-valid');
  });

  it('claims 缺失/非法 → bad-claims（用私钥重签非法 payload 仍被业务校验拦住）', () => {
    const key = createPrivateKey({ key: keys.privateKeyPem, format: 'pem' });
    const header = Buffer.from(
      JSON.stringify({ alg: 'ES256', typ: 'JWT', kid: 'k-2026-12' }),
    ).toString('base64url');
    const badPayload = Buffer.from(
      JSON.stringify({
        iss: 'dsh',
        sub: 'agt_1',
        org: 'org-1',
        act: 'bot',
        epoch: 0,
        iat: 1_800_000_000,
        exp: 1_800_043_200,
        jti: 'tok_x',
      }),
    ).toString('base64url');
    const signingInput = `${header}.${badPayload}`;
    const signature = sign('sha256', Buffer.from(signingInput), {
      key,
      dsaEncoding: 'ieee-p1363',
    }).toString('base64url');
    expectTokenError(() => service.verify(`${signingInput}.${signature}`), 'bad-claims');
  });
});

describe('构造与 fail-closed', () => {
  it('缺私钥 → 抛错（不许有开发默认密钥）', () => {
    expect(() => makeService({ privateKeyPem: '' })).toThrow(/私钥缺失/);
    expect(() => makeService({ privateKeyPem: '   ' })).toThrow(/私钥缺失/);
  });

  it('私钥不是 PEM / 公钥不是 PEM → 抛错（带 PEM 名字，便于运维定位）', () => {
    expect(() => makeService({ privateKeyPem: 'not-a-pem' })).toThrow(/不是合法 PEM/);
    expect(() => makeService({ publicKeyPem: 'not-a-pem' })).toThrow(/公钥/);
  });

  it('kid 为空 → 抛错', () => {
    expect(() => makeService({ kid: '' })).toThrow(/kid 不能为空/);
  });
});

describe('tokenServiceFromEnv：只从 Secret 注入读', () => {
  it('缺私钥 → 拒绝启动', () => {
    expect(() =>
      tokenServiceFromEnv({ [TOKEN_ENV_KEYS.kid]: 'k1' }),
    ).toThrow(/DSH__IDENTITY__ES256_PRIVATEKEY/);
  });

  it('缺 kid → 拒绝启动', () => {
    expect(() =>
      tokenServiceFromEnv({ [TOKEN_ENV_KEYS.privateKey]: keys.privateKeyPem }),
    ).toThrow(/DSH__IDENTITY__ES256_KID/);
  });

  it('齐备 → 可签可验；issuer 可覆盖', () => {
    const clock = fixedClock();
    const service = tokenServiceFromEnv(
      {
        [TOKEN_ENV_KEYS.privateKey]: keys.privateKeyPem,
        [TOKEN_ENV_KEYS.publicKey]: keys.publicKeyPem,
        [TOKEN_ENV_KEYS.kid]: 'k-env',
        [TOKEN_ENV_KEYS.issuer]: 'dsh-test',
      },
      clock.now,
    );
    const issued = service.issue({ subject: 'agt_1', orgId: 'org-1', actorType: 'agent' });
    const verified = service.verify(issued.token);
    expect(verified.issuer).toBe('dsh-test');
    expect(service.kid).toBe('k-env');
  });

  it('单行注入的 `\\n` 字面换行被还原（kubectl --from-literal 场景）', () => {
    const service = tokenServiceFromEnv({
      [TOKEN_ENV_KEYS.privateKey]: keys.privateKeyPem.replace(/\n/g, '\\n'),
      [TOKEN_ENV_KEYS.publicKey]: keys.publicKeyPem.replace(/\n/g, '\\n'),
      [TOKEN_ENV_KEYS.kid]: 'k1',
    });
    const issued = service.issue({ subject: 'agt_1', orgId: 'org-1', actorType: 'agent' });
    expect(service.verify(issued.token).subject).toBe('agt_1');
  });
});
