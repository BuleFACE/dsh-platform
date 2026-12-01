import { describe, expect, it, vi } from 'vitest';
import type { AgUiProjectionPolicy, AgUiViewer, CanonicalEventEnvelope, CanonicalEventType, Sensitivity } from '@dsh/shared';
import { C7SessionStore } from './session-store.js';
import type { C7NormalizedEvent, C7StreamItem } from './c7.types.js';

const VIEWER: AgUiViewer = { orgId: 'org-1', principal: { type: 'user', id: 'user-1' } };
const POLICY: AgUiProjectionPolicy = {
  maxSensitivity: 'sensitive',
  requirePrincipal: true,
  allowSystemPrincipal: true,
  allowedToolNames: ['search'],
  defaultAllowedArgumentKeys: ['query'],
};

let sequenceSeed = 100;

function canonical(
  type: CanonicalEventType,
  sequence: number,
  overrides: Partial<CanonicalEventEnvelope> = {},
): C7NormalizedEvent {
  sequenceSeed += 1;
  const event: CanonicalEventEnvelope = {
    eventId: `evt-${sequenceSeed}`,
    schemaVersion: '1.0',
    type,
    occurredAt: '2026-11-30T00:00:00.000Z',
    recordedAt: '2026-11-30T00:00:01.000Z',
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
  };
  return { event, raw: {}, warnings: [] };
}

function setup(options: Partial<{ maxEventsPerSession: number; maxProjectedEventsPerSession: number }> = {}) {
  const store = new C7SessionStore({
    maxEventsPerSession: options.maxEventsPerSession ?? 100,
    maxProjectedEventsPerSession: options.maxProjectedEventsPerSession ?? 100,
  });
  store.openSession('sess-1');
  store.ensureProjection('sess-1', VIEWER, POLICY);
  return store;
}

function textDelta(sequence: number, text = 'hello', overrides: Partial<CanonicalEventEnvelope> = {}): C7NormalizedEvent {
  return canonical('text.delta', sequence, {
    sensitivity: 'sensitive',
    payloadInline: { text },
    ...overrides,
  });
}

describe('C7SessionStore snapshot/delta/cursor', () => {
  it('按投影 cursor 分页，一页不丢事件且 hasMore 正确', () => {
    const store = setup();
    store.ingest(canonical('run.started', 0));
    store.ingest(textDelta(1, 'hel'));
    store.ingest(textDelta(2, 'lo'));

    const page1 = store.delta('sess-1', 0, 3);
    expect(page1.events.map((event) => event.type)).toEqual([
      'RUN_STARTED',
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
    ]);
    expect(page1.cursor).toBe(3);
    expect(page1.nextAfterSequence).toBe(1);
    expect(page1.hasMore).toBe(true);
    expect(page1.resyncRequired).toBe(false);

    const page2 = store.delta('sess-1', page1.cursor, 2);
    expect(page2.events.map((event) => event.type)).toEqual(['TEXT_MESSAGE_CONTENT']);
    expect(page2.cursor).toBe(4);
    expect(page2.nextAfterSequence).toBe(2);
    expect(page2.hasMore).toBe(false);
    expect(page2.canonicalSequence).toBe(2);

    const snapshot = store.snapshot('sess-1');
    expect(snapshot.cursor).toBe(4);
    expect(snapshot.state.runStatus).toBe('running');
    expect(snapshot.state.activeRunId).toBe('run-1');
  });

  it('重复 sequence 不重复投影，超出当前 cursor 的请求标记 resync', () => {
    const store = setup();
    const first = canonical('run.started', 0);
    expect(store.ingest(first).status).toBe('applied');
    expect(store.ingest(first).status).toBe('duplicate');
    expect(store.delta('sess-1', 1, 10).events).toHaveLength(0);
    expect(store.snapshot('sess-1').cursor).toBe(1);

    const ahead = store.delta('sess-1', 99, 10);
    expect(ahead.events).toHaveLength(0);
    expect(ahead.resyncRequired).toBe(true);
  });

  it('缺口只标记 resync 并通知现有订阅者，不静默跳号；catch-up 补齐后恢复', () => {
    const store = setup();
    store.ingest(canonical('run.started', 0));
    const items: C7StreamItem[] = [];
    store.subscribe('sess-1', 1, (item) => items.push(item));

    const later = textDelta(2, 'later');
    const gap = store.ingest(later);
    expect(gap.status).toBe('gap');
    expect(store.snapshot('sess-1').resyncRequired).toBe(true);
    expect(store.snapshot('sess-1').canonicalSequence).toBe(0);
    expect(items[items.length - 1]?.kind).toBe('resync');

    const caught = store.ingestCatchUp('sess-1', [later, textDelta(1, 'first')], true);
    expect(caught.status).toBe('applied');
    expect(store.snapshot('sess-1').resyncRequired).toBe(false);
    expect(store.snapshot('sess-1').canonicalSequence).toBe(2);
    const projectedText = items
      .filter((item): item is Extract<C7StreamItem, { kind: 'event' }> => item.kind === 'event')
      .map((item) => item.event)
      .filter((event) => event.type === 'TEXT_MESSAGE_CONTENT')
      .map((event) => (event as { delta: string }).delta);
    expect(projectedText).toEqual(['first', 'later']);
  });

  it('每个 SSE/查询客户端维护独立 cursor，退订只移除自身', () => {
    const store = setup();
    store.ingest(canonical('run.started', 0));
    store.ingest(textDelta(1, 'aa'));
    const clientA: C7StreamItem[] = [];
    const clientB: C7StreamItem[] = [];
    const unsubscribeA = store.subscribe('sess-1', 1, (item) => clientA.push(item));
    const unsubscribeB = store.subscribe('sess-1', 3, (item) => clientB.push(item));
    expect(clientA).toHaveLength(2);
    expect(clientB).toHaveLength(0);

    store.ingest(textDelta(2, 'bb'));
    expect(clientA).toHaveLength(3);
    expect(clientB).toHaveLength(1);

    unsubscribeA();
    store.ingest(textDelta(3, 'cc'));
    expect(clientA).toHaveLength(3);
    expect(clientB).toHaveLength(2);
    unsubscribeB();
    store.ingest(textDelta(4, 'dd'));
    expect(clientB).toHaveLength(2);
  });

  it('投影 viewer 固定为首个授权 owner，其他 principal 被拒绝', () => {
    const store = setup();
    expect(() =>
      store.ensureProjection('sess-1', { orgId: 'org-2', principal: { type: 'user', id: 'user-1' } }, POLICY),
    ).toThrow(/does not match/);
    expect(() =>
      store.ensureProjection('sess-1', { orgId: 'org-1', principal: { type: 'user', id: 'other' } }, POLICY),
    ).toThrow(/does not match/);
  });

  it('thinking/restricted/未授权工具不进入投影；参数白名单与结果脱敏生效', () => {
    const store = setup();
    store.ingest(canonical('run.started', 0));
    store.ingest(canonical('thinking.delta', 1, { sensitivity: 'restricted', payloadInline: { text: 'chain-of-thought' } }));
    store.ingest(textDelta(2, 'restricted text', { sensitivity: 'restricted' }));
    store.ingest(
      canonical('tool.call.started', 3, {
        sensitivity: 'sensitive',
        payloadInline: { toolCallId: 'call-shell', toolName: 'shell', arguments: { command: 'rm -rf /' } },
      }),
    );
    store.ingest(
      canonical('tool.call.started', 4, {
        sensitivity: 'sensitive',
        payloadInline: {
          toolCallId: 'call-search',
          toolName: 'search',
          arguments: { query: 'hello', token: 'sk-live-secret' },
        },
      }),
    );
    store.ingest(
      canonical('tool.call.finished', 5, {
        sensitivity: 'sensitive',
        payloadInline: { toolCallId: 'call-search', result: 'Bearer abcdefghijklmnop' },
      }),
    );
    store.ingest(textDelta(6, 'visible'));

    const page = store.delta('sess-1', 0, 100);
    const serialized = JSON.stringify(page.events);
    expect(serialized).not.toContain('chain-of-thought');
    expect(serialized).not.toContain('restricted text');
    expect(serialized).not.toContain('rm -rf');
    expect(serialized).not.toContain('sk-live-secret');
    expect(serialized).not.toContain('abcdefghijklmnop');
    expect(serialized).toContain('search');
    expect(serialized).toContain('hello');
    expect(serialized).toContain('visible');

    const args = page.events.find((event) => event.type === 'TOOL_CALL_ARGS');
    expect(args).toEqual(expect.objectContaining({ delta: '{"query":"hello"}' }));
    const result = page.events.find((event) => event.type === 'TOOL_CALL_RESULT');
    expect((result as { content: string }).content).toContain('[REDACTED]');
  });

  it('snapshot state 只含用户可见字段，不泄漏 org/principal/trace/prompt', () => {
    const store = setup();
    store.ingest(canonical('run.started', 0, { payloadInline: { systemPrompt: 'TOP SECRET PROMPT', cwd: '/srv' } }));
    store.ingest(textDelta(1, 'hi'));
    const snapshot = store.snapshot('sess-1');
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain('org-1');
    expect(serialized).not.toContain('engine-bridge');
    expect(serialized).not.toContain('trace-1');
    expect(serialized).not.toContain('TOP SECRET PROMPT');
    expect(serialized).not.toContain('/srv');
    expect(Object.keys(snapshot.state).sort()).toEqual([
      'activeRunId',
      'artifacts',
      'capabilities',
      'pendingInterrupts',
      'runStatus',
      'subagents',
    ]);
  });

  it('达到内存上限后显式 historyTruncated/resync，不伪装完整历史', () => {
    const store = setup({ maxEventsPerSession: 2, maxProjectedEventsPerSession: 2 });
    store.ingest(canonical('run.started', 0));
    store.ingest(textDelta(1, 'a'));
    store.ingest(textDelta(2, 'b'));

    const snapshot = store.snapshot('sess-1');
    expect(snapshot.resyncRequired).toBe(true);
    expect(snapshot.canonicalSequence).toBe(2);
    const page = store.delta('sess-1', 0, 100);
    expect(page.resyncRequired).toBe(true);
    expect(page.events).toHaveLength(0);
    expect(store.diagnostics('sess-1').canonicalEvents).toBe(2);
  });

  it('订阅者抛错时只移除该订阅者，不影响其他客户端', () => {
    const store = setup();
    store.ingest(canonical('run.started', 0));
    const good = vi.fn();
    store.subscribe('sess-1', 1, () => {
      throw new Error('broken client');
    });
    const unsubscribeGood = store.subscribe('sess-1', 1, good);
    store.ingest(textDelta(1, 'x'));
    expect(good).toHaveBeenCalledTimes(2);
    unsubscribeGood();
    store.ingest(textDelta(2, 'y'));
    expect(good).toHaveBeenCalledTimes(2);
  });

  it('投影 cursor 与 canonical sequence 分离，deltaBySequence 不拆同一事件的 frame', () => {
    const store = setup();
    store.ingest(canonical('run.started', 0));
    store.ingest(textDelta(1, 'hi'));

    const byCursor = store.delta('sess-1', 0, 10);
    expect(byCursor.events.map((event) => event.type)).toEqual([
      'RUN_STARTED',
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
    ]);
    expect(byCursor.cursor).toBe(3);
    expect(byCursor.nextAfterSequence).toBe(1);
    expect(byCursor.canonicalSequence).toBe(1);

    expect(store.canonicalSequenceAtCursor('sess-1', 0)).toBe(-1);
    expect(store.canonicalSequenceAtCursor('sess-1', 1)).toBe(0);
    expect(store.canonicalSequenceAtCursor('sess-1', 2)).toBe(1);
    expect(store.canonicalSequenceAtCursor('sess-1', 3)).toBe(1);
    expect(store.canonicalSequenceAtCursor('sess-1', 4)).toBeUndefined();

    // limit=1 只限制 canonical 事件数，不能把 sequence 1 的两个 frame 拆开。
    const firstSequence = store.deltaBySequence('sess-1', 0, 1);
    expect(firstSequence.events.map((event) => event.type)).toEqual([
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
    ]);
    expect(firstSequence.nextAfterSequence).toBe(1);
    expect(firstSequence.hasMore).toBe(false);

    const afterLast = store.deltaBySequence('sess-1', 1, 10);
    expect(afterLast.events).toHaveLength(0);
    expect(afterLast.nextAfterSequence).toBe(1);
  });

  it('catch-up 未证明补齐或未覆盖 expected 时保持 resync，补齐后才清除', () => {
    const store = setup();
    store.ingest(canonical('run.started', 0));
    const later = textDelta(2, 'later');
    store.ingest(later);
    expect(store.snapshot('sess-1').resyncRequired).toBe(true);

    const incomplete = store.ingestCatchUp('sess-1', [later], false);
    expect(incomplete.status).toBe('resyncing');
    expect(store.diagnostics('sess-1').resyncReason).toBe('catch-up-incomplete');

    const notCovering = store.ingestCatchUp('sess-1', [textDelta(3, 'third')], true);
    expect(notCovering.status).toBe('resyncing');
    expect(store.diagnostics('sess-1').bufferedEvents).toBe(2);
    expect(store.snapshot('sess-1').resyncRequired).toBe(true);

    const covered = store.ingestCatchUp('sess-1', [textDelta(1, 'first')], true);
    expect(covered.status).toBe('applied');
    expect(store.snapshot('sess-1').canonicalSequence).toBe(3);
    expect(store.snapshot('sess-1').resyncRequired).toBe(false);
  });

  it('retention 起始 sequence>0 时 catch-up 无法补齐，保持 resync', () => {
    const store = setup();
    const firstAvailable = textDelta(5, 'oldest-retained');
    const result = store.ingestCatchUp('sess-1', [firstAvailable], true);
    expect(result.status).toBe('resyncing');
    expect(store.snapshot('sess-1').canonicalSequence).toBe(-1);
    expect(store.snapshot('sess-1').resyncRequired).toBe(true);
    expect(store.diagnostics('sess-1').resyncReason).toBe('catch-up-does-not-cover:0');
  });

  it('内存截断后即使 catch-up 覆盖也不能清除 resync', () => {
    const store = setup({ maxEventsPerSession: 2, maxProjectedEventsPerSession: 100 });
    store.ingest(canonical('run.started', 0));
    store.ingest(textDelta(1, 'a'));
    store.ingest(textDelta(2, 'b'));
    expect(store.snapshot('sess-1').resyncRequired).toBe(true);

    const caught = store.ingestCatchUp('sess-1', [textDelta(3, 'c')], true);
    expect(caught.status).toBe('resyncing');
    expect(store.snapshot('sess-1').canonicalSequence).toBe(3);
    expect(store.snapshot('sess-1').resyncRequired).toBe(true);
  });

  it('毒消息只跳过该 sequence 并维持 resync，后续合法事件仍处理', () => {
    const store = setup();
    store.ingest(canonical('run.started', 0));
    const marked = store.markPoison('sess-1', 1, 'normalize-failed');
    expect(marked.status).toBe('resyncing');

    store.ingest(textDelta(2, 'after-poison'));
    const snapshot = store.snapshot('sess-1');
    expect(snapshot.canonicalSequence).toBe(2);
    expect(snapshot.resyncRequired).toBe(true);
    expect(store.diagnostics('sess-1').quarantinedEvents).toBe(1);
    expect(store.delta('sess-1', 0, 10).events).toHaveLength(0);
  });

  it('同 sequence 不同 eventId / 同 eventId 不同 sequence 标记 conflict+resync', () => {
    const store = setup();
    const first = canonical('run.started', 0);
    store.ingest(first);

    expect(store.ingest(textDelta(0, 'conflict')).status).toBe('conflict');
    expect(store.diagnostics('sess-1').consistencyConflicts).toBe(1);
    expect(store.snapshot('sess-1').resyncRequired).toBe(true);

    const duplicatedId = textDelta(5, 'dup', { eventId: first.event.eventId });
    expect(store.ingest(duplicatedId).status).toBe('conflict');
    expect(store.diagnostics('sess-1').consistencyConflicts).toBe(2);
    expect(store.snapshot('sess-1').canonicalSequence).toBe(0);
    expect(store.delta('sess-1', 0, 10).events).toHaveLength(0);
  });

  it('同一 run 第二个终态不覆盖 first terminal，并产生 conflict/resync', () => {
    const store = setup();
    store.ingest(canonical('run.started', 0));
    store.ingest(canonical('run.finished', 1, { payloadInline: { outcome: { type: 'success' } } }));
    expect(store.snapshot('sess-1').state.runStatus).toBe('completed');

    const projectedTypes: string[] = [];
    store.subscribe('sess-1', store.snapshot('sess-1').cursor, (item) => {
      if (item.kind === 'event') projectedTypes.push(item.event.type);
    });
    const conflict = store.ingest(canonical('run.error', 2, { payloadInline: { message: 'boom' } }));
    expect(conflict.status).toBe('applied');
    // shared projector 也必须 first-terminal-wins：冲突终态不得再产出 AG-UI 终态帧。
    expect(projectedTypes).toEqual([]);
    expect(store.snapshot('sess-1').state.runStatus).toBe('completed');
    expect(store.diagnostics('sess-1').terminalConflicts).toBe(1);
    expect(store.snapshot('sess-1').resyncRequired).toBe(true);
    expect(store.delta('sess-1', 0, 50).events).toHaveLength(0);
  });

  it('cancel 契约：requested + finished(cancelled) 只产生一个取消终态，不触发 conflict/resync', () => {
    const store = setup();
    store.ingest(canonical('run.started', 0));
    store.ingest(canonical('run.cancel.requested', 1, { payloadInline: { reason: 'user' } }));
    expect(store.snapshot('sess-1').state.runStatus).toBe('running');
    expect(store.snapshot('sess-1').resyncRequired).toBe(false);
    store.ingest(
      canonical('run.finished', 2, {
        payloadInline: { outcome: { type: 'cancelled' } },
      }),
    );

    const snapshot = store.snapshot('sess-1');
    expect(snapshot.state.runStatus).toBe('cancelled');
    expect(snapshot.state.activeRunId).toBeUndefined();
    expect(snapshot.resyncRequired).toBe(false);
    expect(store.diagnostics('sess-1').terminalConflicts).toBe(0);

    const page = store.delta('sess-1', 0, 10);
    const finished = page.events.filter((event) => event.type === 'RUN_FINISHED');
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({ type: 'RUN_FINISHED', outcome: { type: 'cancelled' } });
    expect(page.events.filter((event) => event.type === 'RUN_ERROR')).toHaveLength(0);
  });

  it('cancel 契约：取消请求后的 run.error 决定 failed，不被取消请求覆盖', () => {
    const store = setup();
    store.ingest(canonical('run.started', 0));
    store.ingest(canonical('run.cancel.requested', 1, { payloadInline: { reason: 'user' } }));
    store.ingest(canonical('run.error', 2, { payloadInline: { message: 'engine crashed' } }));

    const snapshot = store.snapshot('sess-1');
    expect(snapshot.state.runStatus).toBe('failed');
    expect(snapshot.resyncRequired).toBe(false);
    expect(store.diagnostics('sess-1').terminalConflicts).toBe(0);

    const page = store.delta('sess-1', 0, 10);
    expect(page.events.filter((event) => event.type === 'RUN_FINISHED')).toHaveLength(0);
    expect(page.events.filter((event) => event.type === 'RUN_ERROR')).toHaveLength(1);
  });

  it('取消回执 run.cancel.accepted 不再单独形成终态，仍以 run.finished 为准', () => {
    const store = setup();
    store.ingest(canonical('run.started', 0));
    store.ingest(canonical('run.cancel.accepted', 1, { payloadInline: { reason: 'user' } }));
    expect(store.snapshot('sess-1').state.runStatus).toBe('running');
    expect(store.snapshot('sess-1').resyncRequired).toBe(false);

    store.ingest(
      canonical('run.finished', 2, {
        payloadInline: { outcome: { type: 'cancelled' } },
      }),
    );
    expect(store.snapshot('sess-1').state.runStatus).toBe('cancelled');
    expect(store.diagnostics('sess-1').terminalConflicts).toBe(0);
    const finished = store
      .delta('sess-1', 0, 10)
      .events.filter((event) => event.type === 'RUN_FINISHED');
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({ outcome: { type: 'cancelled' } });

    // 迟到的回执不得形成第二个终态或触发 resync。
    store.ingest(canonical('run.cancel.accepted', 3, { payloadInline: { reason: 'user' } }));
    expect(store.snapshot('sess-1').state.runStatus).toBe('cancelled');
    expect(store.snapshot('sess-1').resyncRequired).toBe(false);
    expect(store.diagnostics('sess-1').terminalConflicts).toBe(0);
  });

  it('cursor 分页只在 canonical 事件边界切分，nextAfterSequence 可安全续读', () => {
    const store = setup();
    store.ingest(canonical('run.started', 0));
    store.ingest(textDelta(1, 'hello'));
    store.ingest(textDelta(2, 'world'));

    // limit=2 只够 RUN_STARTED；若把 seq=1 的 START frame 硬塞进来，
    // nextAfterSequence 会指向半覆盖事件，sequence 续读将丢掉 CONTENT。
    const first = store.delta('sess-1', 0, 2);
    expect(first.events.map((event) => event.type)).toEqual(['RUN_STARTED']);
    expect(first.cursor).toBe(1);
    expect(first.nextAfterSequence).toBe(0);
    expect(first.hasMore).toBe(true);

    const byCursor = store.delta('sess-1', first.cursor, 100);
    const bySequence = store.deltaBySequence('sess-1', first.nextAfterSequence, 100);
    expect(bySequence.events).toEqual(byCursor.events);
    expect(byCursor.events.map((event) => event.type)).toEqual([
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_CONTENT',
    ]);
    expect(byCursor.cursor).toBe(4);
    expect(bySequence.cursor).toBe(4);
    expect(byCursor.nextAfterSequence).toBe(2);
    expect(bySequence.nextAfterSequence).toBe(2);
    expect(byCursor.hasMore).toBe(false);
    expect(bySequence.hasMore).toBe(false);

    const cursorEmpty = store.delta('sess-1', byCursor.cursor, 100);
    const sequenceEmpty = store.deltaBySequence('sess-1', bySequence.nextAfterSequence, 100);
    expect(cursorEmpty.events).toEqual([]);
    expect(sequenceEmpty.events).toEqual([]);
    expect(cursorEmpty.nextAfterSequence).toBe(2);
    expect(sequenceEmpty.nextAfterSequence).toBe(2);
    expect(cursorEmpty.resyncRequired).toBe(false);
    expect(sequenceEmpty.resyncRequired).toBe(false);
  });

  it('单个 canonical 事件多帧时整组返回，limit 再小也不拆帧不跳帧', () => {
    const store = setup();
    store.ingest(
      canonical('tool.call.started', 0, {
        payloadInline: { toolCallId: 'call-1', toolName: 'search', arguments: { query: 'hello' } },
      }),
    );

    const page = store.delta('sess-1', 0, 1);
    expect(page.events.map((event) => event.type)).toEqual([
      'TOOL_CALL_START',
      'TOOL_CALL_ARGS',
      'TOOL_CALL_END',
    ]);
    expect(page.cursor).toBe(3);
    expect(page.nextAfterSequence).toBe(0);
    expect(page.hasMore).toBe(false);

    const next = store.delta('sess-1', page.cursor, 1);
    expect(next.events).toEqual([]);
  });

  it('cursor 页正好结束在完整事件时，nextAfterSequence 与页尾一致', () => {
    const store = setup();
    store.ingest(canonical('run.started', 0));
    store.ingest(textDelta(1, 'hello'));

    const page = store.delta('sess-1', 0, 3);
    expect(page.events.map((event) => event.type)).toEqual([
      'RUN_STARTED',
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
    ]);
    expect(page.cursor).toBe(3);
    expect(page.nextAfterSequence).toBe(1);
    expect(page.hasMore).toBe(false);

    const bySequence = store.deltaBySequence('sess-1', page.nextAfterSequence, 10);
    expect(bySequence.events).toEqual([]);
  });

  it('capabilities.toolCalls 反映 allowlist 策略，默认空列表不声明支持', () => {
    const store = setup();
    expect(store.snapshot('sess-1').state.capabilities.toolCalls).toBe(true);

    const closed = new C7SessionStore({ maxEventsPerSession: 10, maxProjectedEventsPerSession: 10 });
    closed.openSession('sess-2');
    closed.ensureProjection('sess-2', VIEWER, { ...POLICY, allowedToolNames: [] });
    expect(closed.snapshot('sess-2').state.capabilities.toolCalls).toBe(false);
  });

  it('新 run.started 清空 subagents/artifacts，避免跨 run 残留', () => {
    const store = setup();
    store.ingest(canonical('run.started', 0));
    store.ingest(
      canonical('subagent.started', 1, {
        payloadInline: { subagentRunId: 'sub-1', name: 'researcher' },
      }),
    );
    store.ingest(
      canonical('artifact.created', 2, {
        payloadInline: { artifactId: 'art-1', artifactRef: 's3://bucket/art-1' },
      }),
    );
    expect(store.snapshot('sess-1').state.subagents).toHaveLength(1);
    expect(store.snapshot('sess-1').state.artifacts).toHaveLength(1);

    store.ingest(canonical('run.started', 3, { runId: 'run-2' }));
    expect(store.snapshot('sess-1').state.subagents).toHaveLength(0);
    expect(store.snapshot('sess-1').state.artifacts).toHaveLength(0);
  });
});
