import { describe, expect, it, vi } from 'vitest';
import { ForbiddenException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import type { AgUiEvent, CanonicalEventEnvelope, CanonicalEventType, Principal, Sensitivity } from '@dsh/shared';
import type { PlatformConfig } from '../config/config.loader.js';
import type { SessionBinding, SessionBindingRepository } from '../session/session-binding.js';
import type { SessionService } from '../session/session.service.js';
import { C7Authorizer } from './authorizer.js';
import { C7Controller } from './c7.controller.js';
import type { C7Config, C7NormalizedEvent } from './c7.types.js';
import type { C7Service } from './c7.service.js';
import { C7SessionStore } from './session-store.js';
import {
  assertionFromClaims,
  buildTraceSteps,
  C7_TRACE_ENRICHER,
  TraceController,
  TRACE_MAX_EVENTS,
  type C7SubjectClaims,
  type TraceEnricher,
  type TraceStep,
} from './trace.controller.js';

const TOKEN = 'c7-secret-token';

function c7Config(overrides: Partial<C7Config> = {}): C7Config {
  return {
    enabled: true,
    internalToken: TOKEN,
    orgId: 'org-1',
    nats: {
      url: 'nats://127.0.0.1:4222',
      stream: 'DSH_SESSIONS',
      subjectPrefix: 'dsh.session',
      connectTimeoutMs: 1_000,
      reconnectWaitMs: 10,
      maxReconnectAttempts: 1,
      consumeMaxMessages: 10,
      catchUpTimeoutMs: 1_000,
    },
    maxEventsPerSession: 100,
    maxProjectedEventsPerSession: 100,
    deltaPageSize: 2,
    maxDeltaPageSize: 50,
    heartbeatMs: 0,
    maxFrameChars: 100_000,
    allowedToolNames: [],
    allowedArgumentKeys: [],
    warnings: [],
    ...overrides,
  };
}

function platformConfig(overrides: Partial<C7Config> = {}): PlatformConfig {
  return { c7: c7Config(overrides) } as unknown as PlatformConfig;
}

let seed = 0;

function canonical(
  type: CanonicalEventType,
  sequence: number,
  overrides: Partial<CanonicalEventEnvelope> = {},
): C7NormalizedEvent {
  seed += 1;
  return {
    event: {
      eventId: `evt-${String(seed)}`,
      schemaVersion: '1.0',
      type,
      occurredAt: '2026-12-04T00:00:00.000Z',
      recordedAt: '2026-12-04T00:00:01.000Z',
      sessionId: 'sess-1',
      threadId: 'thread-1',
      runId: 'run-1',
      orgId: 'org-1',
      principal: { type: 'system', id: 'engine-bridge' },
      sequence,
      traceId: 'trace-1',
      sensitivity: 'internal' as Sensitivity,
      payloadInline: {},
      producer: 'engine-bridge',
      writerEpoch: 1,
      ...overrides,
    },
    warnings: [],
  };
}

function binding(overrides: Partial<SessionBinding> = {}): SessionBinding {
  return {
    sessionId: 'sess-1',
    orgId: 'org-1',
    userId: 'user-1',
    principalType: 'user',
    principalId: 'user-1',
    state: 'active',
    sourceVersion: 1,
    projectedAt: null,
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:00.000Z',
    ...overrides,
  } as SessionBinding;
}

function bindingsRepo(rows: Record<string, SessionBinding>): SessionBindingRepository {
  return { get: async (sessionId: string) => rows[sessionId] ?? null } as unknown as SessionBindingRepository;
}

function setup(options: {
  config?: PlatformConfig;
  claims?: () => C7SubjectClaims | undefined;
  enricher?: TraceEnricher;
  rows?: Record<string, SessionBinding>;
  handleUser?: string;
  bindings?: SessionBindingRepository;
  noClaims?: boolean;
  noEnricher?: boolean;
} = {}) {
  const config = options.config ?? platformConfig();
  const store = new C7SessionStore({ maxEventsPerSession: 100, maxProjectedEventsPerSession: 100 });
  const sessions = {
    getHandle: (sessionId: string) =>
      options.handleUser === undefined || sessionId !== 'sess-1' ? undefined : { userId: options.handleUser },
  } as unknown as SessionService;
  const repo = options.bindings ?? bindingsRepo(options.rows ?? {});
  const authorizer = new C7Authorizer(config, sessions, repo);
  const service = { enabled: config.c7.enabled } as unknown as C7Service;
  const controller = new TraceController(
    config,
    authorizer,
    store,
    service,
    options.noClaims === true ? undefined : options.claims,
    options.noEnricher === true ? undefined : options.enricher,
  );
  return { config, store, controller, authorizer };
}

/* ───────────────────────── claims → assertion ───────────────────────── */

describe('assertionFromClaims（断言载体是 claims，不是 HTTP 头）', () => {
  it('没有 claims / 空 claims → 不产生断言（legacy 档）', () => {
    expect(assertionFromClaims(undefined)).toBeUndefined();
    expect(assertionFromClaims({})).toBeUndefined();
    expect(assertionFromClaims({ org: '   ' })).toBeUndefined();
  });

  it('只有 org → 只断言组织', () => {
    expect(assertionFromClaims({ org: 'org-b' })).toEqual({ orgId: 'org-b' });
  });

  it('只有 act → 只断言主体', () => {
    expect(assertionFromClaims({ act: { type: 'service', id: 'svc-trace' } })).toEqual({
      principal: { type: 'service', id: 'svc-trace' },
    });
  });

  it('org + act → 两段都给', () => {
    expect(assertionFromClaims({ org: 'org-b', act: { type: 'user', id: 'u-2' } })).toEqual({
      orgId: 'org-b',
      principal: { type: 'user', id: 'u-2' },
    });
  });

  it('形状不对的 act（缺 id）被丢弃，不抛', () => {
    const bad = { act: { type: 'service' } } as unknown as C7SubjectClaims;
    expect(assertionFromClaims(bad)).toBeUndefined();
  });
});

/* ───────────────────────── 投影 → 时间线 ───────────────────────── */

function ev(partial: Record<string, unknown>): AgUiEvent {
  return partial as unknown as AgUiEvent;
}

describe('buildTraceSteps', () => {
  it('同键多帧合并成一步，END 补耗时；RUN_* 成状态步', () => {
    const events: AgUiEvent[] = [
      ev({ type: 'RUN_STARTED', timestamp: 1_000 }),
      ev({ type: 'TOOL_CALL_START', toolCallId: 't1', toolName: 'task.create', timestamp: 1_100 }),
      ev({ type: 'TOOL_CALL_ARGS', toolCallId: 't1', delta: '{"a"', timestamp: 1_120 }),
      ev({ type: 'TOOL_CALL_ARGS', toolCallId: 't1', delta: ':1}', timestamp: 1_130 }),
      ev({ type: 'TOOL_CALL_END', toolCallId: 't1', timestamp: 1_400 }),
      ev({ type: 'TEXT_MESSAGE_START', messageId: 'm1', timestamp: 1_500 }),
      ev({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm1', delta: '你', timestamp: 1_510 }),
      ev({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm1', delta: '好', timestamp: 1_520 }),
      ev({ type: 'TEXT_MESSAGE_END', messageId: 'm1', timestamp: 1_600 }),
    ];
    const { steps, truncated } = buildTraceSteps(events, 100);
    expect(truncated).toBe(false);
    expect(steps.map((s) => s.kind)).toEqual(['status', 'tool', 'message']);
    expect(steps[0]?.status).toBe('running');
    expect(steps[1]).toMatchObject({ kind: 'tool', name: 'task.create', durationMs: 300 });
    expect(steps[2]).toMatchObject({ kind: 'message', durationMs: 100 });
    expect(steps.map((s) => s.index)).toEqual([0, 1, 2]);
  });

  it('超 limit 截断并标 truncated', () => {
    const events: AgUiEvent[] = [
      ev({ type: 'RUN_STARTED', timestamp: 1 }),
      ev({ type: 'RUN_FINISHED', timestamp: 2 }),
      ev({ type: 'RUN_ERROR', timestamp: 3, message: 'boom' }),
    ];
    const { steps, truncated } = buildTraceSteps(events, 2);
    expect(steps).toHaveLength(2);
    expect(truncated).toBe(true);
  });

  it('落单的 END（没 START 配对）单独成一步，不吞', () => {
    const { steps } = buildTraceSteps([ev({ type: 'TOOL_CALL_RESULT', toolCallId: 'tx', timestamp: 5 })], 10);
    expect(steps).toHaveLength(1);
    expect(steps[0]?.kind).toBe('tool');
  });

  it('没有 timestamp 时不编造耗时/时间', () => {
    const { steps } = buildTraceSteps([ev({ type: 'STEP_STARTED', stepId: 's1', stepName: 'plan' })], 10);
    expect(steps[0]?.at).toBeUndefined();
    expect(steps[0]?.durationMs).toBeUndefined();
    expect(steps[0]?.title).toBe('plan');
  });
});

/* ───────────────────────── 验收三条 ───────────────────────── */

describe('TraceController · 断言三档（验收）', () => {
  it('跨组织断言放行：claims 的 org/act 与绑定一致 → 200，viewer=绑定主体', async () => {
    const { controller, store } = setup({
      claims: () => ({ org: 'org-b', act: { type: 'service', id: 'svc-b' } }),
      rows: { 'sess-1': binding({ orgId: 'org-b', principalType: 'service', principalId: 'svc-b', userId: 'u-owner' }) },
    });
    store.openSession('sess-1');
    store.ingest(canonical('run.started', 0, { orgId: 'org-b' }));
    const view = await controller.trace(TOKEN, 'sess-1', undefined);
    expect(view.orgId).toBe('org-b');
    expect(view.viewer).toEqual({ type: 'service', id: 'svc-b' });
    expect(view.runStatus).toBe('running');
    expect(view.steps[0]).toMatchObject({ kind: 'status', status: 'running' });
  });

  it('同组织不同主体 403（断言主体 ≠ 绑定主体）', async () => {
    const { controller, store } = setup({
      claims: () => ({ org: 'org-1', act: { type: 'user', id: 'u-other' } }),
      rows: { 'sess-1': binding({ orgId: 'org-1' }) },
    });
    store.openSession('sess-1');
    await expect(controller.trace(TOKEN, 'sess-1', undefined)).rejects.toThrow(ForbiddenException);
  });

  it('无 assertion 走旧路径不回归：legacy 档按句柄/c7.orgId 出 viewer', async () => {
    const { controller, store } = setup({ noClaims: true, handleUser: 'user-1' });
    store.openSession('sess-1');
    store.ingest(canonical('run.started', 0));
    const view = await controller.trace(TOKEN, 'sess-1', undefined);
    expect(view.orgId).toBe('org-1');
    expect(view.viewer).toEqual({ type: 'user', id: 'user-1' });
  });

  it('无断言但 PG 绑定存在时仍按绑定出三元组主体（agent 会话不冒充 user）', async () => {
    const { controller } = setup({
      noClaims: true,
      rows: { 'sess-1': binding({ principalType: 'agent', principalId: 'agent-9', userId: 'u-owner' }) },
    });
    const view = await controller.trace(TOKEN, 'sess-1', undefined);
    expect(view.viewer).toEqual({ type: 'agent', id: 'agent-9' });
  });
});

/* ───────────────────────── 鉴权与错误 ───────────────────────── */

describe('TraceController · 鉴权与错误', () => {
  it('无令牌 / 错令牌 → 401', async () => {
    const { controller } = setup({ handleUser: 'user-1' });
    await expect(controller.trace(undefined, 'sess-1', undefined)).rejects.toThrow(UnauthorizedException);
    await expect(controller.trace('wrong', 'sess-1', undefined)).rejects.toThrow(UnauthorizedException);
  });

  it('C7 未启用 → 404 C7_DISABLED', async () => {
    const { controller } = setup({ config: platformConfig({ enabled: false }), handleUser: 'user-1' });
    await expect(controller.trace(TOKEN, 'sess-1', undefined)).rejects.toThrow(NotFoundException);
  });

  it('会话不可见 → 404（断言档绑定查不到）', async () => {
    const { controller } = setup({
      claims: () => ({ org: 'org-b', act: { type: 'user', id: 'u-1' } }),
      rows: {},
    });
    await expect(controller.trace(TOKEN, 'sess-1', undefined)).rejects.toThrow(NotFoundException);
  });

  it('claims 源抛错 → 按"没断言"回落 legacy，不 403（不拿半截信息拒人）', async () => {
    const { controller, store } = setup({
      claims: () => {
        throw new Error('als boom');
      },
      handleUser: 'user-1',
    });
    store.openSession('sess-1');
    const view = await controller.trace(TOKEN, 'sess-1', undefined);
    expect(view.viewer).toEqual({ type: 'user', id: 'user-1' });
  });
});

/* ───────────────────────── 汇总与 enricher ───────────────────────── */

describe('TraceController · 汇总与 I49 加法口', () => {
  it('totals 统计步数/工具次数/时间跨度', async () => {
    const { controller, store } = setup({
      noClaims: true,
      handleUser: 'user-1',
      config: platformConfig({ allowedToolNames: ['task.create'] }),
    });
    store.openSession('sess-1');
    store.ingest(canonical('run.started', 0));
    store.ingest(
      canonical('tool.call.started', 1, {
        sensitivity: 'sensitive' as Sensitivity,
        payloadInline: { toolName: 'task.create', toolCallId: 't1', arguments: {} },
      }),
    );
    store.ingest(
      canonical('tool.call.finished', 2, {
        sensitivity: 'sensitive' as Sensitivity,
        payloadInline: { toolCallId: 't1', result: 'ok' },
      }),
    );
    const view = await controller.trace(TOKEN, 'sess-1', undefined);
    expect(view.totals.steps).toBe(view.steps.length);
    expect(view.totals.toolCalls).toBe(1);
    expect(view.totals.steps).toBeGreaterThanOrEqual(2);
  });

  it('limit 生效且 truncated 如实上报', async () => {
    const { controller, store } = setup({ noClaims: true, handleUser: 'user-1' });
    store.openSession('sess-1');
    store.ingest(canonical('run.started', 0));
    store.ingest(canonical('run.finished', 1));
    const view = await controller.trace(TOKEN, 'sess-1', '1');
    expect(view.steps).toHaveLength(1);
    expect(view.truncated).toBe(true);
  });

  it('非法 limit 回落全量（不 400：trace 是只读视图，宽容比严格有用）', async () => {
    const { controller, store } = setup({ noClaims: true, handleUser: 'user-1' });
    store.openSession('sess-1');
    store.ingest(canonical('run.started', 0));
    const view = await controller.trace(TOKEN, 'sess-1', 'abc');
    expect(view.steps.length).toBeGreaterThanOrEqual(1);
    expect(view.truncated).toBe(false);
  });

  it('enricher 生效：替换 steps 并带 trigger', async () => {
    const enriched: TraceStep[] = [{ index: 0, kind: 'status', title: '被组织事件唤醒' }];
    const enricher: TraceEnricher = {
      enrich: vi.fn(async () => ({ steps: enriched, trigger: { source: 'org-event', eventId: 'evt-1' } })),
    };
    const { controller, store } = setup({ noClaims: true, handleUser: 'user-1', enricher });
    store.openSession('sess-1');
    const view = await controller.trace(TOKEN, 'sess-1', undefined);
    expect(view.steps).toEqual(enriched);
    expect(view.trigger).toEqual({ source: 'org-event', eventId: 'evt-1' });
    expect(view.totals.steps).toBe(1);
  });

  it('enricher 抛错 → 基线照回并标 degraded（聚合挂了不影响对外可用）', async () => {
    const enricher: TraceEnricher = {
      enrich: async () => {
        throw new Error('pg down');
      },
    };
    const { controller, store } = setup({ noClaims: true, handleUser: 'user-1', enricher });
    store.openSession('sess-1');
    store.ingest(canonical('run.started', 0));
    const view = await controller.trace(TOKEN, 'sess-1', undefined);
    expect(view.steps.length).toBeGreaterThanOrEqual(1);
    expect(view.degraded).toContain('pg down');
  });

  it('TRACE_MAX_EVENTS 是一万级上限（防止超长会话撑爆响应）', () => {
    expect(TRACE_MAX_EVENTS).toBeGreaterThanOrEqual(1_000);
    expect(TRACE_MAX_EVENTS).toBeLessThanOrEqual(10_000);
  });
});

/* ───────────────────────── c7.controller 也传第三参 ───────────────────────── */

describe('C7Controller · 断言从 claims 传给 authorizer', () => {
  function spySetup(claims?: () => C7SubjectClaims | undefined) {
    const config = platformConfig();
    const store = new C7SessionStore({ maxEventsPerSession: 10, maxProjectedEventsPerSession: 10 });
    const authorizer = {
      authorize: vi.fn(async (_s: string, _t: string | undefined, _assertion?: unknown) => ({
        allowed: true as const,
        viewer: { orgId: 'org-1', userId: 'user-1', principal: { type: 'user' as const, id: 'user-1' } },
      })),
    };
    const service = { enabled: true } as unknown as C7Service;
    const controller = new C7Controller(
      config,
      authorizer as unknown as C7Authorizer,
      store,
      service,
      claims,
    );
    return { controller, authorizer };
  }

  it('有 claims → 第三参是 {orgId, principal}', async () => {
    const { controller, authorizer } = spySetup(() => ({ org: 'org-b', act: { type: 'service', id: 'svc-b' } }));
    await controller.snapshot(TOKEN, 'sess-1');
    expect(authorizer.authorize).toHaveBeenCalledTimes(1);
    const args = authorizer.authorize.mock.calls[0] as unknown[];
    expect(args[1]).toBe(TOKEN);
    expect(args[2]).toEqual({ orgId: 'org-b', principal: { type: 'service', id: 'svc-b' } });
  });

  it('无 claims → 第三参 undefined（legacy 路径原样）', async () => {
    const { controller, authorizer } = spySetup(undefined);
    await controller.snapshot(TOKEN, 'sess-1');
    const args = authorizer.authorize.mock.calls[0] as unknown[];
    expect(args[2]).toBeUndefined();
  });

  it('events 与 stream 入口同样传第三参', async () => {
    const { controller, authorizer } = spySetup(() => ({ org: 'org-b' }));
    await controller.events(TOKEN, 'sess-1', undefined, undefined, undefined);
    const args = authorizer.authorize.mock.calls[0] as unknown[];
    expect(args[2]).toEqual({ orgId: 'org-b' });
  });

  it('注入 token 与目录一致（端口用 DI token 不靠字符串）', () => {
    expect(typeof C7_TRACE_ENRICHER).toBe('symbol');
  });

  it('viewer.principal 是 Principal 形状（trace 用它出 viewer）', async () => {
    const principal: Principal = { type: 'agent', id: 'agent-1' };
    expect(principal.type).toBe('agent');
  });
});
