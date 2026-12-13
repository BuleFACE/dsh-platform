import { describe, expect, it } from 'vitest';
import { EngineError, type EngineAdapter, type EngineEvent, type SessionHandle, type TurnRequest } from '@dsh/shared';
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
//
// 注意 **必须真消费**：`stream()` 是 async generator，只调它不推进 `next()` 时一行代码都不会跑，
// 那种写法下「并发 ≤ 1」恒真（假绿）。这里用 `collect()`（内部 `for await`，调用即开始推进）：
// 两个消费者各自推进，第一轮被桩挂住、第二轮才开始 == 判据要证的真实并发。
//
// 改造前这组必红：`stream()` 入口没有任何闸，第二轮消费者一推进就并行调进 adapter。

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

/**
 * 真消费者：内部 `for await` 一启动就推进到首个事件（`stream()` 自身不推进会假绿）。
 * 返回完成 Promise；轮次抛错时原样上抛。
 */
async function collect(iterable: AsyncIterable<EngineEvent>, into: EngineEvent[]): Promise<void> {
  for await (const event of iterable) into.push(event);
}

interface AuditQueryCall {
  action?: string;
  sessionId?: string;
  pageSize?: number;
}

function gateRig(
  options: {
    max?: number;
    defaultRetryAfterMs?: number;
    latencies?: number[];
    /** true 时 `query` 挂起，等 `resolveNextQuery()` 手动放行 —— 用来命中 async 取闸的竞态窗口。 */
    queryGate?: boolean;
  } = {},
) {
  const gated = gatedAdapter();
  const records: Recorded[] = [];
  const queries: AuditQueryCall[] = [];
  /** 每个挂起的 `audit.query` 一个 resolver（按调用顺序），供 `resolveNextQuery()` 逐个放行。 */
  const queryResolvers: Array<() => void> = [];
  const audit = {
    record: async (event: { status: string; action: string; payload?: Record<string, unknown> }) => {
      records.push({ status: event.status, action: event.action, payload: event.payload });
    },
    /** 只回本会话最近 N 条 `session.turn`（PG 侧按 ts DESC），供 `retryAfterMs` 依据用。 */
    query: (q: AuditQueryCall) => {
      queries.push(q);
      const all = options.latencies ?? [];
      const items = all.slice(0, q.pageSize ?? 20).map((latencyMs, index) => ({
        id: `audit-${index}`,
        ts: `2026-12-13T00:00:0${index}.000Z`,
        actor: 'u1',
        scope: 'user',
        action: 'session.turn',
        status: 'success',
        sessionId: q.sessionId,
        latencyMs,
      }));
      const page = { items, total: items.length, page: 1, pageSize: q.pageSize ?? 20 };
      if (!options.queryGate) return page;
      return new Promise<typeof page>((resolve) => queryResolvers.push(() => resolve(page)));
    },
  } as unknown as AuditService;
  const turnQueue: Record<string, number> = {};
  if (options.max !== undefined) turnQueue.max = options.max;
  if (options.defaultRetryAfterMs !== undefined) turnQueue.defaultRetryAfterMs = options.defaultRetryAfterMs;
  const config =
    Object.keys(turnQueue).length === 0
      ? undefined
      : ({ session: { turnQueue } } as unknown as PlatformConfig);
  const service = new SessionService(gated.adapter, audit, config);
  return {
    service,
    records,
    queries,
    /** 还没被放行的 `audit.query` 个数（>0 说明有轮次停在 `await retryAfterMsOf` 上）。 */
    pendingQueries: (): number => queryResolvers.length,
    /** 放行最早一个挂起的 `audit.query`。 */
    resolveNextQuery: (): void => {
      queryResolvers.shift()?.();
    },
    ...gated,
  };
}

/** 停用智能体的续接桩：`resumeSession` 在 agent 闸处 409 `AGENT_NOT_ACTIVE`（本次未改该路径）。 */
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

/** 收一轮的忙拒绝：返回 { error, events }（错误由调用方断言）。 */
async function collectExpectingError(
  iterable: AsyncIterable<EngineEvent>,
): Promise<{ error: unknown; events: EngineEvent[] }> {
  const events: EngineEvent[] = [];
  try {
    await collect(iterable, events);
    return { error: undefined, events };
  } catch (error) {
    return { error, events };
  }
}

describe('SessionService 同会话串行闸（B37-I04）', () => {
  it('判据 1/4/7：两个真消费者（各自 for await）并发推进时 streamTurn 同时仅 1 轮、FIFO 执行、两条审计 success 且第二轮标 queued', async () => {
    const rig = gateRig();
    const handle = await rig.service.open({ userId: 'u1', model: 'dsh-default' });

    // 消费者 A：`for await` 一启动就推进到首个事件（桩适配器在此挂住）
    const firstEvents: EngineEvent[] = [];
    const firstRun = collect(rig.service.stream(handle.sessionId, turnOf('turn-1')), firstEvents);
    await flush();
    expect(rig.entered()).toEqual(['turn-1']);

    // 消费者 B：同时推进。有闸时它只能排队，没有闸时它会并行进 adapter。
    const secondEvents: EngineEvent[] = [];
    const secondRun = collect(rig.service.stream(handle.sessionId, turnOf('turn-2')), secondEvents);
    await flush();
    // 判据 1 的核心断言：改造前这里是 2（两轮并行进了 adapter）
    expect(rig.maxActive()).toBe(1);
    expect(rig.entered()).toEqual(['turn-1']);

    rig.release();
    await firstRun;
    await flush();
    expect(rig.entered()).toEqual(['turn-1', 'turn-2']);

    rig.release();
    await secondRun;
    expect(firstEvents.map((event) => event.type)).toEqual(['stream.delta', 'stream.done']);
    expect(secondEvents.map((event) => event.type)).toEqual(['stream.delta', 'stream.done']);

    const turns = rig.records.filter((r) => r.action === 'session.turn');
    expect(turns.map((r) => r.status)).toEqual(['success', 'success']);
    expect(turns[0]?.payload?.queued).toBe(false);
    expect(turns[1]?.payload?.queued).toBe(true);
    expect(typeof turns[1]?.payload?.queueWaitMs).toBe('number');
    expect(Number(turns[1]?.payload?.queueWaitMs)).toBeGreaterThanOrEqual(0);
    expect(rig.maxActive()).toBe(1);
  });

  it('判据 1a：同一 tick 内并发发起两轮（真并发起点）→ 仍只有 1 轮进 adapter', async () => {
    const rig = gateRig();
    const handle = await rig.service.open({ userId: 'u1', model: 'dsh-default' });

    // 两次发起之间**没有** await：第一条还没跑起来，第二条就已经在入口排队 —— 真正的同刻并发。
    // 取闸前置位（首个 await 之前）若被挪到 await 之后，这里会两条都通过检查、双双进 adapter。
    const firstRun = collect(rig.service.stream(handle.sessionId, turnOf('turn-1')), []);
    const secondRun = collect(rig.service.stream(handle.sessionId, turnOf('turn-2')), []);
    await flush();
    expect(rig.maxActive()).toBe(1);
    expect(rig.entered()).toEqual(['turn-1']);

    rig.release();
    await firstRun;
    await flush();
    expect(rig.entered()).toEqual(['turn-1', 'turn-2']);
    rig.release();
    await secondRun;
    expect(rig.maxActive()).toBe(1);
  });

  // async 取闸的竞态窗口：`acquireTurn` 的「队列满」支路要 `await retryAfterMsOf(...)`（查审计），
  // 这段时间闸可能已被移交或彻底释放。下面两条用例把它钉住 —— 它们只在 `query` 可挂起时才有意义。
  it('判据 1b：await 审计期间闸被移交（队列空出 1 位）→ 恢复的两个调用者恰好一个入队、一个 409', async () => {
    const rig = gateRig({ max: 1, queryGate: true, latencies: [3_000] });
    const handle = await rig.service.open({ userId: 'u1', model: 'dsh-default' });

    const firstEvents: EngineEvent[] = [];
    const firstRun = collect(rig.service.stream(handle.sessionId, turnOf('turn-1')), firstEvents);
    await flush();
    expect(rig.entered()).toEqual(['turn-1']);

    // 占满唯一的排队位
    const secondEvents: EngineEvent[] = [];
    const secondRun = collect(rig.service.stream(handle.sessionId, turnOf('turn-2')), secondEvents);
    await flush();
    expect(rig.entered()).toEqual(['turn-1']);

    // 第三、第四个都进「队列满」支路，且都停在 `await audit.query` 上。
    // `settled` 记「判决已落定」的顺序：入队者不会落定（它还要等闸），被拒者立刻落定。
    const settled: string[] = [];
    const thirdRun = collectExpectingError(rig.service.stream(handle.sessionId, turnOf('turn-3'))).then(
      (result) => {
        settled.push('turn-3');
        return result;
      },
    );
    const fourthRun = collectExpectingError(rig.service.stream(handle.sessionId, turnOf('turn-4'))).then(
      (result) => {
        settled.push('turn-4');
        return result;
      },
    );
    await flush();
    expect(rig.pendingQueries()).toBe(2);
    expect(rig.entered()).toEqual(['turn-1']);
    expect(rig.maxActive()).toBe(1);

    // 放行第一轮 → 闸直接移交给第二轮（排队位空出），两个判决仍挂在 await 上
    rig.release();
    await firstRun;
    await flush();
    expect(rig.entered()).toEqual(['turn-1', 'turn-2']);
    expect(rig.maxActive()).toBe(1);

    // 逐个恢复：第一个按**最新**状态入队（不落定、不进 adapter），第二个按最新状态 409
    rig.resolveNextQuery();
    await flush();
    expect(settled).toEqual([]);
    expect(rig.pendingQueries()).toBe(1);
    expect(rig.entered()).toEqual(['turn-1', 'turn-2']);
    expect(rig.maxActive()).toBe(1);

    rig.resolveNextQuery();
    await flush();
    expect(settled).toEqual(['turn-4']);
    const fourth = await fourthRun;
    expect(fourth.events).toEqual([]);
    expect(fourth.error).toMatchObject({ status: 409, code: 'SESSION_BUSY' });
    expect((fourth.error as SessionRegistryError).retryAfterMs).toBe(3_000);
    expect(rig.entered()).toEqual(['turn-1', 'turn-2']);
    expect(rig.maxActive()).toBe(1);

    // 放行第二轮 → 入队的那一个拿到闸并正常跑完
    rig.release();
    await secondRun;
    await flush();
    expect(rig.entered()).toEqual(['turn-1', 'turn-2', 'turn-3']);
    expect(rig.maxActive()).toBe(1);
    rig.release();
    const third = await thirdRun;
    expect(third.error).toBeUndefined();
    expect(third.events.map((event) => event.type)).toEqual(['stream.delta', 'stream.done']);
    expect(rig.maxActive()).toBe(1);
  });

  it('判据 1c：await 审计期间闸被彻底释放（表项已删）→ 恢复的调用者直接拿闸，不得回 409', async () => {
    const rig = gateRig({ max: 1, queryGate: true, latencies: [3_000] });
    const handle = await rig.service.open({ userId: 'u1', model: 'dsh-default' });

    const firstRun = collect(rig.service.stream(handle.sessionId, turnOf('turn-1')), []);
    await flush();
    const secondRun = collect(rig.service.stream(handle.sessionId, turnOf('turn-2')), []);
    await flush();
    const thirdRun = collectExpectingError(rig.service.stream(handle.sessionId, turnOf('turn-3')));
    await flush();
    expect(rig.pendingQueries()).toBe(1);

    // 把前两轮都跑完：闸移交 → 跑完 → 无等待者 → 置空并 `turnGates.delete`
    rig.release();
    await firstRun;
    await flush();
    rig.release();
    await secondRun;
    await flush();
    expect(rig.entered()).toEqual(['turn-1', 'turn-2']);

    // 此刻才恢复第三轮：闸已不存在 ⇒ 必须直接拿到闸（新表项），不能按"忙"回 409
    rig.resolveNextQuery();
    await flush();
    expect(rig.entered()).toEqual(['turn-1', 'turn-2', 'turn-3']);
    expect(rig.maxActive()).toBe(1);

    rig.release();
    const third = await thirdRun;
    expect(third.error).toBeUndefined();
    expect(third.events.map((event) => event.type)).toEqual(['stream.delta', 'stream.done']);
    const turns = rig.records.filter((r) => r.action === 'session.turn');
    expect(turns[turns.length - 1]?.payload?.queued).toBe(false);
  });

  it('判据 2：队列上限（session.turnQueue.max=1）满 → 新轮立刻 409 SESSION_BUSY + 正数 retryAfterMs，不进 adapter', async () => {
    const rig = gateRig({ max: 1 });
    const handle = await rig.service.open({ userId: 'u1', model: 'dsh-default' });

    const firstRun = collect(rig.service.stream(handle.sessionId, turnOf('turn-1')), []);
    await flush();
    const secondRun = collect(rig.service.stream(handle.sessionId, turnOf('turn-2')), []);
    await flush();
    expect(rig.entered()).toEqual(['turn-1']);

    // 第三个消费者：队列只有 1 个位 → 立刻被拒（改造前它会并行进 adapter，没有 409）
    const third = await collectExpectingError(rig.service.stream(handle.sessionId, turnOf('turn-3')));
    expect(third.events).toEqual([]);
    expect(third.error).toMatchObject({ status: 409, code: 'SESSION_BUSY' });
    const retryAfterMs = (third.error as SessionRegistryError).retryAfterMs;
    expect(typeof retryAfterMs).toBe('number');
    expect(Number(retryAfterMs)).toBeGreaterThan(0);
    expect(Number(retryAfterMs)).toBeLessThanOrEqual(30_000);
    expect(rig.entered()).toEqual(['turn-1']);

    rig.release();
    await firstRun;
    await flush();
    rig.release();
    await secondRun;
  });

  it('判据 3a/3b：SESSION_BUSY 带 retryAfterMs，AGENT_NOT_ACTIVE 仍 409、code 不同且不带 retryAfterMs', async () => {
    const rig = gateRig({ max: 0 });
    const handle = await rig.service.open({ userId: 'u1', model: 'dsh-default' });
    const firstRun = collect(rig.service.stream(handle.sessionId, turnOf('turn-1')), []);
    await flush();

    const busy = await collectExpectingError(rig.service.stream(handle.sessionId, turnOf('turn-2')));
    expect(busy.error).toMatchObject({ status: 409, code: 'SESSION_BUSY' });
    expect((busy.error as SessionRegistryError).retryAfterMs).toBeGreaterThan(0);

    // 另一条 409 路径（resumeSession 的智能体闸）：本次**只加断言、未改该路径**
    let agentError: unknown;
    try {
      await suspendedAgentService().resumeSession('s-agent');
    } catch (error) {
      agentError = error;
    }
    expect(agentError).toMatchObject({ status: 409, code: 'AGENT_NOT_ACTIVE' });
    expect((agentError as SessionRegistryError).retryAfterMs).toBeUndefined();
    expect((busy.error as SessionRegistryError).code).not.toBe((agentError as SessionRegistryError).code);

    rig.release();
    await firstRun;
  });

  it('判据 3c：retryAfterMs 取本会话近 5 条 session.turn 审计 latencyMs 的中位数；无历史回落配置缺省值', async () => {
    // 五条历史 [900, 10000, 2000, 6000, 1200] 排序后中位数 = 2000
    const rig = gateRig({ max: 0, latencies: [900, 10_000, 2_000, 6_000, 1_200] });
    const handle = await rig.service.open({ userId: 'u1', model: 'dsh-default' });
    const firstRun = collect(rig.service.stream(handle.sessionId, turnOf('turn-1')), []);
    await flush();

    const busy = await collectExpectingError(rig.service.stream(handle.sessionId, turnOf('turn-2')));
    expect(busy.error).toMatchObject({ status: 409, code: 'SESSION_BUSY' });
    expect((busy.error as SessionRegistryError).retryAfterMs).toBe(2_000);
    expect(rig.queries[0]).toMatchObject({ action: 'session.turn', sessionId: handle.sessionId, pageSize: 5 });

    rig.release();
    await firstRun;

    // 无历史数据（审计没开 / 新会话）→ 配置缺省值，**不是实测**
    const noHistory = gateRig({ max: 0, defaultRetryAfterMs: 700 });
    const handle2 = await noHistory.service.open({ userId: 'u1', model: 'dsh-default' });
    const firstRun2 = collect(noHistory.service.stream(handle2.sessionId, turnOf('turn-1')), []);
    await flush();
    const busy2 = await collectExpectingError(noHistory.service.stream(handle2.sessionId, turnOf('turn-2')));
    expect((busy2.error as SessionRegistryError).retryAfterMs).toBe(700);
    noHistory.release();
    await firstRun2;
  });

  it('判据 5a：第一轮抛错后闸必须释放（finally），排队中的第二轮照常执行完', async () => {
    const rig = gateRig();
    const handle = await rig.service.open({ userId: 'u1', model: 'dsh-default' });

    const firstRun = collect(rig.service.stream(handle.sessionId, turnOf('turn-1')), []);
    await flush();
    const secondEvents: EngineEvent[] = [];
    const secondRun = collect(rig.service.stream(handle.sessionId, turnOf('turn-2')), secondEvents);
    await flush();
    expect(rig.entered()).toEqual(['turn-1']);

    rig.releaseWithError(new EngineError('ENGINE_UNAVAILABLE', '引擎桥返回 HTTP 500', true));
    await expect(firstRun).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    await flush();
    // 闸真放了：第二轮才会真正下发
    expect(rig.entered()).toEqual(['turn-1', 'turn-2']);

    rig.release();
    await secondRun;
    expect(secondEvents.map((event) => event.type)).toEqual(['stream.delta', 'stream.done']);
    const turns = rig.records.filter((r) => r.action === 'session.turn');
    expect(turns.map((r) => r.status)).toEqual(['failure', 'success']);
    expect(turns[1]?.payload?.queued).toBe(true);
  });

  it('判据 5b：第一轮被客户端中断（abort）后闸必须释放，排队中的第二轮照常执行完', async () => {
    const rig = gateRig();
    const handle = await rig.service.open({ userId: 'u1', model: 'dsh-default' });
    const controller = new AbortController();

    const firstRun = collect(
      rig.service.stream(handle.sessionId, turnOf('turn-1'), controller.signal),
      [],
    );
    await flush();
    const secondEvents: EngineEvent[] = [];
    const secondRun = collect(rig.service.stream(handle.sessionId, turnOf('turn-2')), secondEvents);
    await flush();
    expect(rig.entered()).toEqual(['turn-1']);

    controller.abort();
    await expect(firstRun).rejects.toMatchObject({ code: 'CLIENT_ABORTED' });
    await flush();
    expect(rig.entered()).toEqual(['turn-1', 'turn-2']);

    rig.release();
    await secondRun;
    expect(secondEvents.map((event) => event.type)).toEqual(['stream.delta', 'stream.done']);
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
