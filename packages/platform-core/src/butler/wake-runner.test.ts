/**
 * B29-I44 单测：唤醒执行。
 *
 * 重点：① 新开 / 续接两条路都走通并写回；② facade 401 只试一次、`retryable:false`（不死循环）；
 * ③ 每个失败相位都落 `wake_log`；④ 超时与空回复按可重投失败处理。
 */

import { describe, expect, it } from 'vitest';
import type { OrgEvent } from '@dsh/shared';

import type { WakeRoundInput } from './wake-loop.js';
import {
  buildWakePrompt,
  butlerPrincipal,
  createWakeRunner,
  retryableOf,
  type FacadeChatPort,
  type WakeLogPort,
  type WakeSessionPort,
} from './wake-runner.js';

const ORG = 'org-a';
const EVENT_ID = '01J9ZZZZZZZZZZZZZZZZZZZZZZ';

function event(over: Partial<OrgEvent> = {}): OrgEvent {
  return {
    event_id: EVENT_ID,
    type: 'org.morning',
    org_id: ORG,
    domain: 'org',
    subject_ref: 'org:org-a',
    occurred_at: '2026-12-04T10:00:00.000Z',
    principal: { type: 'service', id: 'svc:ticker' },
    ...over,
  } as OrgEvent;
}

function roundInput(over: Partial<WakeRoundInput> = {}): WakeRoundInput {
  return { event: event(), orgId: ORG, triggerEventId: EVENT_ID, deliveryCount: 1, ...over };
}

function harness(options: {
  resumed?: boolean;
  chat?: FacadeChatPort['chat'];
  openThrows?: boolean;
  appendThrows?: boolean;
  startThrows?: boolean;
  hangChat?: boolean;
  timeoutMs?: number;
  openError?: unknown;
  appendError?: unknown;
} = {}) {
  const calls: string[] = [];
  const turns: Array<{ role: string; content: string }> = [];
  const finished: Array<{
    wakeId: string;
    outcome: string;
    sessionId: string | null | undefined;
    reason: string | null | undefined;
    agentId: string | null | undefined;
    presetId: string | null | undefined;
  }> = [];

  const session: WakeSessionPort = {
    async openOrResume(input) {
      calls.push(`open:${input.orgId}:${input.principal}`);
      if (options.openError !== undefined) throw options.openError;
      if (options.openThrows === true) throw new Error('PG down');
      return { sessionId: 's-butler-1', resumed: options.resumed ?? false, agentId: 'agt_test', presetId: 'ps_test' };
    },
    async appendTurn(input) {
      calls.push(`append:${input.role}`);
      if (options.appendError !== undefined) throw options.appendError;
      if (options.appendThrows === true) throw new Error('write failed');
      turns.push({ role: input.role, content: input.content });
    },
  };

  const facade: FacadeChatPort = {
    async chat(input) {
      calls.push(`chat:${input.sessionId}`);
      if (options.hangChat === true) return new Promise(() => undefined);
      if (options.chat) return options.chat(input);
      return { ok: true, content: '今天不必行动。' };
    },
  };

  const wakeLog: WakeLogPort = {
    async start(input) {
      calls.push(`log:start:${input.orgId}`);
      if (options.startThrows === true) throw new Error('insert failed');
      return { wakeId: 'wake-1' };
    },
    async finish(wakeId, input) {
      calls.push(`log:finish:${input.outcome}`);
      finished.push({
        wakeId,
        outcome: input.outcome,
        sessionId: input.sessionId,
        reason: input.reason,
        agentId: input.agentId,
        presetId: input.presetId,
      });
    },
  };

  const errors: string[] = [];
  const runner = createWakeRunner({
    session,
    facade,
    wakeLog,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    onError: (error, context) => errors.push(`${context.phase}:${error.message}`),
  });

  return { runner, calls, turns, finished, errors };
}

describe('createWakeRunner · 正常两路', () => {
  it('新开会话：start → open → 写用户轮 → facade → 写助手轮 → finish(ok)', async () => {
    const h = harness();
    const result = await h.runner(roundInput());
    expect(result).toEqual({ outcome: 'ok', detail: 'session=s-butler-1' });
    expect(h.calls).toEqual([
      'log:start:org-a',
      'open:org-a:butler:org-a',
      'append:user',
      'chat:s-butler-1',
      'append:assistant',
      'log:finish:ok',
    ]);
    expect(h.turns[0]?.role).toBe('user');
    expect(h.turns[1]).toEqual({ role: 'assistant', content: '今天不必行动。' });
    expect(h.finished[0]).toEqual({
      wakeId: 'wake-1',
      outcome: 'ok',
      sessionId: 's-butler-1',
      reason: null,
      agentId: 'agt_test',
      presetId: 'ps_test',
    });
  });

  it('续接会话：resumed=true 时同样把装配归属带进 finish', async () => {
    const h = harness({ resumed: true });
    await h.runner(roundInput());
    expect(h.finished[0]?.agentId).toBe('agt_test');
    expect(h.finished[0]?.presetId).toBe('ps_test');
  });

  it('续接会话：resumed=true 时同样走完，且 sessionId 传给 facade', async () => {
    const h = harness({ resumed: true });
    const result = await h.runner(roundInput());
    expect(result.outcome).toBe('ok');
    expect(h.calls).toContain('chat:s-butler-1');
    expect(h.calls.filter((c) => c.startsWith('open:'))).toHaveLength(1);
  });

  it('prompt 里带足事件信息（org/type/event_id/主体/投递次数）', async () => {
    const h = harness();
    await h.runner(roundInput({ deliveryCount: 3 }));
    const prompt = h.turns[0]?.content ?? '';
    expect(prompt).toContain('org-a');
    expect(prompt).toContain('org.morning');
    expect(prompt).toContain(EVENT_ID);
    expect(prompt).toContain('org:org-a');
    expect(prompt).toContain('投递次数：3');
  });

  it('可注入 buildPrompt 覆盖默认文案', async () => {
    const h = harness();
    const runner = createWakeRunner({
      session: { async openOrResume() { return { sessionId: 's-1', resumed: false }; }, async appendTurn(i) { h.turns.push({ role: i.role, content: i.content }); } },
      facade: { async chat() { return { ok: true, content: 'ok' }; } },
      wakeLog: { async start() { return { wakeId: 'w-1' }; }, async finish() { return undefined; } },
      buildPrompt: () => '自定义提示',
    });
    await runner(roundInput());
    expect(h.turns[0]?.content).toBe('自定义提示');
  });
});

describe('createWakeRunner · facade 失败不死循环', () => {
  it('401 只调一次 facade，retryable:false，落 wake_log failed', async () => {
    const h = harness({ chat: async () => ({ ok: false, status: 401, code: 'UNAUTHORIZED' }) });
    const result = await h.runner(roundInput());
    expect(result).toEqual({ outcome: 'failed', reason: 'facade-401-UNAUTHORIZED', retryable: false });
    expect(h.calls.filter((c) => c.startsWith('chat:'))).toHaveLength(1);
    expect(h.finished[0]?.outcome).toBe('failed');
  });

  it('403 同样 retryable:false', async () => {
    const h = harness({ chat: async () => ({ ok: false, status: 403, code: 'FORBIDDEN_POLICY' }) });
    const result = await h.runner(roundInput());
    expect(result).toEqual({ outcome: 'failed', reason: 'facade-403-FORBIDDEN_POLICY', retryable: false });
  });

  it('503 可重投（retryable:true）', async () => {
    const h = harness({ chat: async () => ({ ok: false, status: 503, code: 'UPSTREAM_UNAVAILABLE' }) });
    const result = await h.runner(roundInput());
    expect(result.outcome).toBe('failed');
    if (result.outcome === 'failed') expect(result.retryable).toBe(true);
  });

  it('facade 抛错 → facade-error 且可重投', async () => {
    const h = harness({
      chat: async () => {
        throw new Error('ECONNRESET');
      },
    });
    const result = await h.runner(roundInput());
    expect(result).toEqual({ outcome: 'failed', reason: 'facade-error', retryable: true });
    expect(h.errors).toContain('facade:ECONNRESET');
  });

  it('空回复当失败（可重投），不写空助手轮', async () => {
    const h = harness({ chat: async () => ({ ok: true, content: '   ' }) });
    const result = await h.runner(roundInput());
    expect(result).toEqual({ outcome: 'failed', reason: 'facade-empty-reply', retryable: true });
    expect(h.turns.filter((t) => t.role === 'assistant')).toHaveLength(0);
  });
});

describe('createWakeRunner · 各相位失败都落账', () => {
  it('wake_log.start 失败 → 直接 failed（无 wakeId 没法 finish），可重投', async () => {
    const h = harness({ startThrows: true });
    const result = await h.runner(roundInput());
    expect(result).toEqual({ outcome: 'failed', reason: 'wake-log-start-failed', retryable: true });
    expect(h.calls).toEqual(['log:start:org-a']);
    expect(h.finished).toHaveLength(0);
  });

  it('会话打不开 → finish(failed, sessionId=null)', async () => {
    const h = harness({ openThrows: true });
    const result = await h.runner(roundInput());
    expect(result).toEqual({ outcome: 'failed', reason: 'session-open-failed', retryable: true });
    expect(h.finished[0]).toEqual({
      wakeId: 'wake-1',
      outcome: 'failed',
      sessionId: null,
      reason: 'session-open-failed:UNKNOWN:PG down',
      agentId: null,
      presetId: null,
    });
  });

  it('写回失败 → session-write-failed，且不调 facade', async () => {
    const h = harness({ appendThrows: true });
    const result = await h.runner(roundInput());
    expect(result).toEqual({ outcome: 'failed', reason: 'session-write-failed', retryable: true });
    expect(h.calls.filter((c) => c.startsWith('chat:'))).toHaveLength(0);
    expect(h.finished[0]?.outcome).toBe('failed');
  });

  it('超时 → facade-error（可重投），不会永远挂着', async () => {
    const h = harness({ hangChat: true, timeoutMs: 50 });
    const result = await h.runner(roundInput());
    expect(result.outcome).toBe('failed');
    if (result.outcome === 'failed') {
      expect(result.reason).toBe('facade-error');
      expect(result.retryable).toBe(true);
    }
  });
});

describe('I46：reason 落账 / 归属列留空 / 一次投递一行', () => {
  const codedError = (code: string, message: string): Error & { code: string } => {
    const error = new Error(message) as Error & { code: string };
    error.code = code;
    return error;
  };

  it('会话打开失败：wake_log.reason 含上游码与 message，返回结论仍用短标签', async () => {
    const h = harness({ openError: codedError('INITIALIZE_FAILED', 'no adapter registered for provider "dsh-echo"') });
    const result = await h.runner(roundInput());
    expect(result).toEqual({ outcome: 'failed', reason: 'session-open-failed', retryable: true });
    expect(h.finished[0]?.reason).toContain('INITIALIZE_FAILED');
    expect(h.finished[0]?.reason).toContain('no adapter registered for provider "dsh-echo"');
    expect(h.finished[0]?.agentId).toBeNull();
    expect(h.finished[0]?.presetId).toBeNull();
  });

  it('写回失败：reason 带上游码与 message（BUTLER_SESSION_TURN_FAILED 之类）', async () => {
    const h = harness({ appendError: codedError('BUTLER_SESSION_TURN_FAILED', '引擎流内错误：provider 未注册') });
    const result = await h.runner(roundInput());
    expect(result.outcome).toBe('failed');
    expect(h.finished[0]?.reason).toContain('BUTLER_SESSION_TURN_FAILED');
    expect(h.finished[0]?.reason).toContain('引擎流内错误：provider 未注册');
  });

  it('facade 非 2xx：reason 带上上游 message（码仍进短标签）', async () => {
    const h = harness({
      chat: async () => ({ ok: false, status: 503, code: 'UPSTREAM_UNAVAILABLE', message: 'engine busy' }),
    });
    const result = await h.runner(roundInput());
    expect(result).toEqual({
      outcome: 'failed',
      reason: 'facade-503-UPSTREAM_UNAVAILABLE',
      retryable: true,
    });
    expect(h.finished[0]?.reason).toContain('facade-503-UPSTREAM_UNAVAILABLE');
    expect(h.finished[0]?.reason).toContain('engine busy');
  });

  it('一次投递只落一行账：start 一次、finish 一次（成功与失败各验）', async () => {
    const ok = harness();
    await ok.runner(roundInput());
    expect(ok.calls.filter((c) => c.startsWith('log:start:'))).toHaveLength(1);
    expect(ok.finished).toHaveLength(1);

    const bad = harness({ appendThrows: true });
    await bad.runner(roundInput());
    expect(bad.calls.filter((c) => c.startsWith('log:start:'))).toHaveLength(1);
    expect(bad.finished).toHaveLength(1);
  });
});

describe('小件', () => {
  it('butlerPrincipal 是 `butler:<org>`', () => {
    expect(butlerPrincipal('org-a')).toBe('butler:org-a');
  });

  it('retryableOf：401/403 不重投，其余重投', () => {
    expect(retryableOf('facade-401-UNAUTHORIZED')).toBe(false);
    expect(retryableOf('facade-403-FORBIDDEN_POLICY')).toBe(false);
    expect(retryableOf('facade-503-UPSTREAM_UNAVAILABLE')).toBe(true);
    expect(retryableOf(undefined)).toBe(true);
  });

  it('buildWakePrompt 不含 idempotency/causation 时不输出对应行', () => {
    const prompt = buildWakePrompt(roundInput());
    expect(prompt).not.toContain('幂等键');
    expect(prompt).not.toContain('因果 id');
  });

  it('timeoutMs 非法时装配期就抛', () => {
    expect(() =>
      createWakeRunner({
        session: { async openOrResume() { return { sessionId: 's', resumed: false }; }, async appendTurn() {} },
        facade: { async chat() { return { ok: true, content: 'x' }; } },
        wakeLog: { async start() { return { wakeId: 'w' }; }, async finish() {} },
        timeoutMs: 0,
      }),
    ).toThrow(/timeoutMs/);
  });
});
