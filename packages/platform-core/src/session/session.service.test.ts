import { describe, expect, it } from 'vitest';
import { EngineError, type ChatMessage, type EngineAdapter, type EngineEvent, type SessionHandle, type SessionOpenRequest, type TurnRequest } from '@dsh/shared';
import { SessionRegistryError, SessionService } from './session.service.js';
import { SessionController } from './session.controller.js';
import { AuditService } from '../audit/audit.service.js';
import type { PlatformConfig } from '../config/config.loader.js';
import type { FourLibGateway } from '../gateway/ports.js';
import type { MergedEntry } from '../fourlib/fourlib.types.js';
import { MemoryFourLibProvider } from '../fourlib/memory-provider.js';
import { FourLibService } from '../fourlib/fourlib.service.js';
import { createGateway } from '../gateway/gateway.js';
import { DshMnemonClient, type MnemonRecallResponse, type MnemonTransport } from '../gateway/memory/mnemon-client.js';
import { SessionBindStore, type SessionBindRecord } from '../mcp/bind.js';

function makeHandle(sessionId: string, userId = 'u1'): SessionHandle {
  return {
    sessionId,
    engineRef: `mock://${sessionId}`,
    userId,
    status: 'ready',
    createdAt: new Date().toISOString(),
  };
}

function makeAdapter(behavior: 'ok' | 'aborted'): EngineAdapter {
  const handle = makeHandle('s1');
  return {
    kind: 'stub',
    capabilities: { multiSession: false, streaming: true, toolCalls: true, continuation: false },
    async openSession() {
      return handle;
    },
    async closeSession() {},
    async *streamTurn(_handle: SessionHandle, _turn: TurnRequest, signal?: AbortSignal): AsyncIterable<EngineEvent> {
      if (behavior === 'aborted') {
        throw new EngineError('CLIENT_ABORTED', '客户端断开连接，轮次已中止', false);
      }
      if (signal?.aborted) {
        throw new EngineError('CLIENT_ABORTED', '客户端断开连接，轮次已中止', false);
      }
      yield { type: 'stream.delta', sessionId: 's1', text: 'hi' };
      yield { type: 'stream.done', sessionId: 's1', text: 'hi' };
    },
  } as unknown as EngineAdapter;
}

interface Recorded {
  status: string;
  action: string;
  payload?: Record<string, unknown>;
}

function makeSession(adapter: EngineAdapter) {
  const records: Recorded[] = [];
  const audit = {
    record: async (event: { status: string; action: string; payload?: Record<string, unknown> }) => {
      records.push({ status: event.status, action: event.action, payload: event.payload });
    },
  } as unknown as AuditService;
  const service = new SessionService(adapter, audit);
  return { service, records };
}

function makeFailingAdapter(): EngineAdapter {
  return {
    kind: 'stub',
    capabilities: { multiSession: false, streaming: true, toolCalls: true, continuation: false },
    async openSession() {
      throw new EngineError('ENGINE_UNAVAILABLE', '引擎桥返回 HTTP 500', true);
    },
    async closeSession() {},
    async *streamTurn() {},
  } as unknown as EngineAdapter;
}

describe('SessionService.open 失败审计（IMP-2）', () => {
  it('open 失败落 session.open failure 审计并保留错误码，原始错误原样上抛', async () => {
    const records: Recorded[] = [];
    const audit = {
      record: async (event: { status: string; action: string; payload?: Record<string, unknown> }) => {
        records.push({ status: event.status, action: event.action, payload: event.payload });
      },
    } as unknown as AuditService;
    const service = new SessionService(makeFailingAdapter(), audit);

    await expect(service.open({ userId: 'u1', model: 'dsh-default' })).rejects.toMatchObject({
      code: 'ENGINE_UNAVAILABLE',
    });

    const open = records.find((r) => r.action === 'session.open');
    expect(open?.status).toBe('failure');
    expect(open?.payload?.errorCode).toBe('ENGINE_UNAVAILABLE');
    expect(open?.payload?.errorMessage).toContain('500');
  });
});

describe('SessionService.stream 审计归类（I-12）', () => {
  it('客户端断连（CLIENT_ABORTED）记 failure，并带 errorCode，不记 success', async () => {
    const { service, records } = makeSession(makeAdapter('aborted'));
    const handle = await service.open({ userId: 'u1', model: 'dsh-default' });

    await expect(service.stream(handle.sessionId, { messages: [] }).next()).rejects.toMatchObject({
      code: 'CLIENT_ABORTED',
    });

    const turn = records.find((r) => r.action === 'session.turn');
    expect(turn?.status).toBe('failure');
    expect(turn?.payload?.errorCode).toBe('CLIENT_ABORTED');
  });

  it('正常流记 success，不带 errorCode', async () => {
    const { service, records } = makeSession(makeAdapter('ok'));
    const handle = await service.open({ userId: 'u1', model: 'dsh-default' });

    await Array.fromAsync(service.stream(handle.sessionId, { messages: [] }));

    const turn = records.find((r) => r.action === 'session.turn');
    expect(turn?.status).toBe('success');
    expect(turn?.payload?.errorCode).toBeUndefined();
  });
});

describe('SessionService 四库上下文注入', () => {
  it('每轮检索四库，命中条目进入 system prompt，并落 gateway.context 审计', async () => {
    const captured: TurnRequest[] = [];
    const adapter = {
      kind: 'stub',
      capabilities: { multiSession: false, streaming: true, toolCalls: true, continuation: false },
      async openSession() {
        return makeHandle('s-ctx');
      },
      async closeSession() {},
      async *streamTurn(_handle: SessionHandle, turn: TurnRequest) {
        captured.push(turn);
        yield { type: 'stream.delta', sessionId: 's-ctx', text: 'ok' };
        yield { type: 'stream.done', sessionId: 's-ctx', text: 'ok' };
      },
    } as unknown as EngineAdapter;

    const entry: MergedEntry = {
      key: 'kb-project-p1',
      status: 'unique',
      layers: [],
      active: {
        resourceType: 'knowledge',
        scope: 'project',
        scopeId: 'p1',
        key: 'kb-project-p1',
        value: '项目知识',
        createdAt: '2026-11-23T10:00:00.000Z',
        updatedAt: '2026-11-23T10:00:00.000Z',
      },
    };
    const gateway = {
      memory: { add: async () => undefined, recall: async () => [] },
      knowledge: { list: async () => [entry] },
      rule: { list: async () => [] },
      param: { resolve: async () => new Map() },
    } as FourLibGateway;
    const records: Recorded[] = [];
    const audit = {
      record: async (event: { status: string; action: string; payload?: Record<string, unknown> }) => {
        records.push({ status: event.status, action: event.action, payload: event.payload });
      },
    } as unknown as AuditService;
    // B36-I14：`org` 段补上 org-a —— 与生产装配同形（provider 由 `config.org.orgId` 绑定组织），
    // 这样本轮属于"正常有数据"，审计里不该出现 degraded。
    const config = {
      gateway: { context: { maxMemory: 20, maxKnowledge: 10, maxRules: 20, maxValueChars: 2000 } },
      org: { orgId: 'org-a' },
    } as PlatformConfig;
    const service = new SessionService(adapter, audit, config, gateway);

    const handle = await service.open({ userId: 'u1', projectId: 'p1', model: 'dsh-default' });
    await Array.fromAsync(service.stream(handle.sessionId, { messages: [{ role: 'user', content: 'hi' }] }));

    expect(captured[0]?.messages[0]?.role).toBe('system');
    expect(String(captured[0]?.messages[0]?.content)).toContain('kb-project-p1');
    expect(String(captured[0]?.messages[0]?.content)).toContain('项目知识');
    const contextAudit = records.find((r) => r.action === 'gateway.context');
    expect(contextAudit?.status).toBe('success');
    expect(contextAudit?.payload?.knowledge).toBe(1);
    // B36-I14：正常态（provider 绑 org-a + ctx 无 orgId）⇒ 不标降级
    expect(contextAudit?.payload?.orgBound).toBe(true);
    expect(contextAudit?.payload?.ctxOrgId).toBeNull();
    expect(contextAudit?.payload?.degraded).toBeUndefined();
  });

  it('CR-012：有绑定记录时当轮 turn 携带 patch-synth 合成产物；无记录则不带 patch', async () => {
    const captured: TurnRequest[] = [];
    const adapter = {
      kind: 'stub',
      capabilities: { multiSession: false, streaming: true, toolCalls: true, continuation: false },
      async openSession() {
        return makeHandle('s-patch');
      },
      async closeSession() {},
      async *streamTurn(_handle: SessionHandle, turn: TurnRequest) {
        captured.push(turn);
        yield { type: 'stream.done', sessionId: 's-patch', text: 'ok' };
      },
    } as unknown as EngineAdapter;

    const record: SessionBindRecord = {
      sessionId: 's-patch',
      principal: 'u1',
      plugins: [
        {
          pluginId: 'p-dsh',
          server: 'mcp-hub',
          tokenRef: 'mcp:hub:weknora-key',
          tokenId: 'dt-abc',
          allowedTools: ['read', 'search'],
          lazy: true,
          timeout: 5000,
          boundAt: new Date().toISOString(),
        },
      ],
      patchGeneration: 1,
      boundAt: new Date().toISOString(),
    };
    const store = new SessionBindStore();
    store.put(record);

    const audit = { record: async () => undefined } as unknown as AuditService;
    const service = new SessionService(adapter, audit, undefined, undefined, store);
    const handle = await service.open({ userId: 'u1', model: 'dsh-default' });
    await Array.fromAsync(service.stream(handle.sessionId, { messages: [{ role: 'user', content: 'hi' }] }));

    expect(captured).toHaveLength(1);
    expect(captured[0]?.patch).toContain('dsh-mcp-client');
    expect(captured[0]?.patch).toContain('mcp:hub:weknora-key');
    expect(captured[0]?.patch).toContain('search');

    // 无绑定记录：turn 不带 patch 字段
    const captured2: TurnRequest[] = [];
    const emptyStore = new SessionBindStore();
    const adapter2 = {
      kind: 'stub',
      capabilities: { multiSession: false, streaming: true, toolCalls: true, continuation: false },
      async openSession() {
        return makeHandle('s-empty');
      },
      async closeSession() {},
      async *streamTurn(_h: SessionHandle, turn: TurnRequest) {
        captured2.push(turn);
        yield { type: 'stream.done', sessionId: 's-empty', text: 'ok' };
      },
    } as unknown as EngineAdapter;
    const service2 = new SessionService(adapter2, audit, undefined, undefined, emptyStore);
    const handle2 = await service2.open({ userId: 'u1', model: 'dsh-default' });
    await Array.fromAsync(service2.stream(handle2.sessionId, { messages: [] }));
    expect(captured2[0]?.patch).toBeUndefined();
  });

  it('四库检索失败不阻断对话，落 gateway.context failure 审计', async () => {
    const failingGateway = {
      memory: { add: async () => undefined, recall: async () => [] },
      knowledge: { list: async () => Promise.reject(new Error('FOURLIB_UNAUTHORIZED')) },
      rule: { list: async () => [] },
      param: { resolve: async () => new Map() },
    } as FourLibGateway;
    const records: Recorded[] = [];
    const audit = {
      record: async (event: { status: string; action: string; payload?: Record<string, unknown> }) => {
        records.push({ status: event.status, action: event.action, payload: event.payload });
      },
    } as unknown as AuditService;
    const service = new SessionService(makeAdapter('ok'), audit, undefined, failingGateway);
    const handle = await service.open({ userId: 'u1', model: 'dsh-default' });
    await Array.fromAsync(service.stream(handle.sessionId, { messages: [] }));
    const contextAudit = records.find((r) => r.action === 'gateway.context');
    expect(contextAudit?.status).toBe('failure');
    expect(String(contextAudit?.payload?.errorMessage)).toContain('FOURLIB_UNAUTHORIZED');
  });
});

// ---- B35-I15：对话者身份注入的服务级证据（R1-F / B35-I06） ----
//
// I06 之前这里是 bug：`withContext` 在"未配四库 gateway"时直接 `return turn`，身份被跳过。
// 修好后 `session.service.ts:288` 的早退分支仍调 `withSpeaker('')`。本组用例证的是**服务级**行为
// （`context-prompt.test.ts` 只证了渲染函数本身），所以观测点是桩适配器真正收到的 `TurnRequest`。

describe('SessionService 对话者身份注入（R1-F）', () => {
  /** 用真 MXID 形状的 userId：既验"身份进 prompt"，也避免断言与显示名纠缠（显示名是待数据源项）。 */
  const SPEAKER_MXID = '@alice:example.org';

  function speakerRig(options: { gateway?: FourLibGateway } = {}) {
    const captured: TurnRequest[] = [];
    const records: Recorded[] = [];
    const adapter = {
      kind: 'stub',
      capabilities: { multiSession: false, streaming: true, toolCalls: true, continuation: false },
      async openSession() {
        return makeHandle('s-speaker', SPEAKER_MXID);
      },
      async closeSession() {},
      async *streamTurn(_handle: SessionHandle, turn: TurnRequest) {
        captured.push(turn);
        yield { type: 'stream.done', sessionId: 's-speaker', text: 'ok' };
      },
    } as unknown as EngineAdapter;
    const audit = {
      record: async (event: { status: string; action: string; payload?: Record<string, unknown> }) => {
        records.push({ status: event.status, action: event.action, payload: event.payload });
      },
    } as unknown as AuditService;
    // 第 3/4 参省略 → `config` 与 `gateway` 都是 undefined，正是"未配四库 gateway"的生产形态
    const service =
      options.gateway === undefined
        ? new SessionService(adapter, audit)
        : new SessionService(adapter, audit, undefined, options.gateway);
    return { service, captured, records };
  }

  const systemContent = (turn: TurnRequest | undefined): string => String(turn?.messages[0]?.content ?? '');
  /** 出现次数用"恰好 N 次"判，而不是"不存在"——后者会把正确实现判红。 */
  const countSpeaker = (text: string): number => text.split('【对话者】').length - 1;

  it('未配四库 gateway 时仍注入【对话者】：system prompt 带 MXID，且不含任何四库块', async () => {
    const { service, captured, records } = speakerRig();
    const handle = await service.open({ userId: SPEAKER_MXID, model: 'dsh-default' });
    await Array.fromAsync(service.stream(handle.sessionId, { messages: [{ role: 'user', content: 'hi' }] }));

    const turn = captured[0];
    expect(turn?.messages[0]?.role).toBe('system');
    const system = systemContent(turn);
    // 身份在：早退分支也不许把对话者丢掉（I06 修掉的原始 bug 形态）
    expect(system).toContain('【对话者】');
    expect(system).toContain(`- MXID: ${SPEAKER_MXID}`);
    // 分支证明①：真的走了 `if (!this.gateway) return withSpeaker('')`，不是"检索回来是空的"
    expect(system).not.toContain('【平台四库上下文】');
    // 分支证明②：没有 gateway 就没有 gateway.context 审计（有 gateway 的用例里这条必在，作对照）
    expect(records.filter((r) => r.action === 'gateway.context')).toHaveLength(0);
    // 身份是**插入**一条 system，不吞原有消息
    expect(turn?.messages[1]).toMatchObject({ role: 'user', content: 'hi' });
  });

  it('配了 gateway 时对话者块只注入一次，且四库块内部不再带一份', async () => {
    const entry: MergedEntry = {
      key: 'kb-speaker',
      status: 'unique',
      layers: [],
      active: {
        resourceType: 'knowledge',
        scope: 'project',
        scopeId: 'p1',
        key: 'kb-speaker',
        value: '项目知识',
        createdAt: '2026-12-12T00:00:00.000Z',
        updatedAt: '2026-12-12T00:00:00.000Z',
      },
    };
    const gateway = {
      memory: { add: async () => undefined, recall: async () => [] },
      knowledge: { list: async () => [entry] },
      rule: { list: async () => [] },
      param: { resolve: async () => new Map() },
    } as FourLibGateway;
    const { service, captured, records } = speakerRig({ gateway });

    const handle = await service.open({ userId: SPEAKER_MXID, projectId: 'p1', model: 'dsh-default' });
    await Array.fromAsync(service.stream(handle.sessionId, { messages: [{ role: 'user', content: 'hi' }] }));

    const turn = captured[0];
    const system = systemContent(turn);
    // 判据 2：一次，不是两次（`withSpeaker` 只在合成点被调用一次）
    expect(countSpeaker(system)).toBe(1);
    // 且只出现在 messages[0]，后续消息一条都不含
    expect(turn?.messages.slice(1).every((m) => !String(m.content).includes('【对话者】'))).toBe(true);
    // 四库块在（否则后面的"块内 0 次"可能只是空视图的假绿），且块内不带对话者
    const contextAt = system.indexOf('【平台四库上下文】');
    expect(contextAt).toBeGreaterThan(-1);
    expect(countSpeaker(system.slice(contextAt))).toBe(0);
    // 对照：这条分支确实落了 gateway.context success 审计（与用例 1 的"没有"互为证明）
    expect(records.find((r) => r.action === 'gateway.context')?.status).toBe('success');
  });
});

// ---- B29-I05：open/close/turn 写绑定带主体三元组 ----

interface UpsertCall {
  sessionId: string;
  orgId: string;
  state: string;
  principalType: string;
  principalId: string;
  executorId?: string;
  legacyUserId: string;
}

function tripleHandle(sessionId: string): SessionHandle {
  return {
    sessionId,
    engineRef: `mock://${sessionId}`,
    userId: 'owner-1',
    principalType: 'agent',
    principalId: 'butler:org-1',
    executorId: 'butler:org-1',
    status: 'ready',
    createdAt: new Date().toISOString(),
  } as SessionHandle;
}

function bindingRig(options: { handle?: SessionHandle; failUpsert?: boolean; orgId?: string } = {}) {
  const calls: UpsertCall[] = [];
  const transitions: Array<{ sessionId: string; toState: string }> = [];
  let fail = options.failUpsert ?? false;
  const handle = options.handle ?? tripleHandle('s-bind');
  const adapter = {
    kind: 'stub',
    capabilities: { multiSession: false, streaming: true, toolCalls: true, continuation: false },
    async openSession() {
      return handle;
    },
    async closeSession() {},
    async *streamTurn() {
      yield { type: 'stream.done', sessionId: handle.sessionId, text: 'ok' };
    },
  } as unknown as EngineAdapter;
  const bindings = {
    async upsert(input: UpsertCall) {
      if (fail) throw new Error('session_binding.upsert 归属冲突');
      calls.push(input);
      return { ...input };
    },
    async transition(sessionId: string, toState: string) {
      transitions.push({ sessionId, toState });
      return true;
    },
  };
  const records: Recorded[] = [];
  const audit = {
    record: async (event: { status: string; action: string; payload?: Record<string, unknown> }) => {
      records.push({ status: event.status, action: event.action, payload: event.payload });
    },
  } as unknown as AuditService;
  const config = { c7: { orgId: options.orgId ?? 'org-1' } } as PlatformConfig;
  const service = new SessionService(adapter, audit, config, undefined, undefined, bindings as never);
  return {
    service,
    calls,
    transitions,
    records,
    handle,
    failNext: () => {
      fail = true;
    },
    heal: () => {
      fail = false;
    },
  };
}

describe('SessionService 写绑定带主体（B29-I05）', () => {
  it('open：句柄带三元组时按三元组落绑定（含 executorId 与 legacyUserId）', async () => {
    const rig = bindingRig();
    await rig.service.open({ userId: 'owner-1', model: 'dsh-default' });

    expect(rig.calls).toHaveLength(1);
    expect(rig.calls[0]).toMatchObject({
      sessionId: 's-bind',
      orgId: 'org-1',
      state: 'active',
      principalType: 'agent',
      principalId: 'butler:org-1',
      executorId: 'butler:org-1',
      legacyUserId: 'owner-1',
    });
  });

  it('open：句柄不带三元组时退化为 user 主体（principalId = userId = legacyUserId）', async () => {
    const rig = bindingRig({ handle: makeHandle('s-legacy', 'u-legacy') });
    await rig.service.open({ userId: 'u-legacy', model: 'dsh-default' });

    expect(rig.calls[0]).toMatchObject({
      principalType: 'user',
      principalId: 'u-legacy',
      legacyUserId: 'u-legacy',
    });
    expect(rig.calls[0]?.executorId).toBeUndefined();
  });

  it('open：未配 C7 orgId 时不写库（休眠），也不落审计', async () => {
    const rig = bindingRig({ orgId: '' });
    await rig.service.open({ userId: 'owner-1', model: 'dsh-default' });
    expect(rig.calls).toHaveLength(0);
    expect(rig.records.filter((r) => r.payload?.stage === 'session-binding')).toHaveLength(0);
  });

  it('open 写绑定失败：落 failure 审计（带主体），会话照常返回，随后 turn 兜底补写成功', async () => {
    const rig = bindingRig({ failUpsert: true });
    const handle = await rig.service.open({ userId: 'owner-1', model: 'dsh-default' });
    expect(handle.sessionId).toBe('s-bind');

    const failure = rig.records.find((r) => r.action === 'session.open' && r.status === 'failure');
    expect(failure?.payload?.stage).toBe('session-binding');
    expect(failure?.payload?.principal).toBe('agent:butler:org-1');

    rig.heal();
    await Array.fromAsync(rig.service.stream(handle.sessionId, { messages: [] }));
    expect(rig.calls).toHaveLength(1);
    expect(rig.calls[0]).toMatchObject({ sessionId: 's-bind', state: 'active', principalType: 'agent' });
  });

  it('在册会话 turn 不重复写库（open 一次即止）', async () => {
    const rig = bindingRig();
    const handle = await rig.service.open({ userId: 'owner-1', model: 'dsh-default' });
    await Array.fromAsync(rig.service.stream(handle.sessionId, { messages: [] }));
    await Array.fromAsync(rig.service.stream(handle.sessionId, { messages: [] }));

    expect(rig.calls).toHaveLength(1);
  });

  it('turn 兜底重试上限 3 次：之后不再尝试写库、也不再刷失败审计', async () => {
    const rig = bindingRig({ failUpsert: true });
    const handle = await rig.service.open({ userId: 'owner-1', model: 'dsh-default' });
    for (let i = 0; i < 5; i += 1) {
      // 每轮 turn 自身仍要正常出流：绑定写失败不阻断对话
      await Array.fromAsync(rig.service.stream(handle.sessionId, { messages: [] }));
    }
    const bindingFailures = rig.records.filter((r) => r.payload?.stage === 'session-binding');
    // open 1 次 + turn 3 次 = 4 次尝试，后两轮 turn 已停手
    expect(bindingFailures).toHaveLength(4);
  });

  it('close：绑定迁移到 terminated（state 迁移不带主体，主体不可改由仓储兜）', async () => {
    const rig = bindingRig();
    const handle = await rig.service.open({ userId: 'owner-1', model: 'dsh-default' });
    await rig.service.close(handle.sessionId);
    expect(rig.transitions).toEqual([{ sessionId: 's-bind', toState: 'terminated' }]);
  });
});

// ---- B36-I14：四库租户口径的服务级证据（判据 1 锁定 + 判据 2/3/4 空结果可观测） ----
//
// 这里**不桩网关**：用真 `createGateway` + 内存 provider + 真 `assembleContextView` 跑完整取数链路，
// 否则"读到 org-a 的行"可能只是桩函数自己返回的。判据 1 在改动前就是绿的（锁定，非修复）；
// 判据 2/3/4 的新增字段在改动前是红的（审计里根本没有 orgBound / ctxOrgId / degraded）。

/** mnemon 桩：0 命中。本轮只证 fourlib 那条链路，记忆端口按空处理。 */
class NoMemoryTransport implements MnemonTransport {
  async add(): Promise<void> {}
  async recall(): Promise<MnemonRecallResponse> {
    return { hits: [] };
  }
}

interface ContextRig {
  service: SessionService;
  fourlib: FourLibService;
  captured: TurnRequest[];
  records: Recorded[];
}

/**
 * 与生产装配同形：provider 的组织绑定来自 `config.org.orgId`（`fourLibOrgIdFromConfig` 同源同键），
 * 会话走 `open({ userId:'u-1' })`，句柄**不带** projectId / assistantId ⇒ ctx 就是生产口径。
 */
function contextRig(provider: MemoryFourLibProvider, orgId: string): ContextRig {
  const captured: TurnRequest[] = [];
  const records: Recorded[] = [];
  const adapter = {
    kind: 'stub',
    capabilities: { multiSession: false, streaming: true, toolCalls: true, continuation: false },
    async openSession() {
      return makeHandle('s-org', 'u-1');
    },
    async closeSession() {},
    async *streamTurn(_handle: SessionHandle, turn: TurnRequest) {
      captured.push(turn);
      yield { type: 'stream.done', sessionId: 's-org', text: 'ok' };
    },
  } as unknown as EngineAdapter;
  const audit = {
    record: async (event: { status: string; action: string; payload?: Record<string, unknown> }) => {
      records.push({ status: event.status, action: event.action, payload: event.payload });
    },
  } as unknown as AuditService;
  const fourlib = new FourLibService(provider);
  const gateway = createGateway({ fourlib, mnemon: new DshMnemonClient(new NoMemoryTransport()) });
  const config = {
    gateway: { context: { maxMemory: 20, maxKnowledge: 10, maxRules: 20, maxValueChars: 2000 } },
    org: { orgId },
  } as PlatformConfig;
  return { service: new SessionService(adapter, audit, config, gateway), fourlib, captured, records };
}

async function runOneTurn(rig: ContextRig): Promise<Recorded | undefined> {
  const handle = await rig.service.open({ userId: 'u-1', model: 'dsh-default' });
  await Array.fromAsync(rig.service.stream(handle.sessionId, { messages: [{ role: 'user', content: 'hi' }] }));
  return rig.records.find((r) => r.action === 'gateway.context');
}

describe('SessionService 四库租户口径（B36-I14）', () => {
  it('判据 1（锁定非修复）：ctx 只有 userId、没有 orgId，经绑定 org-a 的 provider 仍读到 org-a 的行', async () => {
    const rig = contextRig(new MemoryFourLibProvider({ orgId: 'org-a' }), 'org-a');
    await rig.fourlib.upsert({
      resourceType: 'knowledge',
      scope: 'user',
      scopeId: 'u-1',
      key: 'kb-org-a',
      value: 'org-a 的用户知识',
    });

    const audit = await runOneTurn(rig);

    // 注入侧：org-a 的行真的进了 system prompt（不是桩函数造出来的）
    expect(String(rig.captured[0]?.messages[0]?.content)).toContain('org-a 的用户知识');
    // 审计侧：正常态。`ctxOrgId: null` 正是"生产口径 ctx 不带 orgId"的证据 —— 别给 ctx 补 orgId
    expect(audit?.payload).toMatchObject({
      knowledge: 1,
      injected: true,
      orgBound: true,
      ctxOrgId: null,
    });
    expect(audit?.payload?.degraded).toBeUndefined();
  });

  it('判据 3/4：ctx 无 orgId 且 provider 未绑组织 → 审计标 degraded=no-org，对话不中断', async () => {
    const rig = contextRig(new MemoryFourLibProvider(), ''); // provider 不绑组织 + 部署未配 org
    // 先往 org-a 空间写一条：证明这里读到空**不是**"库里本来没数据"
    await rig.fourlib.upsert({
      resourceType: 'knowledge',
      scope: 'user',
      scopeId: 'u-1',
      key: 'kb-org-a',
      value: 'org-a 的用户知识',
      orgId: 'org-a',
    });

    const audit = await runOneTurn(rig);

    expect(audit?.status).toBe('success');
    expect(audit?.payload).toMatchObject({
      knowledge: 0,
      injected: false,
      orgBound: false,
      ctxOrgId: null,
      degraded: 'no-org',
    });
    // 对话不中断（维持"四库失败/降级不阻断"口径）：本轮照常下发，且仍有 system 段
    expect(rig.captured).toHaveLength(1);
    expect(rig.captured[0]?.messages[0]?.role).toBe('system');
    expect(String(rig.captured[0]?.messages[0]?.content)).toContain('【对话者】');
  });

  it('判据 2：绑定 org-a 时"被租户谓词过滤成空"与"降级"在审计里不同形', async () => {
    const rig = contextRig(new MemoryFourLibProvider({ orgId: 'org-a' }), 'org-a');
    // 行落在 org-b 空间：provider 绑 org-a ⇒ 读不到，但这是"没数据"，不是降级
    await rig.fourlib.upsert({
      resourceType: 'knowledge',
      scope: 'user',
      scopeId: 'u-1',
      key: 'kb-org-b',
      value: 'org-b 的知识',
      orgId: 'org-b',
    });

    const audit = await runOneTurn(rig);

    expect(audit?.status).toBe('success');
    expect(audit?.payload).toMatchObject({ knowledge: 0, injected: false, orgBound: true, ctxOrgId: null });
    expect(audit?.payload?.degraded).toBeUndefined();
  });
});

// ---- B37-I04：per-session 串行闸（互斥 / 有界队列 / 409 语义分离 / 释放） ----
//
// 观测点是桩适配器：`streamTurn` 每进入一次登记一次并挂住，等测试放行 ——
// 「第二轮是否并行进了 adapter」「第一轮结束后闸是否释放」都能被直接看到。
// 改造前这组必红：`stream()` 入口没有任何闸，第二轮 `next()` 会立刻并行调进 adapter。

interface GatedEntry {
  resolve: () => void;
  reject: (error: unknown) => void;
}

/** 挂起式适配器：每轮进 `streamTurn` 就登记，等 `release()` / `releaseWithError()` 放行。 */
function gatedAdapter(sessionId = 's-gate') {
  const pending: GatedEntry[] = [];
  const entered: string[] = [];
  let active = 0;
  let maxActive = 0;
  const adapter = {
    kind: 'stub',
    capabilities: { multiSession: false, streaming: true, toolCalls: true, continuation: false },
    async openSession() {
      return makeHandle(sessionId);
    },
    async closeSession() {},
    async *streamTurn(_handle: SessionHandle, turn: TurnRequest, signal?: AbortSignal) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        entered.push(turn.turnId ?? 'turn');
        if (signal?.aborted) throw new EngineError('CLIENT_ABORTED', '客户端断开连接，轮次已中止', false);
        await new Promise<void>((resolve, reject) => {
          const entry: GatedEntry = { resolve, reject };
          pending.push(entry);
          signal?.addEventListener(
            'abort',
            () => {
              // 中断的那一轮要把自己的挂起位摘掉，否则后续 release() 会错位放行它。
              const at = pending.indexOf(entry);
              if (at >= 0) pending.splice(at, 1);
              reject(new EngineError('CLIENT_ABORTED', '客户端断开连接，轮次已中止', false));
            },
            { once: true },
          );
        });
        yield { type: 'stream.delta', sessionId, turnId: turn.turnId, index: 0, text: 'ok' };
        yield { type: 'stream.done', sessionId, turnId: turn.turnId, text: 'ok', finishReason: 'stop' };
      } finally {
        active -= 1;
      }
    },
  } as unknown as EngineAdapter;
  return {
    adapter,
    entered: (): string[] => [...entered],
    maxActive: (): number => maxActive,
    release: (count = 1): void => {
      for (let i = 0; i < count; i += 1) pending.shift()?.resolve();
    },
    releaseWithError: (error: unknown): void => {
      pending.shift()?.reject(error);
    },
  };
}

function turnOf(turnId: string): TurnRequest {
  return { turnId, messages: [{ role: 'user', content: turnId }] };
}

/** 让挂起的 `next()` / 排队续体跑到下一个 await 点。 */
const flush = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0));
};

function iteratorOf(
  service: SessionService,
  sessionId: string,
  turnId: string,
  signal?: AbortSignal,
): AsyncIterator<EngineEvent> {
  return service.stream(sessionId, turnOf(turnId), signal)[Symbol.asyncIterator]();
}

/** 自首个 `next()` 起把一轮收完；首轮抛错时原样上抛。 */
async function drain(
  iterator: AsyncIterator<EngineEvent>,
  first: Promise<IteratorResult<EngineEvent>>,
): Promise<EngineEvent[]> {
  const events: EngineEvent[] = [];
  const firstResult = await first;
  if (!firstResult.done) events.push(firstResult.value);
  for (;;) {
    const next = await iterator.next();
    if (next.done === true) break;
    events.push(next.value);
  }
  return events;
}

function gateRig(options: { max?: number } = {}) {
  const gated = gatedAdapter();
  const records: Recorded[] = [];
  const audit = {
    record: async (event: { status: string; action: string; payload?: Record<string, unknown> }) => {
      records.push({ status: event.status, action: event.action, payload: event.payload });
    },
  } as unknown as AuditService;
  const config =
    options.max === undefined
      ? undefined
      : ({ session: { turnQueue: { max: options.max } } } as unknown as PlatformConfig);
  const service = new SessionService(gated.adapter, audit, config);
  return { service, records, ...gated };
}

/** 停用智能体的续接桩：`resumeSession` 在 agent 闸处 409 `AGENT_NOT_ACTIVE`。 */
function suspendedAgentService(): SessionService {
  const adapter = {
    kind: 'stub',
    capabilities: { multiSession: false, streaming: true, toolCalls: true, continuation: false },
    async openSession() {
      throw new Error('不该走到 openSession');
    },
    async closeSession() {},
    async *streamTurn() {},
  } as unknown as EngineAdapter;
  const audit = { record: async () => undefined } as unknown as AuditService;
  const bindings = {
    async get(sessionId: string) {
      return {
        sessionId,
        orgId: 'org-1',
        userId: 'u1',
        principalType: 'agent',
        principalId: 'agt-1',
        executorId: 'agt-1',
        homeId: 'legacy',
        state: 'active',
        sourceVersion: 1,
        projectedAt: null,
        lastSeq: 0,
        presetVersion: null,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      };
    },
    async readAgentStatus() {
      return 'suspended';
    },
  };
  return new SessionService(adapter, audit, undefined, undefined, undefined, bindings as never);
}

describe('SessionService 同会话串行闸（B37-I04）', () => {
  it('判据 1/4/7：并发两轮第二轮排队（streamTurn 同时仅 1 轮）、FIFO 执行、两条审计 success 且第二轮标 queued', async () => {
    const rig = gateRig();
    const handle = await rig.service.open({ userId: 'u1', model: 'dsh-default' });

    const first = iteratorOf(rig.service, handle.sessionId, 'turn-1');
    const p1 = first.next();
    await flush();
    expect(rig.entered()).toEqual(['turn-1']);

    const second = iteratorOf(rig.service, handle.sessionId, 'turn-2');
    const p2 = second.next();
    await flush();
    // 取闸点：改造前这里是 ['turn-1', 'turn-2']（两轮并行进了 adapter）
    expect(rig.entered()).toEqual(['turn-1']);
    expect(rig.maxActive()).toBe(1);

    rig.release();
    await drain(first, p1);
    await flush();
    expect(rig.entered()).toEqual(['turn-1', 'turn-2']);

    rig.release();
    await drain(second, p2);

    const turns = rig.records.filter((r) => r.action === 'session.turn');
    expect(turns.map((r) => r.status)).toEqual(['success', 'success']);
    expect(turns[0]?.payload?.queued).toBe(false);
    expect(turns[1]?.payload?.queued).toBe(true);
    expect(typeof turns[1]?.payload?.queueWaitMs).toBe('number');
    expect(Number(turns[1]?.payload?.queueWaitMs)).toBeGreaterThanOrEqual(0);
    expect(rig.maxActive()).toBe(1);
  });

  it('判据 2：队列上限（session.turnQueue.max=1）满 → 新轮立刻 409 SESSION_BUSY + 正数 retryAfterMs，不进 adapter', async () => {
    const rig = gateRig({ max: 1 });
    const handle = await rig.service.open({ userId: 'u1', model: 'dsh-default' });

    const first = iteratorOf(rig.service, handle.sessionId, 'turn-1');
    const p1 = first.next();
    await flush();
    const second = iteratorOf(rig.service, handle.sessionId, 'turn-2');
    const p2 = second.next();
    await flush();
    expect(rig.entered()).toEqual(['turn-1']);

    let busyError: unknown;
    try {
      await rig.service.stream(handle.sessionId, turnOf('turn-3'))[Symbol.asyncIterator]().next();
    } catch (error) {
      busyError = error;
    }
    // 改造前：没有任何错误，第三轮直接并行进了 adapter
    expect(busyError).toMatchObject({ status: 409, code: 'SESSION_BUSY' });
    const retryAfterMs = (busyError as SessionRegistryError).retryAfterMs;
    expect(typeof retryAfterMs).toBe('number');
    expect(Number(retryAfterMs)).toBeGreaterThan(0);
    expect(Number(retryAfterMs)).toBeLessThanOrEqual(30_000);
    expect(rig.entered()).toEqual(['turn-1']);

    rig.release();
    await drain(first, p1);
    await flush();
    rig.release();
    await drain(second, p2);
  });

  it('判据 3：AGENT_NOT_ACTIVE 仍是 409 但 code 不同、且不带 retryAfterMs（网关据此判永久失败）', async () => {
    const rig = gateRig({ max: 0 });
    const handle = await rig.service.open({ userId: 'u1', model: 'dsh-default' });
    const first = iteratorOf(rig.service, handle.sessionId, 'turn-1');
    const p1 = first.next();
    await flush();

    let busyError: unknown;
    try {
      await rig.service.stream(handle.sessionId, turnOf('turn-2'))[Symbol.asyncIterator]().next();
    } catch (error) {
      busyError = error;
    }
    expect(busyError).toMatchObject({ status: 409, code: 'SESSION_BUSY' });
    expect((busyError as SessionRegistryError).retryAfterMs).toBeGreaterThan(0);

    let agentError: unknown;
    try {
      await suspendedAgentService().resumeSession('s-agent');
    } catch (error) {
      agentError = error;
    }
    expect(agentError).toMatchObject({ status: 409, code: 'AGENT_NOT_ACTIVE' });
    expect((agentError as SessionRegistryError).retryAfterMs).toBeUndefined();
    expect((busyError as SessionRegistryError).code).not.toBe((agentError as SessionRegistryError).code);

    rig.release();
    await drain(first, p1);
  });

  it('判据 5a：第一轮抛错后闸必须释放（finally），排队中的第二轮照常执行完', async () => {
    const rig = gateRig();
    const handle = await rig.service.open({ userId: 'u1', model: 'dsh-default' });

    const first = iteratorOf(rig.service, handle.sessionId, 'turn-1');
    const p1 = first.next();
    await flush();
    const second = iteratorOf(rig.service, handle.sessionId, 'turn-2');
    const p2 = second.next();
    await flush();
    expect(rig.entered()).toEqual(['turn-1']);

    rig.releaseWithError(new EngineError('ENGINE_UNAVAILABLE', '引擎桥返回 HTTP 500', true));
    await expect(drain(first, p1)).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    await flush();
    // 闸真放了：第二轮才会真正下发
    expect(rig.entered()).toEqual(['turn-1', 'turn-2']);

    rig.release();
    const events = await drain(second, p2);
    expect(events.map((event) => event.type)).toEqual(['stream.delta', 'stream.done']);
    const turns = rig.records.filter((r) => r.action === 'session.turn');
    expect(turns.map((r) => r.status)).toEqual(['failure', 'success']);
    expect(turns[1]?.payload?.queued).toBe(true);
  });

  it('判据 5b：第一轮被客户端中断（abort）后闸必须释放，排队中的第二轮照常执行完', async () => {
    const rig = gateRig();
    const handle = await rig.service.open({ userId: 'u1', model: 'dsh-default' });
    const controller = new AbortController();

    const first = iteratorOf(rig.service, handle.sessionId, 'turn-1', controller.signal);
    const p1 = first.next();
    await flush();
    const second = iteratorOf(rig.service, handle.sessionId, 'turn-2');
    const p2 = second.next();
    await flush();
    expect(rig.entered()).toEqual(['turn-1']);

    controller.abort();
    await expect(drain(first, p1)).rejects.toMatchObject({ code: 'CLIENT_ABORTED' });
    await flush();
    expect(rig.entered()).toEqual(['turn-1', 'turn-2']);

    rig.release();
    const events = await drain(second, p2);
    expect(events.map((event) => event.type)).toEqual(['stream.delta', 'stream.done']);
    const turns = rig.records.filter((r) => r.action === 'session.turn');
    expect(turns.map((r) => r.status)).toEqual(['failure', 'success']);
    expect(turns[1]?.payload?.queued).toBe(true);
  });

  it('判据 6/7：无并发时事件序列逐字不变，审计 payload 带 queued:false 且无 queueWaitMs', async () => {
    const { service, records } = makeSession(makeAdapter('ok'));
    const handle = await service.open({ userId: 'u1', model: 'dsh-default' });

    const events: EngineEvent[] = [];
    for await (const event of service.stream(handle.sessionId, { messages: [{ role: 'user', content: 'hi' }] })) {
      events.push(event);
    }
    expect(events.map((event) => event.type)).toEqual(['stream.delta', 'stream.done']);

    const turn = records.find((r) => r.action === 'session.turn');
    expect(turn?.status).toBe('success');
    expect(turn?.payload).toMatchObject({ queued: false });
    expect(turn?.payload?.queueWaitMs).toBeUndefined();
  });

  // 这条用例放在本文件而不是 `session.controller.test.ts`：本 issue 白名单只含本测试文件，
  // 而 409 的 **HTTP 载体**（状态码 + `Retry-After` 头 + 错误体）只能从控制器层看到。
  it('判据 2（HTTP 载体）：内部 turn 端点把忙冲突回成 409 + Retry-After，错误体带 SESSION_BUSY 与 retryAfterMs', async () => {
    const busy = new SessionRegistryError(409, 'SESSION_BUSY', '会话 s-1 正在处理上一轮', 1_500);
    const sessions = {
      stream: () => ({
        [Symbol.asyncIterator]() {
          return {
            async next(): Promise<IteratorResult<EngineEvent>> {
              throw busy;
            },
          };
        },
      }),
    } as unknown as SessionService;
    const controller = new SessionController(
      { archive: { internalToken: 'internal-secret' } } as unknown as PlatformConfig,
      sessions,
    );
    const headers: Record<string, string> = {};
    let body = '';
    let status = 0;
    const res = {
      setHeader: (name: string, value: string) => {
        headers[name] = value;
      },
      write: (chunk: string) => {
        body += chunk;
        return true;
      },
      end: () => undefined,
      status: (code: number) => {
        status = code;
        return res;
      },
    };

    await controller.turn('internal-secret', 's-1', { messages: [] }, res);

    expect(status).toBe(409);
    expect(headers['retry-after']).toBe('2');
    expect(JSON.parse(body.trim())).toMatchObject({
      error: { code: 'SESSION_BUSY', message: '会话 s-1 正在处理上一轮', retryAfterMs: 1_500 },
    });
  });
});

// ---- B37-I09：`{text}` → `TurnRequest` 形状兼容（兼容层，不是迁契约） ----
//
// 崩点在 `SessionService.withContext` 内部：网关仍发 `{ text }`（没有 `messages`），
// `...turn.messages` 展开 `undefined` 直接抛 `TypeError: turn.messages is not iterable`。
// 观测点仍是桩适配器真正收到的 `TurnRequest`（服务级行为），因为归一化发生在流开始之前。
//
// ⚠ C 组是本条的重点：`withSpeaker` 有**两条早退**——`systemPrompt === ''` 直接 `return turn`、
// `!this.gateway` 直接 `withSpeaker('')`。只把归一化写在展开点上，这两条路径会带着 `{text}`
// 原样交给适配器（早退不抛，但下游拿到的是 `messages: undefined`，等于把崩溃点搬了个位置）。

describe('SessionService turn 形状归一化（B37-I09）', () => {
  /** 真 MXID 形状的 userId：有身份 ⇒ 不会误触 `systemPrompt === ''` 的早退分支。 */
  const SPEAKER_MXID = '@alice:example.org';

  function shapeRig(options: { gateway?: FourLibGateway; userId?: string } = {}) {
    const captured: TurnRequest[] = [];
    const userId = options.userId ?? SPEAKER_MXID;
    const adapter = {
      kind: 'stub',
      capabilities: { multiSession: false, streaming: true, toolCalls: true, continuation: false },
      async openSession() {
        return makeHandle('s-shape', userId);
      },
      async closeSession() {},
      async *streamTurn(_handle: SessionHandle, turn: TurnRequest) {
        captured.push(turn);
        yield { type: 'stream.done', sessionId: 's-shape', text: 'ok' };
      },
    } as unknown as EngineAdapter;
    const audit = { record: async () => undefined } as unknown as AuditService;
    // 第 3/4 参省略 → config 与 gateway 都是 undefined，正是"未配四库网关"的生产形态
    const service =
      options.gateway === undefined
        ? new SessionService(adapter, audit)
        : new SessionService(adapter, audit, undefined, options.gateway);
    return { service, captured };
  }

  /** 四库全空：`renderContextPrompt` 回空串，只剩对话者段（用来精确命中 `systemPrompt === ''`）。 */
  const emptyGateway: FourLibGateway = {
    memory: { add: async () => undefined, recall: async () => [] },
    knowledge: { list: async () => [] },
    rule: { list: async () => [] },
    param: { resolve: async () => new Map() },
  } as FourLibGateway;

  /** 网关真实体形：只有 `text`。`TurnRequest.messages` 是必填，故只能靠断言过——正是 tsc 看不见的那段。 */
  const legacyBody = (text: string): TurnRequest => ({ text } as unknown as TurnRequest);

  const openWith = async (service: SessionService, userId: string) =>
    service.open({ userId, model: 'dsh-default' });

  it('判据 A：{text:"hi"} → messages = [system, user:hi]，不抛', async () => {
    const { service, captured } = shapeRig();
    const handle = await openWith(service, SPEAKER_MXID);

    await Array.fromAsync(service.stream(handle.sessionId, legacyBody('hi')));

    const turn = captured[0];
    // 改造前这里直接抛 `turn.messages is not iterable`，连 captured 都进不来
    expect(turn?.messages).toHaveLength(2);
    expect(turn?.messages[0]?.role).toBe('system');
    expect(turn?.messages[1]).toEqual({ role: 'user', content: 'hi' });
  });

  it('判据 B：{messages:[{role:"user",content:"hi"}]} → 只前置一条 system，原消息逐字不变', async () => {
    const { service, captured } = shapeRig();
    const handle = await openWith(service, SPEAKER_MXID);
    const original: ChatMessage[] = [{ role: 'user', content: 'hi' }];

    await Array.fromAsync(service.stream(handle.sessionId, { messages: original }));

    const turn = captured[0];
    // 长度 +1（仅前置 system）：没有被二次包装成第二条 user
    expect(turn?.messages).toHaveLength(original.length + 1);
    expect(turn?.messages[0]?.role).toBe('system');
    expect(turn?.messages.slice(1)).toEqual(original);
  });

  it('判据 C1（早退：`!this.gateway` + 空 prompt）：未配 gateway 且无对话者身份，传 {text} 仍归一化、不抛', async () => {
    // userId 为空串 ⇒ renderSpeakerPrompt 回空串 ⇒ systemPrompt === '' ⇒ 走 `return turn` 早退
    const { service, captured } = shapeRig({ userId: '' });
    const handle = await openWith(service, '');

    await Array.fromAsync(service.stream(handle.sessionId, legacyBody('hi')));

    const turn = captured[0];
    // 早退不是"原样返回 undefined"：messages 必须已经是数组，且 user 内容在
    expect(Array.isArray(turn?.messages)).toBe(true);
    expect(turn?.messages).toHaveLength(1);
    expect(turn?.messages[0]).toEqual({ role: 'user', content: 'hi' });
  });

  it('判据 C2（早退：`systemPrompt === ""`）：有 gateway 但四库全空 + 无身份，传 {text} 仍归一化、不抛', async () => {
    // 有 gateway ⇒ 不走 `!this.gateway` 早退；四库全空 ⇒ renderContextPrompt 回空串，
    // 与空身份合成后 systemPrompt === '' ⇒ 命中 `if (systemPrompt === '') return turn`
    const { service, captured } = shapeRig({ gateway: emptyGateway, userId: '' });
    const handle = await openWith(service, '');

    await Array.fromAsync(service.stream(handle.sessionId, legacyBody('hi')));

    const turn = captured[0];
    expect(turn?.messages).toHaveLength(1);
    expect(turn?.messages[0]).toEqual({ role: 'user', content: 'hi' });
  });

  it('判据 D：{text, messages} 同时给 → 以 messages 为准，text 不重复投喂', async () => {
    const { service, captured } = shapeRig();
    const handle = await openWith(service, SPEAKER_MXID);

    await Array.fromAsync(
      service.stream(handle.sessionId, {
        messages: [{ role: 'user', content: 'hi' }],
        text: 'IGNORED-BODY',
      } as unknown as TurnRequest),
    );

    const turn = captured[0];
    // 只有 messages 那条：长度 = system + 原始 1 条
    expect(turn?.messages).toHaveLength(2);
    expect(turn?.messages[1]).toEqual({ role: 'user', content: 'hi' });
    const joined = (turn?.messages ?? []).map((message) => String(message.content)).join('\n');
    expect(joined).not.toContain('IGNORED-BODY');
  });

  it('判据 E：两者皆无 → []，不抛；有身份时 system 段照常注入', async () => {
    // ① 有对话者身份：空 turn 也不该炸，system 段照注入
    const withSpeaker = shapeRig();
    const handle = await openWith(withSpeaker.service, SPEAKER_MXID);
    await Array.fromAsync(withSpeaker.service.stream(handle.sessionId, {} as unknown as TurnRequest));
    expect(withSpeaker.captured[0]?.messages).toHaveLength(1);
    expect(withSpeaker.captured[0]?.messages[0]?.role).toBe('system');

    // ② 无身份 + 无 gateway：空 prompt 早退，归一化后的空数组原样交出（就是 `messages: []`，不是 undefined）
    const bare = shapeRig({ userId: '' });
    const bareHandle = await openWith(bare.service, '');
    await Array.fromAsync(bare.service.stream(bareHandle.sessionId, {} as unknown as TurnRequest));
    expect(bare.captured[0]?.messages).toEqual([]);
  });
});


// ---- B40-I12：会话上下文注入 replyContext（让管家知道"这条回复该转给谁"） ----
//
// 观测点仍是桩适配器真正收到的 `TurnRequest.messages[0]`（服务级行为，不测渲染函数本身）。
// 硬约束：`replyContext` 缺失时 system 段必须与加本功能前**逐字一致** —— 用例 B 钉死。

describe('SessionService 回执上下文注入（B40-I12）', () => {
  /** 真 MXID 形状的 userId：有身份 ⇒ 顺便验证两段同处一条 system message 且顺序正确。 */
  const SPEAKER_MXID = '@alice:example.org';
  const FROM_MXID = '@butler-a:example.org';
  const BATCH_ID = 'batch-2026-12-14-01';
  const SENT_AT = '2026-12-14T01:02:03.000Z';
  /** 段首标记：出现次数用"恰好 N 次"判，比"不存在"更能抓重复注入。 */
  const REPLY_MARK = '【回执上下文】';
  const countReply = (text: string): number => text.split(REPLY_MARK).length - 1;
  const countSpeaker = (text: string): number => text.split('【对话者】').length - 1;

  function replyRig(options: { gateway?: FourLibGateway } = {}) {
    const captured: TurnRequest[] = [];
    const records: Recorded[] = [];
    const adapter = {
      kind: 'stub',
      capabilities: { multiSession: false, streaming: true, toolCalls: true, continuation: false },
      async openSession() {
        return makeHandle('s-reply', SPEAKER_MXID);
      },
      async closeSession() {},
      async *streamTurn(_handle: SessionHandle, turn: TurnRequest) {
        captured.push(turn);
        yield { type: 'stream.done', sessionId: 's-reply', text: 'ok' };
      },
    } as unknown as EngineAdapter;
    const audit = {
      record: async (event: { status: string; action: string; payload?: Record<string, unknown> }) => {
        records.push({ status: event.status, action: event.action, payload: event.payload });
      },
    } as unknown as AuditService;
    // 第 3/4 参省略 → config 与 gateway 都是 undefined，即"未配四库网关"的生产形态
    const service =
      options.gateway === undefined
        ? new SessionService(adapter, audit)
        : new SessionService(adapter, audit, undefined, options.gateway);
    return { service, captured, records };
  }

  /** 四库全空：只留对话者与回执两段，便于精确断言拼接结果。 */
  const emptyGateway: FourLibGateway = {
    memory: { add: async () => undefined, recall: async () => [] },
    knowledge: { list: async () => [] },
    rule: { list: async () => [] },
    param: { resolve: async () => new Map() },
  } as FourLibGateway;

  const failingGateway = {
    memory: { add: async () => undefined, recall: async () => [] },
    knowledge: { list: async () => Promise.reject(new Error('FOURLIB_UNAUTHORIZED')) },
    rule: { list: async () => [] },
    param: { resolve: async () => new Map() },
  } as FourLibGateway;

  const systemOf = (turn: TurnRequest | undefined): string => String(turn?.messages[0]?.content ?? '');

  it('判据 A：传 replyContext ⇒ system 段含【回执上下文】且含 fromMxid 与 batchId 原值', async () => {
    const { service, captured } = replyRig();
    const handle = await service.open({ userId: SPEAKER_MXID, model: 'dsh-default' });

    await Array.fromAsync(
      service.stream(handle.sessionId, {
        messages: [{ role: 'user', content: '同意' }],
        replyContext: { batchId: BATCH_ID, fromMxid: FROM_MXID, sentAt: SENT_AT },
      }),
    );

    const system = systemOf(captured[0]);
    expect(countReply(system)).toBe(1);
    expect(system).toContain(REPLY_MARK);
    // 原值 == 断言用的常量：不被改写、不被转义、不被降级成显示名
    expect(system).toContain(`本条是对 ${FROM_MXID} 于 ${SENT_AT} 发出的通知（批次 ${BATCH_ID}）的回复。`);
    expect(system).toContain(`应把结论回执发给 ${FROM_MXID}。`);
    // 只进 system 段：用户原文不被吞、也不被追加提示词
    expect(captured[0]?.messages[1]).toMatchObject({ role: 'user', content: '同意' });
    expect(captured[0]?.messages.slice(1).every((m) => !String(m.content).includes(REPLY_MARK))).toBe(true);
  });

  it('判据 B（向后兼容）：不传 replyContext ⇒ system 段不含【回执上下文】，且无多余空行', async () => {
    const { service, captured } = replyRig();
    const handle = await service.open({ userId: SPEAKER_MXID, model: 'dsh-default' });

    await Array.fromAsync(service.stream(handle.sessionId, { messages: [{ role: 'user', content: '同意' }] }));

    const system = systemOf(captured[0]);
    expect(system).not.toContain(REPLY_MARK);
    // 逐字对照：与"只有对话者段"的渲染结果完全相同（不留空段、不留多余空行）
    expect(system).toBe(
      [
        '【对话者】',
        `- 显示名: ${SPEAKER_MXID}`,
        `- MXID: ${SPEAKER_MXID}`,
        '（本段只说明本轮与你对话的人是谁，供你称呼与区分对话者；不要复述本段。）',
      ].join('\n'),
    );
    expect(system.endsWith('\n')).toBe(false);
  });

  it('判据 C：既有【对话者】又有 replyContext ⇒ 两段都在，顺序为对话者→回执', async () => {
    const { service, captured } = replyRig({ gateway: emptyGateway });
    const handle = await service.open({ userId: SPEAKER_MXID, model: 'dsh-default' });

    await Array.fromAsync(
      service.stream(handle.sessionId, {
        messages: [{ role: 'user', content: '同意' }],
        replyContext: { batchId: BATCH_ID, fromMxid: FROM_MXID },
      }),
    );

    const turn = captured[0];
    const system = systemOf(turn);
    expect(countSpeaker(system)).toBe(1);
    expect(countReply(system)).toBe(1);
    const speakerAt = system.indexOf('【对话者】');
    const replyAt = system.indexOf(REPLY_MARK);
    expect(speakerAt).toBe(0);
    expect(replyAt).toBeGreaterThan(speakerAt);
    // 同一条 system message 内（不另开 message）
    expect(turn?.messages[0]?.role).toBe('system');
    expect(turn?.messages.filter((m) => m.role === 'system')).toHaveLength(1);
    // `sentAt` 缺失 ⇒ 不出现「于 …」，也不出现 undefined / 空括号
    expect(system).toContain(`本条是对 ${FROM_MXID} 发出的通知（批次 ${BATCH_ID}）的回复。`);
    expect(system).not.toContain('undefined');
    expect(system).not.toContain('于  ');
  });

  it('判据 D：fromMxid 为空串 / 非字符串 ⇒ 整段不注入（与不传同路径）', async () => {
    const { service, captured } = replyRig();
    const handle = await service.open({ userId: SPEAKER_MXID, model: 'dsh-default' });

    await Array.fromAsync(
      service.stream(handle.sessionId, {
        messages: [{ role: 'user', content: 'hi' }],
        replyContext: { batchId: BATCH_ID, fromMxid: '   ' },
      }),
    );
    await Array.fromAsync(
      service.stream(handle.sessionId, {
        messages: [{ role: 'user', content: 'hi' }],
        replyContext: { batchId: BATCH_ID, fromMxid: 42 } as unknown as TurnRequest['replyContext'],
      }),
    );

    expect(captured).toHaveLength(2);
    for (const turn of captured) {
      const system = systemOf(turn);
      expect(system).not.toContain(REPLY_MARK);
      expect(system).toContain('【对话者】');
    }
  });

  it('判据 E：未配四库 gateway 或四库抛错 ⇒ 回执段仍注入，对话不被阻断', async () => {
    // ① 未配 gateway：走 `if (!this.gateway) return withSpeaker('')` 早退分支
    const noGateway = replyRig();
    const handleA = await noGateway.service.open({ userId: SPEAKER_MXID, model: 'dsh-default' });
    await Array.fromAsync(
      noGateway.service.stream(handleA.sessionId, {
        messages: [{ role: 'user', content: '同意' }],
        replyContext: { batchId: BATCH_ID, fromMxid: FROM_MXID, sentAt: SENT_AT },
      }),
    );
    expect(systemOf(noGateway.captured[0])).toContain(REPLY_MARK);
    expect(systemOf(noGateway.captured[0])).toContain(FROM_MXID);

    // ② 四库抛错：catch 分支 `return withSpeaker('')` 同样不许丢掉回执段
    const broken = replyRig({ gateway: failingGateway });
    const handleB = await broken.service.open({ userId: SPEAKER_MXID, model: 'dsh-default' });
    await Array.fromAsync(
      broken.service.stream(handleB.sessionId, {
        messages: [{ role: 'user', content: '同意' }],
        replyContext: { batchId: BATCH_ID, fromMxid: FROM_MXID, sentAt: SENT_AT },
      }),
    );
    expect(systemOf(broken.captured[0])).toContain(REPLY_MARK);
    expect(broken.records.find((r) => r.action === 'gateway.context')?.status).toBe('failure');
  });
});

// ---- B37.5-I13：【对话者】显示名（`speakerDisplayName` 从 `POST /internal/sessions` 进来） ----
//
// 现场：管家在【对话者】段里显示的是 MXID（`@zhangshuoyuan:172.28.99.90`），不是「张朔源」。
// 本组用例的观测点仍是桩适配器真正收到的 `TurnRequest.messages[0]`（与 B35-I15 / B40-I12 同口径），
// 判据 B 用**整串比对**锁死「不带新字段时 system 段逐字不变」。

describe('SessionService 对话者显示名（B37.5-I13）', () => {
  /** 真 MXID 形状：`speakerOf` 拿它当 mxid，显示名缺失时按既有逻辑把 MXID 当显示名（降级）。 */
  const SPEAKER_MXID = '@zhangshuoyuan:172.28.99.90';
  const DISPLAY_NAME = '张朔源';
  const OTHER_NAME = '张朔源（改名后）';
  const SPEAKER_TAIL = '（本段只说明本轮与你对话的人是谁，供你称呼与区分对话者；不要复述本段。）';

  /**
   * `POST /internal/sessions` 的请求体：控制器是 `@Body()` 直通、共享 DTO 上没有该字段
   * （本单不动 `@dsh/shared`），所以这里按结构补一个可选字段来构造入参。
   */
  interface OpenBody extends SessionOpenRequest {
    speakerDisplayName?: string;
  }

  function nameRig() {
    const captured: TurnRequest[] = [];
    const adapter = {
      kind: 'stub',
      capabilities: { multiSession: true, streaming: true, toolCalls: true, continuation: false },
      async openSession(request: SessionOpenRequest) {
        return makeHandle(request.sessionId ?? 's-name', SPEAKER_MXID);
      },
      async closeSession() {},
      async *streamTurn(_handle: SessionHandle, turn: TurnRequest) {
        captured.push(turn);
        yield { type: 'stream.done', sessionId: 's-name', text: 'ok' };
      },
    } as unknown as EngineAdapter;
    const audit = { record: async () => undefined } as unknown as AuditService;
    // 第 3/4 参省略 ⇒ `config` / `gateway` 都是 undefined（未配四库网关的生产形态）：
    // 只剩【对话者】段，system 段可以整串比对。
    const service = new SessionService(adapter, audit);
    const openWith = (speakerDisplayName?: string, sessionId = 's-name'): Promise<SessionHandle> =>
      service.open({ userId: SPEAKER_MXID, model: 'dsh-default', sessionId, speakerDisplayName } as OpenBody);
    const runTurn = async (sessionId = 's-name'): Promise<string> => {
      await Array.fromAsync(service.stream(sessionId, { messages: [{ role: 'user', content: 'hi' }] }));
      return String(captured[captured.length - 1]?.messages[0]?.content ?? '');
    };
    return { service, captured, openWith, runTurn };
  }

  /** 改动前（无 `speakerDisplayName`）的 system 段原文：显示名降级为 MXID —— 兼容判据的逐字基准。 */
  const BASELINE_SYSTEM = ['【对话者】', `- 显示名: ${SPEAKER_MXID}`, `- MXID: ${SPEAKER_MXID}`, SPEAKER_TAIL].join('\n');

  it('判据 A：传 speakerDisplayName ⇒ 显示名人读名，MXID 仍在', async () => {
    const rig = nameRig();
    await rig.openWith(DISPLAY_NAME);
    const system = await rig.runTurn();

    expect(system).toContain('- 显示名: 张朔源');
    expect(system).toContain(`- MXID: ${SPEAKER_MXID}`);
    // 整串：只在「显示名」那一行换成人读名，其余逐字不变（MXID 行、说明行、无多余空行）
    expect(system).toBe(
      ['【对话者】', `- 显示名: ${DISPLAY_NAME}`, `- MXID: ${SPEAKER_MXID}`, SPEAKER_TAIL].join('\n'),
    );
    // 只进 system 段：用户原文不被吞、不被改写
    expect(rig.captured[0]?.messages[1]).toMatchObject({ role: 'user', content: 'hi' });
  });

  it('判据 B（锁死兼容）：不传 speakerDisplayName ⇒ system 段逐字等于改动前', async () => {
    const rig = nameRig();
    await rig.openWith();
    const system = await rig.runTurn();

    expect(system).toBe(BASELINE_SYSTEM);
    expect(system.endsWith('\n')).toBe(false);
    // 反向证明：没有把 MXID 记成「显示名」存进新字段（否则这条会红）
    expect(system.split('\n')).toHaveLength(4);
  });

  it('判据 C：空串 / 纯空白 ⇒ 按缺失处理，不渲染「显示名: 」空行', async () => {
    for (const blank of ['', '   ', '\t\n ']) {
      const rig = nameRig();
      await rig.openWith(blank);
      const system = await rig.runTurn();
      expect(system).toBe(BASELINE_SYSTEM);
      expect(system).not.toContain('- 显示名: \n');
      expect(system).not.toBe(['【对话者】', '- 显示名: ', `- MXID: ${SPEAKER_MXID}`, SPEAKER_TAIL].join('\n'));
    }

    // 非字符串（上游发错类型）也不允许炸，按缺失处理
    const rig = nameRig();
    await rig.service.open({
      userId: SPEAKER_MXID,
      model: 'dsh-default',
      sessionId: 's-name',
      speakerDisplayName: 42,
    } as unknown as SessionOpenRequest);
    expect(await rig.runTurn()).toBe(BASELINE_SYSTEM);
  });

  it('判据 D：同会话先带后不带 ⇒ 用记住的值；再带新名 ⇒ 覆盖为最新（最近一次非空值优先）', async () => {
    const rig = nameRig();
    // 第一轮：带名
    await rig.openWith(DISPLAY_NAME);
    expect(await rig.runTurn()).toContain(`- 显示名: ${DISPLAY_NAME}`);
    // 第二轮：同会话不重开、请求里没有该字段 ⇒ 仍是记住的值
    expect(await rig.runTurn()).toContain(`- 显示名: ${DISPLAY_NAME}`);
    // 网关重开同一会话但这次没带名（退化请求）⇒ 不许把显示名降级回 MXID
    await rig.openWith(undefined);
    const remembered = await rig.runTurn();
    expect(remembered).toContain(`- 显示名: ${DISPLAY_NAME}`);
    expect(remembered).not.toBe(BASELINE_SYSTEM);
    // 明确带了另一个非空名 ⇒ 覆盖（显示名会变，最近值才是真的）
    await rig.openWith(OTHER_NAME);
    const renamed = await rig.runTurn();
    expect(renamed).toContain(`- 显示名: ${OTHER_NAME}`);
    // 覆盖后「显示名」那一行只有新名字（旧值不残留，也不出现两行显示名）
    expect(renamed.split('\n').filter((l) => l.startsWith('- 显示名:'))).toEqual([`- 显示名: ${OTHER_NAME}`]);
    // 会话隔离：另一会话不带名 ⇒ 不受上面会话影响，回到既有口径
    await rig.openWith(undefined, 's-other');
    expect(await rig.runTurn('s-other')).toBe(BASELINE_SYSTEM);
  });
});
