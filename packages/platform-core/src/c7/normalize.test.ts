import { describe, expect, it } from 'vitest';
import { normalizeCanonicalEvent } from './normalize.js';
import type { C7SourceContext, C7SourceMessage } from './c7.types.js';

const CONTEXT: C7SourceContext = {
  trustedOrgId: 'org-1',
  subjectPrefix: 'dsh.session',
};

function m1Event(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    eventId: 'evt_5f0f8f7e-38ef-4f5c-9f4a-1d7f6a1e9b21',
    sessionId: 'sess-1',
    runId: 'run-1',
    turnId: 'turn-1',
    type: 'run.started',
    occurredAt: '2026-11-30T01:02:03.000Z',
    schemaVersion: '1.0',
    producer: 'engine-bridge',
    principal: { type: 'system', id: 'engine-bridge' },
    sensitivity: 'internal',
    traceId: 'run-1',
    sourceSeq: 7,
    payload: {},
    sequence: 0,
    writerEpoch: 1,
    ...overrides,
  };
}

function message(event: Record<string, unknown>, overrides: Partial<C7SourceMessage> = {}): C7SourceMessage {
  return {
    subject: `dsh.session.${String(event['sessionId'] ?? 'sess-1')}.event`,
    data: JSON.stringify(event),
    receivedAt: '2026-11-30T01:02:04.000Z',
    ...overrides,
  };
}

describe('C7 NATS → shared canonical normalization', () => {
  it('保留 M1 已有身份/序号字段，并从可信上下文补 org，不重写 eventId', () => {
    const result = normalizeCanonicalEvent(message(m1Event()), CONTEXT);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { event, warnings } = result.value;
    expect(event.eventId).toBe('evt_5f0f8f7e-38ef-4f5c-9f4a-1d7f6a1e9b21');
    expect(event.sessionId).toBe('sess-1');
    expect(event.runId).toBe('run-1');
    expect(event.turnId).toBe('turn-1');
    expect(event.sourceSeq).toBe(7);
    expect(event.orgId).toBe('org-1');
    expect(event.principal).toEqual({ type: 'system', id: 'engine-bridge' });
    expect(event.sensitivity).toBe('internal');
    expect(event.occurredAt).toBe('2026-11-30T01:02:03.000Z');
    expect(event.recordedAt).toBe('2026-11-30T01:02:04.000Z');
    expect(event.writerEpoch).toBe(1);
    expect(warnings).toContain('recorded-at-from-nats-or-ingest-time');
    expect(warnings).not.toContain('writer-epoch-unknown');
  });

  it('writerEpoch 缺失/非法 fail-closed，不默认填 0', () => {
    const missing = m1Event();
    delete missing['writerEpoch'];
    expect(normalizeCanonicalEvent(message(missing), CONTEXT)).toMatchObject({
      ok: false,
      reason: 'missing-writer-epoch',
      sequence: 0,
    });
    expect(normalizeCanonicalEvent(message(m1Event({ writerEpoch: -1 })), CONTEXT)).toMatchObject({
      ok: false,
      reason: 'invalid-writer-epoch',
    });
  });

  it('缺失 principal 时 fail-closed，不使用任何默认/匿名身份', () => {
    const raw = m1Event();
    delete raw['principal'];
    expect(normalizeCanonicalEvent(message(raw), CONTEXT)).toMatchObject({
      ok: false,
      reason: 'missing-principal',
    });
  });

  it('principal/org/sensitivity 无可信来源时 fail-closed，绝不伪造', () => {
    const noPrincipal = m1Event();
    delete noPrincipal['principal'];
    expect(normalizeCanonicalEvent(message(noPrincipal), {
      trustedOrgId: 'org-1',
      subjectPrefix: 'dsh.session',
    })).toMatchObject({ ok: false, reason: 'missing-principal' });

    const noOrg = m1Event();
    expect(normalizeCanonicalEvent(message(noOrg), {
      trustedOrgId: '',
      subjectPrefix: 'dsh.session',
    })).toMatchObject({ ok: false, reason: 'missing-trusted-org' });

    const noSensitivity = m1Event();
    delete noSensitivity['sensitivity'];
    expect(normalizeCanonicalEvent(message(noSensitivity), CONTEXT)).toMatchObject({
      ok: false,
      reason: 'missing-sensitivity',
    });
  });

  it('事件 orgId 与可信 org 冲突时拒绝；subject 与事件 sessionId 不一致时拒绝', () => {
    expect(normalizeCanonicalEvent(message(m1Event({ orgId: 'org-2' })), CONTEXT)).toMatchObject({
      ok: false,
      reason: 'org-id-conflict',
    });
    expect(
      normalizeCanonicalEvent(
        message(m1Event({ sessionId: 'sess-2' }), { subject: 'dsh.session.sess-1.event' }),
        CONTEXT,
      ),
    ).toMatchObject({ ok: false, reason: 'session-id-subject-mismatch' });
    expect(
      normalizeCanonicalEvent(
        message(m1Event(), { subject: 'dsh.session.sess-1.events' }),
        CONTEXT,
      ),
    ).toMatchObject({ ok: false, reason: 'invalid-subject' });
  });

  it('subject 支持点号 sessionId，并与 body.sessionId 完全一致', () => {
    for (const sessionId of ['sess.1', 'tenant.session.1']) {
      const result = normalizeCanonicalEvent(
        message(m1Event({ sessionId }), { subject: `dsh.session.${sessionId}.event` }),
        CONTEXT,
      );
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.value.event.sessionId).toBe(sessionId);
    }
    expect(
      normalizeCanonicalEvent(
        message(m1Event({ sessionId: 'tenant.session.1' }), {
          subject: 'dsh.session.tenant.session.2.event',
        }),
        CONTEXT,
      ),
    ).toMatchObject({ ok: false, reason: 'session-id-subject-mismatch' });
  });

  it('principal 携带凭据、超长/超深 payload 复用 shared 校验 fail-closed', () => {
    expect(
      normalizeCanonicalEvent(
        message(m1Event({ principal: { type: 'system', id: 'engine-bridge', token: 'secret' } })),
        CONTEXT,
      ),
    ).toMatchObject({ ok: false, reason: 'principal-credentials-forbidden' });

    expect(
      normalizeCanonicalEvent(
        message(m1Event({ type: 'text.delta', payload: { text: 'x'.repeat(9_000) }, sequence: 1 })),
        CONTEXT,
      ),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('shared-invalid:payloadInline'),
    });

    const circular: Record<string, unknown> = { query: 'q' };
    circular['self'] = circular;
    expect(
      normalizeCanonicalEvent(
        {
          subject: 'dsh.session.sess-1.event',
          data: m1Event({
            type: 'tool.call.started',
            payload: { callId: 'call-1', tool: 'search', input: circular },
            sequence: 1,
          }),
          receivedAt: '2026-11-30T01:02:04.000Z',
        },
        CONTEXT,
      ),
    ).toMatchObject({ ok: false, reason: expect.stringContaining('shared-invalid:payloadInline') });
  });

  it('run.finished 的 M1 outcome 映射为 shared success/cancelled，未知值 fail-closed', () => {
    const completed = normalizeCanonicalEvent(
      message(m1Event({ type: 'run.finished', payload: { status: 'completed' }, sequence: 1 })),
      CONTEXT,
    );
    expect(completed.ok).toBe(true);
    if (!completed.ok) return;
    expect(completed.value.event.payloadInline).toEqual({ outcome: 'success' });

    const cancelled = normalizeCanonicalEvent(
      message(m1Event({ type: 'run.finished', payload: { outcome: 'cancelled' }, sequence: 1 })),
      CONTEXT,
    );
    expect(cancelled.ok).toBe(true);
    if (!cancelled.ok) return;
    expect(cancelled.value.event.payloadInline).toEqual({ outcome: 'cancelled' });

    expect(
      normalizeCanonicalEvent(
        message(m1Event({ type: 'run.finished', payload: { status: 'exploded' }, sequence: 1 })),
        CONTEXT,
      ),
    ).toMatchObject({ ok: false, reason: 'unsupported-run-outcome' });
  });

  it('tool/run.error 的 M1 字段显式映射，并丢弃内部字段', () => {
    const tool = normalizeCanonicalEvent(
      message(
        m1Event({
          type: 'tool.call.started',
          sensitivity: 'sensitive',
          sequence: 1,
          payload: { callId: 'call-1', tool: 'search', input: { query: 'q', token: 'x' }, index: 3 },
        }),
      ),
      CONTEXT,
    );
    expect(tool.ok).toBe(true);
    if (!tool.ok) return;
    expect(tool.value.event.payloadInline).toEqual({
      toolCallId: 'call-1',
      toolName: 'search',
      arguments: { query: 'q', token: 'x' },
    });
    expect(JSON.stringify(tool.value.event.payloadInline)).not.toContain('index');

    const finished = normalizeCanonicalEvent(
      message(
        m1Event({
          type: 'tool.call.finished',
          sensitivity: 'sensitive',
          sequence: 2,
          payload: { callId: 'call-1', result: { hits: 1 }, status: 'ok', nativeType: 'x' },
        }),
      ),
      CONTEXT,
    );
    expect(finished.ok).toBe(true);
    if (!finished.ok) return;
    expect(finished.value.event.payloadInline).toEqual({
      toolCallId: 'call-1',
      result: { hits: 1 },
      status: 'ok',
    });

    const error = normalizeCanonicalEvent(
      message(
        m1Event({
          type: 'run.error',
          sequence: 2,
          payload: { message: 'boom', code: 'E_BOOM', stderr: 'internal stack' },
        }),
      ),
      CONTEXT,
    );
    expect(error.ok).toBe(true);
    if (!error.ok) return;
    expect(error.value.event.payloadInline).toEqual({ message: 'boom', errorCode: 'E_BOOM' });
  });

  it('approval 只输出不可逆 opaque interrupt id，不保留 approvalId', () => {
    const first = normalizeCanonicalEvent(
      message(
        m1Event({
          type: 'approval.requested',
          sensitivity: 'sensitive',
          sequence: 1,
          payload: {
            approvalId: 'appr-secret-1',
            reason: 'write_file',
            message: 'allow?',
            toolCallId: 'call-1',
            token: 'should-drop',
          },
        }),
      ),
      CONTEXT,
    );
    const second = normalizeCanonicalEvent(
      message(
        m1Event({
          type: 'approval.requested',
          sensitivity: 'sensitive',
          sequence: 1,
          payload: { approvalId: 'appr-secret-1', reason: 'write_file', message: 'allow?' },
        }),
      ),
      CONTEXT,
    );
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    const interrupts = first.value.event.payloadInline?.['interrupts'] as Array<Record<string, unknown>>;
    const again = second.value.event.payloadInline?.['interrupts'] as Array<Record<string, unknown>>;
    expect(interrupts[0]).toMatchObject({
      id: expect.stringMatching(/^int_[0-9a-f]{24}$/),
      reason: 'write_file',
      message: 'allow?',
      toolCallId: 'call-1',
    });
    expect(interrupts[0]!['id']).toBe(again[0]!['id']);
    expect(JSON.stringify(first.value.event.payloadInline)).not.toContain('appr-secret-1');
    expect(JSON.stringify(first.value.event.payloadInline)).not.toContain('should-drop');
  });

  it('state/usage 事件 payload 被清空并给出 warning，原始消息不回传', () => {
    const state = normalizeCanonicalEvent(
      message(
        m1Event({
          type: 'state.snapshot',
          sequence: 1,
          payload: { state: { systemPrompt: 'top-secret' } },
        }),
      ),
      CONTEXT,
    );
    expect(state.ok).toBe(true);
    if (!state.ok) return;
    expect(state.value.event.payloadInline).toBeUndefined();
    expect(state.value.warnings).toContain('canonical-state-event-not-projected');
    expect(JSON.stringify(state.value.event)).not.toContain('top-secret');
    expect(state.value.raw).toBeUndefined();
    expect(JSON.stringify(state.value)).not.toContain('top-secret');
  });

  it('normalize 内部异常转为 ok:false，绝不向 source 抛出', () => {
    const hostile = {
      get sessionId(): string {
        throw new Error('boom');
      },
    };
    expect(() =>
      normalizeCanonicalEvent(
        { subject: 'dsh.session.sess-1.event', data: hostile, receivedAt: '2026-11-30T00:00:00.000Z' },
        CONTEXT,
      ),
    ).not.toThrow();
    expect(
      normalizeCanonicalEvent(
        { subject: 'dsh.session.sess-1.event', data: hostile, receivedAt: '2026-11-30T00:00:00.000Z' },
        CONTEXT,
      ),
    ).toMatchObject({ ok: false, reason: 'normalize-exception' });
  });

  it('拒绝非法 JSON、未知事件类型、未知 schema 与非法 sequence', () => {
    expect(
      normalizeCanonicalEvent({ subject: 'x', data: '{not-json', receivedAt: '2026-11-30T00:00:00.000Z' }, CONTEXT),
    ).toMatchObject({ ok: false, reason: 'message-json-invalid' });
    expect(normalizeCanonicalEvent(message(m1Event({ type: 'made.up' })), CONTEXT)).toMatchObject({
      ok: false,
      reason: 'unsupported-event-type',
    });
    expect(normalizeCanonicalEvent(message(m1Event({ schemaVersion: '9.9' })), CONTEXT)).toMatchObject({
      ok: false,
      reason: 'unsupported-schema-version',
    });
    expect(normalizeCanonicalEvent(message(m1Event({ sequence: -1 })), CONTEXT)).toMatchObject({
      ok: false,
      reason: 'invalid-sequence',
    });
  });
});
