import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HmacFragmentVerifier, McpFragmentService, type McpFragment, type SignedFragment } from './fragment.js';
import { FileNonceStore } from './nonce-store.js';
import { DerivedTokenService, MainTokenService, type DerivedTokenInput } from './tokens.js';
import { McpAuditLog } from './audit.js';
import { SessionBindStore, type BindRequestEntry, type SessionBindRecord } from './bind.js';
import { BindError, BindService, type SessionBindPort } from './bind-service.js';
import { synthesizePatch } from './patch-synth.js';
import { defaultConnectionId } from './tool-namespace.js';

const SECRET = 'test-secret';
const POLICY = {
  endpointWhitelist: ['mcp-hub'],
  tokenRefNamespaceWhitelist: ['mcp:hub:'],
};

function makeFragment(over: Partial<McpFragment> = {}): McpFragment {
  return {
    endpoint: 'mcp-hub',
    tokenRef: 'mcp:hub:weknora-key',
    allowedTools: ['search', 'read'],
    lazy: true,
    timeout: 5000,
    nonce: randomBytes(12).toString('hex'),
    expiresAt: Date.now() + 60_000,
    principal: 'u1',
    ...over,
  };
}

function signed(fragment: McpFragment, pluginId = 'p-dsh'): SignedFragment {
  return { pluginId, fragment, signature: new HmacFragmentVerifier(SECRET).sign(pluginId, fragment) };
}

interface Harness {
  service: BindService;
  main: MainTokenService;
  derived: DerivedTokenService;
  store: SessionBindStore;
  audit: McpAuditLog;
  flags: { has: boolean; busy: boolean };
}

function makeHarness(platformAllow: string[] = ['*']): Harness {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'mcp-bind-'));
  const nonce = new FileNonceStore({ filePath: path.join(stateDir, 'nonces.json') });
  const main = new MainTokenService();
  const derived = new DerivedTokenService(main);
  const fragment = new McpFragmentService(new HmacFragmentVerifier(SECRET), POLICY, nonce);
  const audit = new McpAuditLog();
  const store = new SessionBindStore();
  const flags = { has: true, busy: false };
  const port: SessionBindPort = { has: () => flags.has, isBusy: () => flags.busy };
  const service = new BindService(store, fragment, derived, audit, port, { platformAllow });
  return { service, main, derived, store, audit, flags };
}

function issueDerived(h: Harness, over: Partial<DerivedTokenInput> = {}) {
  const mt = h.main.issue('u1');
  return h.derived.issue({
    mainTokenId: mt.tokenId,
    userId: 'u1',
    pluginId: 'p-dsh',
    sessionId: 's-1',
    server: 'mcp-hub',
    allowedTools: ['search', 'read'],
    ttlMs: 60_000,
    ...over,
  });
}

function entry(
  h: Harness,
  over: Partial<BindRequestEntry> & { tokenScope?: Record<string, unknown> } = {},
  fragmentOver: Partial<McpFragment> = {},
): BindRequestEntry {
  const { tokenScope, ...rest } = over;
  const dt = issueDerived(h, tokenScope ?? {});
  return {
    pluginId: 'p-dsh',
    fragment: signed(makeFragment(fragmentOver)),
    token: dt.plaintext,
    ...rest,
  };
}

const BASE_PATCH = [
  '- id: llm-pi-ai',
  '  name: "@deepseek-ai/dsh-llm-pi-ai"',
  '  config:',
  '    providers:',
  '      doubao:',
  '        apiKeyEnv: DOUBAO_API_KEY',
].join('\n');

describe('M2.4 会话绑定：成功 / 未绑定 / 下一轮生效', () => {
  it('绑定成功：三级交集落记录，审计无明文，patchGeneration=1', () => {
    const h = makeHarness();
    const issued = issueDerived(h);
    const e: BindRequestEntry = {
      pluginId: 'p-dsh',
      fragment: signed(makeFragment()),
      token: issued.plaintext,
    };
    const record = h.service.bind('s-1', 'u1', [e]);

    expect(record.patchGeneration).toBe(1);
    expect(record.plugins).toHaveLength(1);
    expect(record.plugins[0]?.allowedTools).toEqual(['read', 'search']);
    expect(record.plugins[0]?.tokenRef).toBe('mcp:hub:weknora-key');

    const dump = JSON.stringify({ record, audit: h.audit.export() });
    expect(dump).not.toContain(issued.plaintext);
    expect(h.audit.containsPlaintext(issued.plaintext)).toBe(false);
    expect(h.audit.export()[0]?.action).toBe('mcp.bind');
  });

  it('未绑定不生效：空记录合成仅含 base patch，无 mcp 片段', () => {
    const empty: SessionBindRecord = {
      sessionId: 's-x',
      principal: 'u1',
      plugins: [],
      patchGeneration: 0,
      boundAt: new Date().toISOString(),
    };
    const patch = synthesizePatch(empty, BASE_PATCH);
    expect(patch.yaml).not.toContain('dsh-mcp-client');
    expect(patch.manifest.plugins).toHaveLength(0);
  });

  it('下一轮生效：绑定前合成无插件，绑定后当轮合成带入插件；再次绑定 generation 递增', () => {
    const h = makeHarness();
    const before = synthesizePatch(
      { sessionId: 's-1', principal: 'u1', plugins: [], patchGeneration: 0, boundAt: new Date().toISOString() },
      BASE_PATCH,
    );
    expect(before.yaml).not.toContain('dsh-mcp-client');

    const r1 = h.service.bind('s-1', 'u1', [entry(h)]);
    const after1 = synthesizePatch(r1, BASE_PATCH);
    expect(after1.yaml).toContain('dsh-mcp-client');
    expect(after1.yaml).toContain('mcp:hub:weknora-key');
    expect(after1.manifest.patchGeneration).toBe(1);

    const r2 = h.service.bind('s-1', 'u1', [entry(h, {}, { nonce: randomBytes(12).toString('hex') })]);
    expect(r2.patchGeneration).toBe(2);
    const after2 = synthesizePatch(r2, BASE_PATCH);
    expect(after2.manifest.patchGeneration).toBe(2);
    expect(after2.manifest.digest).not.toBe(after1.manifest.digest);
  });

  it('合成可复现：同一记录两次合成 YAML 与 digest 完全一致', () => {
    const h = makeHarness();
    const record = h.service.bind('s-1', 'u1', [entry(h)]);
    const a = synthesizePatch(record, BASE_PATCH, () => 1_700_000_000_000);
    const b = synthesizePatch(record, BASE_PATCH, () => 1_700_000_000_000);
    expect(a.yaml).toBe(b.yaml);
    expect(a.manifest.digest).toBe(b.manifest.digest);
  });
});

describe('M2.4 会话绑定：拒绝语义', () => {
  it('越权工具：请求工具不在三级交集 → 403 FORBIDDEN_TOOL，记录不落地（fail-closed）', () => {
    const h = makeHarness();
    const e = entry(h, { requestedTools: ['upload'] });
    expect(() => h.service.bind('s-1', 'u1', [e])).toThrow(
      new BindError(403, 'FORBIDDEN_TOOL', '工具未进入三级交集，拒绝绑定: upload'),
    );
    expect(h.store.has('s-1')).toBe(false);
  });

  it('片段重放：同一 nonce 二次绑定 → 403 FORBIDDEN_POLICY', () => {
    const h = makeHarness();
    const first = entry(h);
    h.service.bind('s-1', 'u1', [first]);
    // 同一 SignedFragment（同 nonce）再次绑定；派生令牌换新避免先撞令牌校验
    const replay = entry(h, {}, {});
    replay.fragment = first.fragment;
    replay.token = issueDerived(h).plaintext;
    expect(() => h.service.bind('s-1', 'u1', [replay])).toThrow(/nonce 已使用/);
  });

  it('会话不存在 → 404 SESSION_NOT_FOUND', () => {
    const h = makeHarness();
    h.flags.has = false;
    expect(() => h.service.bind('s-404', 'u1', [entry(h)])).toThrow(
      new BindError(404, 'SESSION_NOT_FOUND', '会话不存在: s-404'),
    );
  });

  it('在途忙锁 → 409 SESSION_BUSY', () => {
    const h = makeHarness();
    h.flags.busy = true;
    expect(() => h.service.bind('s-1', 'u1', [entry(h)])).toThrow(
      new BindError(409, 'SESSION_BUSY', '会话 s-1 有在途 turn，绑定将在下一轮生效'),
    );
  });

  it('令牌跨会话复用 → 403 TOKEN_SCOPE_MISMATCH', () => {
    const h = makeHarness();
    const e = entry(h, { tokenScope: { sessionId: 's-2' } });
    expect(() => h.service.bind('s-1', 'u1', [e])).toThrow(
      new BindError(403, 'TOKEN_SCOPE_MISMATCH', '令牌会话与当前会话不一致'),
    );
  });

  it('令牌明文错误 / 伪造 → 403 TOKEN_INVALID', () => {
    const h = makeHarness();
    const e = entry(h);
    e.token = 'dt-forged.wrong-secret';
    expect(() => h.service.bind('s-1', 'u1', [e])).toThrow(
      new BindError(403, 'TOKEN_INVALID', '派生令牌无效、过期或已吊销'),
    );
  });

  it('主体不一致：片段 principal=u2 绑定 u1 → 403 FORBIDDEN_POLICY', () => {
    const h = makeHarness();
    const e = entry(h, {}, { principal: 'u2' });
    expect(() => h.service.bind('s-1', 'u1', [e])).toThrow(/principal 不一致/);
  });
});

describe('工具命名空间（issue #453）：暴露名 / 稳定前缀 / 冲突检测', () => {
  const CONNECTION_ID = defaultConnectionId('mcp-hub');

  it('审计记暴露名：`<connectionId>__<tool>`，原始名可无歧义反解', () => {
    const h = makeHarness();
    h.service.bind('s-1', 'u1', [entry(h)]);

    const audit = h.audit.export()[0]!;
    expect(audit.tools).toEqual([`${CONNECTION_ID}__read`, `${CONNECTION_ID}__search`]);
    for (const tool of audit.tools ?? []) {
      expect(tool.slice(CONNECTION_ID.length + 2)).toMatch(/^(read|search)$/);
    }
  });

  it('前缀稳定：连接改名不影响暴露名（前缀只吃不可变端点）', () => {
    // 连接显示名不在绑定记录里（bind.ts 只存 pluginId/server/tokenRef），改 `name` 无法影响前缀；
    // 等价断言：同一端点两次绑定得到同一 connectionId，合成后的暴露名逐字符相同。
    const h = makeHarness();
    const r1 = h.service.bind('s-1', 'u1', [entry(h)]);
    const r2 = h.service.bind(
      's-2',
      'u1',
      [entry(h, { tokenScope: { sessionId: 's-2' } })],
    );
    const patch1 = synthesizePatch(r1, BASE_PATCH);
    const patch2 = synthesizePatch(r2, BASE_PATCH);

    expect(patch1.manifest.plugins[0]?.connectionId).toBe(CONNECTION_ID);
    expect(patch2.manifest.plugins[0]?.connectionId).toBe(CONNECTION_ID);
    expect(patch1.manifest.plugins[0]?.exposedTools).toEqual([
      `${CONNECTION_ID}__read`,
      `${CONNECTION_ID}__search`,
    ]);
    expect(patch1.manifest.plugins[0]?.exposedTools).toEqual(patch2.manifest.plugins[0]?.exposedTools);
  });

  it('requestedTools 可用暴露名挑选（与原始名等价）；记录仍存原始名供线上调用', () => {
    const h = makeHarness();
    const record = h.service.bind('s-1', 'u1', [
      entry(h, { requestedTools: [`${CONNECTION_ID}__search`] }),
    ]);

    expect(record.plugins[0]?.allowedTools).toEqual(['search']);
  });

  it('前缀非法（含 `/`）→ 400 INVALID_TOOL_NAME，记录不落地', () => {
    const h = makeHarness();
    const e = entry(h, {}, { allowedTools: ['notion/search'] });
    expect(() => h.service.bind('s-1', 'u1', [e])).toThrow(
      new BindError(400, 'INVALID_TOOL_NAME', '工具名含非法字符（/ \\ 空白）: notion/search'),
    );
    expect(h.store.has('s-1')).toBe(false);
  });

  it('同会话暴露名重复 → 409 TOOL_NAME_CONFLICT（两条同端点条目）', () => {
    const h = makeHarness();
    expect(() => h.service.bind('s-1', 'u1', [entry(h), entry(h)])).toThrow(
      new BindError(
        409,
        'TOOL_NAME_CONFLICT',
        `暴露名重复，拒绝绑定: ${CONNECTION_ID}__read, ${CONNECTION_ID}__search`,
      ),
    );
    expect(h.store.has('s-1')).toBe(false);
  });
});
