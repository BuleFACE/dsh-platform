import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  BIND_COMPOSER_DEFAULT_FRAGMENT_TTL_MS,
  BIND_COMPOSER_DEFAULT_TOKEN_TTL_MS,
  BindComposeError,
  bindComposed,
  composeBindRequest,
  defaultPluginIdFor,
  defaultTokenRefFor,
  serverHandle,
  type BindComposeDeps,
  type ComposedBindRequest,
} from './bind-composer.js';
import { HmacFragmentVerifier, McpFragmentService, type FragmentPolicy } from '../mcp/fragment.js';
import { FileNonceStore, type NonceStore } from '../mcp/nonce-store.js';
import { DerivedTokenService, MainTokenService } from '../mcp/tokens.js';
import { McpAuditLog } from '../mcp/audit.js';
import { SessionBindStore } from '../mcp/bind.js';
import { BindService, type SessionBindPort } from '../mcp/bind-service.js';
import type { ComposedMcp, ComposedPreset } from '../org/preset-composer.js';

const SECRET = 'bind-composer-secret';
const SERVER = 'https://mcp.internal:8443/hub';
const SERVER2 = 'https://mcp2.internal/hub';
const FIXED_NOW = Date.parse('2026-12-04T08:00:00.000Z');

const POLICY: FragmentPolicy = {
  endpointWhitelist: [SERVER, SERVER2],
  tokenRefNamespaceWhitelist: ['mcp:hub:'],
};

function mcpEntry(over: Partial<ComposedMcp> = {}): ComposedMcp {
  return {
    server: SERVER,
    tools: ['task.get', 'task.create'],
    lazy: true,
    timeoutMs: 15_000,
    ...over,
  };
}

function presetWith(mcp: ComposedMcp[], over: Partial<ComposedPreset> = {}): ComposedPreset {
  return {
    systemPrompt: '你是管家',
    model: 'qwen3-flash-next',
    mcp,
    meta: { presetId: 'ps-1', presetVersion: 3, orgId: 'org-1', digest: 'd'.repeat(32) },
    ...over,
  };
}

interface Harness {
  deps: BindComposeDeps;
  main: MainTokenService;
  derived: DerivedTokenService;
  verifier: HmacFragmentVerifier;
}

function makeHarness(over: Partial<BindComposeDeps> = {}): Harness {
  const main = new MainTokenService();
  const derived = new DerivedTokenService(main);
  const verifier = new HmacFragmentVerifier(SECRET);
  const deps: BindComposeDeps = { verifier, derived, now: () => FIXED_NOW, ...over };
  return { deps, main, derived, verifier };
}

/** 每个端到端用例各自一份 nonce 库存（不共享 temp 文件）。 */
function makeNonceStore(prefix: string): NonceStore {
  return new FileNonceStore({
    filePath: path.join(mkdtempSync(path.join(tmpdir(), prefix)), 'nonces.json'),
  });
}

function issueMain(h: Harness, userId = 'u1') {
  return h.main.issue(userId);
}

function options(over: Record<string, unknown> = {}) {
  return { sessionId: 's-1', principal: 'u1', mainTokenId: 'mt-placeholder', ...over } as {
    sessionId: string;
    principal: string;
    mainTokenId: string;
    requestedTools?: Record<string, string[]>;
    fragmentTtlMs?: number;
    tokenTtlMs?: number;
  };
}

describe('B29-I41 bind-composer：预设 mcp[] → SignedFragment → /bind 合成', () => {
  it('单条 mcp：片段字段逐项对齐（endpoint/tokenRef/tools/lazy/timeout/principal/nonce/expiresAt）', () => {
    const h = makeHarness();
    const mt = issueMain(h);
    const request = composeBindRequest(presetWith([mcpEntry()]), options({ mainTokenId: mt.tokenId }), h.deps);

    expect(request.entries).toHaveLength(1);
    const { fragment: signed, pluginId } = request.entries[0];
    const fragment = signed.fragment;
    expect(fragment.endpoint).toBe(SERVER);
    expect(fragment.tokenRef).toBe(defaultTokenRefFor(SERVER));
    expect(fragment.tokenRef.startsWith('mcp:hub:')).toBe(true);
    expect(fragment.allowedTools).toEqual(['task.create', 'task.get']); // 排序
    expect(fragment.lazy).toBe(true);
    expect(fragment.timeout).toBe(15_000);
    expect(fragment.principal).toBe('u1');
    expect(fragment.nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(fragment.expiresAt).toBe(FIXED_NOW + BIND_COMPOSER_DEFAULT_FRAGMENT_TTL_MS);
    expect(pluginId).toBe(defaultPluginIdFor(SERVER, presetWith([]).meta));
    expect(pluginId).toContain('preset:ps-1@v3:');
  });

  it('片段签名可被同一个验签器验过（HMAC canonical 覆盖 nonce/expiresAt/principal）', () => {
    const h = makeHarness();
    const mt = issueMain(h);
    const entries = bindComposedOnce(h, presetWith([mcpEntry()]), options({ mainTokenId: mt.tokenId }));
    const signed = entries[0].fragment;
    expect(h.verifier.verify(signed.pluginId, signed.fragment, signed.signature)).toBe(true);
    expect(
      h.verifier.verify(signed.pluginId, { ...signed.fragment, principal: 'u2' }, signed.signature),
    ).toBe(false);
  });

  it('tokenRef 缺省值只依赖 server（同 server 稳定、不同 server 不同、不含点号与斜杠）', () => {
    const a = defaultTokenRefFor(SERVER);
    expect(defaultTokenRefFor(SERVER)).toBe(a);
    expect(defaultTokenRefFor(SERVER2)).not.toBe(a);
    for (const ref of [a, defaultTokenRefFor(SERVER2)]) {
      const handle = ref.slice('mcp:hub:'.length);
      expect(handle).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(ref).not.toContain(SERVER); // 不把整条 URL 复制进 tokenRef
    }
    expect(serverHandle('https://mcp.internal:8443/hub')).toBe(serverHandle('https://mcp.internal:8443/hub'));
  });

  it('预设显式给了 tokenRef 时原样采用，不覆盖', () => {
    const h = makeHarness();
    const mt = issueMain(h);
    const entries = bindComposedOnce(
      h,
      presetWith([mcpEntry({ tokenRef: 'mcp:hub:weknora-prod' })]),
      options({ mainTokenId: mt.tokenId }),
    );
    expect(entries[0].fragment.fragment.tokenRef).toBe('mcp:hub:weknora-prod');
  });

  it('两条 mcp：pluginId/tokenRef/派生令牌互不相同，顺序与预设一致', () => {
    const h = makeHarness();
    const mt = issueMain(h);
    const entries = bindComposedOnce(
      h,
      presetWith([mcpEntry(), mcpEntry({ server: SERVER2 })]),
      options({ mainTokenId: mt.tokenId }),
    );
    expect(entries.map((e) => e.fragment.fragment.endpoint)).toEqual([SERVER, SERVER2]);
    expect(entries[0].pluginId).not.toBe(entries[1].pluginId);
    expect(entries[0].fragment.fragment.tokenRef).not.toBe(entries[1].fragment.fragment.tokenRef);
    expect(entries[0].token).not.toBe(entries[1].token);
  });

  it('tools 为空的授权项被跳过并登记 skipped(no-tools)，不产 entry', () => {
    const h = makeHarness();
    const mt = issueMain(h);
    const request = composeBindRequest(
      presetWith([mcpEntry(), mcpEntry({ server: SERVER2, tools: [] })]),
      options({ mainTokenId: mt.tokenId }),
      h.deps,
    );
    expect(request.entries).toHaveLength(1);
    expect(request.entries[0].fragment.fragment.endpoint).toBe(SERVER);
    expect(request.skipped).toEqual([
      expect.objectContaining({ server: SERVER2, reason: 'no-tools' }),
    ]);
  });

  it('预设 mcp 全空：entries 为空、skipped 为空、meta 仍完整（纯 prompt 管家）', () => {
    const h = makeHarness();
    const mt = issueMain(h);
    const request = composeBindRequest(presetWith([]), options({ mainTokenId: mt.tokenId }), h.deps);
    expect(request.entries).toEqual([]);
    expect(request.skipped).toEqual([]);
    expect(request.meta.presetId).toBe('ps-1');
    expect(request.meta.digest).toBe('d'.repeat(32));
  });

  it('派生令牌 scope 与会话/主体/插件/server/tools 四元对齐', () => {
    const h = makeHarness();
    const mt = issueMain(h);
    const entries = bindComposedOnce(h, presetWith([mcpEntry()]), options({ mainTokenId: mt.tokenId }));
    const record = h.derived.verify(entries[0].token);
    expect(record).not.toBeNull();
    expect(record).toMatchObject({
      userId: 'u1',
      pluginId: entries[0].pluginId,
      sessionId: 's-1',
      server: SERVER,
      allowedTools: ['task.create', 'task.get'],
    });
    // 令牌到期时刻由令牌服务自己的时钟写入，这里只校验 TTL 量级
    const ttlMs = Date.parse(record?.expiresAt as string) - Date.now();
    expect(ttlMs).toBeGreaterThan(BIND_COMPOSER_DEFAULT_TOKEN_TTL_MS - 5_000);
    expect(ttlMs).toBeLessThanOrEqual(BIND_COMPOSER_DEFAULT_TOKEN_TTL_MS);
  });

  it('明文令牌不出现在返回值的任何其它位置（meta/skipped/片段都不带）', () => {
    const h = makeHarness();
    const mt = issueMain(h);
    const request = composeBindRequest(
      presetWith([mcpEntry(), mcpEntry({ server: SERVER2, tools: [] })]),
      options({ mainTokenId: mt.tokenId }),
      h.deps,
    );
    const withoutTokens = JSON.stringify({
      ...request,
      entries: request.entries.map(({ token: _token, ...rest }) => rest),
    });
    expect(withoutTokens).not.toContain(request.entries[0].token);
    expect(JSON.stringify(request.meta)).not.toContain('dt-');
  });

  it('每次合成都换 nonce：同一预设合成两次，nonce 与明文令牌都不同', () => {
    const h = makeHarness();
    const mt = issueMain(h);
    const preset = presetWith([mcpEntry()]);
    const a = composeBindRequest(preset, options({ mainTokenId: mt.tokenId }), h.deps);
    const b = composeBindRequest(preset, options({ mainTokenId: mt.tokenId }), h.deps);
    expect(a.entries[0].fragment.fragment.nonce).not.toBe(b.entries[0].fragment.fragment.nonce);
    expect(a.entries[0].token).not.toBe(b.entries[0].token);
  });

  it('requestedTools 是声明子集时透传（排序去重），非子集时提前拒（不留到 /bind 403）', () => {
    const h = makeHarness();
    const mt = issueMain(h);
    const ok = bindComposedOnce(
      h,
      presetWith([mcpEntry()]),
      options({ mainTokenId: mt.tokenId, requestedTools: { [SERVER]: ['task.get', 'task.get'] } }),
    );
    expect(ok[0].requestedTools).toEqual(['task.get']);

    expect(() =>
      composeBindRequest(
        presetWith([mcpEntry()]),
        options({ mainTokenId: mt.tokenId, requestedTools: { [SERVER]: ['task.delete'] } }),
        h.deps,
      ),
    ).toThrowError(/请求的工具不在预设声明内/);
  });

  it('上下文缺失/非法：sessionId、principal、mainTokenId、ttl 都抛 missing-context', () => {
    const h = makeHarness();
    const mt = issueMain(h);
    const preset = presetWith([mcpEntry()]);
    const cases: Array<Record<string, unknown>> = [
      { sessionId: '' },
      { principal: '  ' },
      { mainTokenId: '' },
      { fragmentTtlMs: 0 },
      { tokenTtlMs: -1 },
    ];
    for (const over of cases) {
      try {
        composeBindRequest(preset, options({ mainTokenId: mt.tokenId, ...over }), h.deps);
        throw new Error('应当抛出');
      } catch (error) {
        expect(error).toBeInstanceOf(BindComposeError);
        expect((error as BindComposeError).code).toBe('missing-context');
      }
    }
  });

  it('预设结构坏：meta 缺字段 / mcp 非数组 → bad-preset；重复 server → duplicate-server', () => {
    const h = makeHarness();
    const mt = issueMain(h);
    expect(() =>
      composeBindRequest(
        { ...presetWith([mcpEntry()]), meta: undefined as never },
        options({ mainTokenId: mt.tokenId }),
        h.deps,
      ),
    ).toThrowError(/缺少 meta/);
    expect(() =>
      composeBindRequest(
        { ...presetWith([]), mcp: 'x' as never },
        options({ mainTokenId: mt.tokenId }),
        h.deps,
      ),
    ).toThrowError(/mcp 不是数组/);
    expect(() =>
      composeBindRequest(
        presetWith([mcpEntry(), mcpEntry()]),
        options({ mainTokenId: mt.tokenId }),
        h.deps,
      ),
    ).toThrowError(/重复声明 server/);
  });

  it('主令牌已吊销：派生令牌签发失败，合成直接抛（不带病绑定）', () => {
    const h = makeHarness();
    const mt = issueMain(h);
    h.main.revoke(mt.tokenId);
    expect(() =>
      composeBindRequest(presetWith([mcpEntry()]), options({ mainTokenId: mt.tokenId }), h.deps),
    ).toThrowError(/派生令牌签发失败/);
  });

  it('meta 透传：presetId/presetVersion/orgId/digest/composedAt/fragmentExpiresAt/tokenTtlMs', () => {
    const h = makeHarness();
    const mt = issueMain(h);
    const request = composeBindRequest(presetWith([mcpEntry()]), options({ mainTokenId: mt.tokenId }), h.deps);
    expect(request.meta).toMatchObject({
      presetId: 'ps-1',
      presetVersion: 3,
      orgId: 'org-1',
      digest: 'd'.repeat(32),
      composedAt: '2026-12-04T08:00:00.000Z',
      fragmentExpiresAt: FIXED_NOW + BIND_COMPOSER_DEFAULT_FRAGMENT_TTL_MS,
      tokenTtlMs: BIND_COMPOSER_DEFAULT_TOKEN_TTL_MS,
    });
    expect(request.sessionId).toBe('s-1');
    expect(request.principal).toBe('u1');
  });

  it('自定义 ttl 生效（片段 1 分钟、令牌 10 分钟）', () => {
    const h = makeHarness();
    const mt = issueMain(h);
    const request = composeBindRequest(
      presetWith([mcpEntry()]),
      options({ mainTokenId: mt.tokenId, fragmentTtlMs: 60_000, tokenTtlMs: 600_000 }),
      h.deps,
    );
    expect(request.entries[0].fragment.fragment.expiresAt).toBe(FIXED_NOW + 60_000);
    expect(request.meta.fragmentExpiresAt).toBe(FIXED_NOW + 60_000);
    expect(request.meta.tokenTtlMs).toBe(600_000);
  });

  it('注入的 nonce/tokenRefFor/pluginIdFor 生效（可预测性交给装配方）', () => {
    const h = makeHarness();
    const mt = issueMain(h);
    const request = composeBindRequest(presetWith([mcpEntry()]), options({ mainTokenId: mt.tokenId }), {
      ...h.deps,
      nonce: () => 'nonce-fixed',
      tokenRefFor: () => 'mcp:hub:fixed-handle',
      pluginIdFor: () => 'plug-fixed',
    });
    expect(request.entries[0].fragment.fragment.nonce).toBe('nonce-fixed');
    expect(request.entries[0].fragment.fragment.tokenRef).toBe('mcp:hub:fixed-handle');
    expect(request.entries[0].pluginId).toBe('plug-fixed');
    expect(h.derived.verify(request.entries[0].token)?.pluginId).toBe('plug-fixed');
  });

  it('端到端：合成结果投给真 BindService，绑定成功且工具集=预设声明（三级交集不收紧）', () => {
    const h = makeHarness({ now: () => Date.now() }); // 真 BindService 用真钟校验 expiresAt，固定时刻的片段在这里会过期
    const mt = issueMain(h);
    const nonceStore = makeNonceStore('bind-composer-e2e-');
    const fragmentService = new McpFragmentService(new HmacFragmentVerifier(SECRET), POLICY, nonceStore);
    const audit = new McpAuditLog();
    const store = new SessionBindStore();
    const port: SessionBindPort = { has: () => true, isBusy: () => false };
    const service = new BindService(store, fragmentService, h.derived, audit, port, { platformAllow: ['*'] });

    const request = composeBindRequest(presetWith([mcpEntry()]), options({ mainTokenId: mt.tokenId }), h.deps);
    const record = bindComposed(service, request);

    expect(record).not.toBeNull();
    expect(record?.plugins).toHaveLength(1);
    expect(record?.plugins[0]).toMatchObject({
      server: SERVER,
      allowedTools: ['task.create', 'task.get'],
      lazy: true,
      timeout: 15_000,
    });
    expect(record?.plugins[0].tokenRef).toBe(request.entries[0].fragment.fragment.tokenRef);
    expect(record?.plugins[0].tokenId).toMatch(/^dt-/);
    // 绑定记录只落 tokenId/tokenRef，不落明文
    expect(JSON.stringify(record)).not.toContain(request.entries[0].token);
    // 审计同样不含明文
    expect(audit.containsPlaintext(request.entries[0].token)).toBe(false);
  });

  it('端到端重放：同一份合成结果 bind 第二次被 nonce 一次性消费拒掉（403 FORBIDDEN_POLICY）', () => {
    const h = makeHarness({ now: () => Date.now() }); // 真 BindService 用真钟校验 expiresAt，固定时刻的片段在这里会过期
    const mt = issueMain(h);
    const nonceStore = makeNonceStore('bind-composer-replay-');
    const fragmentService = new McpFragmentService(new HmacFragmentVerifier(SECRET), POLICY, nonceStore);
    const service = new BindService(
      new SessionBindStore(),
      fragmentService,
      h.derived,
      new McpAuditLog(),
      { has: () => true, isBusy: () => false },
      { platformAllow: ['*'] },
    );
    const request = composeBindRequest(presetWith([mcpEntry()]), options({ mainTokenId: mt.tokenId }), h.deps);
    expect(bindComposed(service, request)).not.toBeNull();
    try {
      bindComposed(service, request);
      throw new Error('应当被拒');
    } catch (error) {
      expect((error as { status?: number }).status).toBe(403);
      expect((error as { code?: string }).code).toBe('FORBIDDEN_POLICY');
    }
  });

  it('端到端：endpoint 不在 MCPHub 白名单时由 /bind 层拒（合成层不越权替它判）', () => {
    const h = makeHarness({ now: () => Date.now() }); // 真 BindService 用真钟校验 expiresAt，固定时刻的片段在这里会过期
    const mt = issueMain(h);
    const nonceStore = makeNonceStore('bind-composer-wl-');
    const fragmentService = new McpFragmentService(new HmacFragmentVerifier(SECRET), POLICY, nonceStore);
    const service = new BindService(
      new SessionBindStore(),
      fragmentService,
      h.derived,
      new McpAuditLog(),
      { has: () => true, isBusy: () => false },
      { platformAllow: ['*'] },
    );
    const request = composeBindRequest(
      presetWith([mcpEntry({ server: 'https://evil.example/mcp' })]),
      options({ mainTokenId: mt.tokenId }),
      h.deps,
    );
    expect(request.entries).toHaveLength(1); // 合成层只负责翻译，不代替策略判定
    expect(() => bindComposed(service, request)).toThrowError(/endpoint 不在 MCPHub 白名单/);
  });

  it('空 entries 不调 /bind（纯 prompt 管家不该产生一次失败绑定）', () => {
    const h = makeHarness();
    const mt = issueMain(h);
    const bind = vi.fn();
    const request = composeBindRequest(presetWith([]), options({ mainTokenId: mt.tokenId }), h.deps);
    expect(bindComposed({ bind }, request)).toBeNull();
    expect(bind).not.toHaveBeenCalled();
  });

  it('bindComposed 只投一次，参数原样透传（sessionId/principal/entries）', () => {
    const h = makeHarness();
    const mt = issueMain(h);
    const bind = vi.fn(() => ({ ok: true }));
    const request = composeBindRequest(presetWith([mcpEntry()]), options({ mainTokenId: mt.tokenId }), h.deps);
    const result = bindComposed({ bind }, request);
    expect(result).toEqual({ ok: true });
    expect(bind).toHaveBeenCalledTimes(1);
    expect(bind.mock.calls[0][0]).toBe('s-1');
    expect(bind.mock.calls[0][1]).toBe('u1');
    expect(bind.mock.calls[0][2]).toBe(request.entries);
  });
});

/** 合成并断言至少一条 entry（省掉每个用例重复的非空断言）。 */
function bindComposedOnce(
  h: Harness,
  preset: ComposedPreset,
  opts: ReturnType<typeof options>,
): ComposedBindRequest['entries'] {
  const request = composeBindRequest(preset, opts, h.deps);
  expect(request.entries.length).toBeGreaterThan(0);
  return request.entries;
}
