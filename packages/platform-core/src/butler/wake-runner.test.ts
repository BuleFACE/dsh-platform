/**
 * B29-I44 / B30-I49 · `createWakeRunner` 单测。
 *
 * 这一层只关心「步骤顺序 + 结论怎么算 + 失败怎么判」：
 *
 *   ① wake_log.start → ② 开/续接会话 → ③ 跑一轮（prompt 作 user 轮，正文取 stream.done.text）
 *   → ④ wake_log.finish
 *
 * I49 的改动在这份测试里是**断言的主体**：
 *   - 一次唤醒**只有一次模型调用**（③ 那一次），不存在 ④ `facade.chat` 与 ⑤ `appendTurn(assistant)`；
 *   - 空正文判 `WAKE_EMPTY_REPLY` 失败，不许静默当成功。
 */

import { describe, expect, it } from 'vitest';

import type { OrgEvent } from '@dsh/shared';

import {
  buildWakePrompt,
  createWakeRunner,
  MAX_WAKE_REASON_LENGTH,
  retryableOf,
  WAKE_EMPTY_REPLY,
  type WakeLogPort,
  type WakeSessionPort,
  type WakeRunnerOptions,
} from './wake-runner.js';
import type { WakeRoundInput } from './wake-loop.js';

const ORG = 'org-a';
const EVENT_ID = 'evt-1';
const SESSION_ID = 's-butler-1';
const AGENT_ID = 'agt_01M952QRKE5JV0B606THEWJJT5';
const PRESET_ID = 'ps_01M952QRK5Y2QGWJRG8PJ3PYHD';

function event(over: Partial<OrgEvent> = {}): OrgEvent {
  return {
    event_id: EVENT_ID,
    org_id: ORG,
    type: 'session.opened',
    domain: 'business',
    subject_ref: 'session:s-1',
    occurred_at: '2026-12-06T02:00:00.000Z',
    idempotency_key: 'idem-1',
    causation_id: 'cause-1',
    ...over,
  } as unknown as OrgEvent;
}

function input(over: Partial<WakeRoundInput> = {}): WakeRoundInput {
  return { event: event(), orgId: ORG, triggerEventId: EVENT_ID, deliveryCount: 1, ...over };
}

/** 会话替身：三个方法各自记调用序列，并可按需抛错 / 回指定正文。 */
function harness(over: {
  openError?: Error;
  turnError?: Error;
  replyText?: string;
  startError?: Error;
  finishError?: Error;
  resumed?: boolean;
} = {}) {
  const calls: string[] = [];
  const turns: Array<{ sessionId: string; orgId: string; principal: string; content: string; triggerEventId: string }> = [];
  const finishes: Array<Record<string, unknown>> = [];
  const errors: Array<{ message: string; phase: string }> = [];

  const session: WakeSessionPort = {
    async openOrResume(request) {
      calls.push(`open:${request.orgId}:${request.triggerEventId}`);
      if (over.openError !== undefined) throw over.openError;
      return { sessionId: SESSION_ID, resumed: over.resumed ?? false, agentId: AGENT_ID, presetId: PRESET_ID };
    },
    async appendTurn(request) {
      calls.push(`turn:${request.content.includes('被唤醒') ? 'prompt' : 'raw'}`);
      turns.push(request);
      if (over.turnError !== undefined) throw over.turnError;
      return { replyText: over.replyText ?? '今天不必行动。' };
    },
  };

  const wakeLog: WakeLogPort = {
    async start(request) {
      calls.push(`start:${request.triggerEventId}`);
      if (over.startError !== undefined) throw over.startError;
      return { wakeId: 'wake-1' };
    },
    async finish(wakeId, request) {
      calls.push(`finish:${request.outcome}`);
      finishes.push({ wakeId, ...request });
      if (over.finishError !== undefined) throw over.finishError;
      return undefined;
    },
  };

  const options: WakeRunnerOptions = {
    session,
    wakeLog,
    onError: (error, context) => errors.push({ message: error.message, phase: context.phase }),
  };
  return { runner: createWakeRunner(options), calls, turns, finishes, errors };
}

function codeError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

describe('createWakeRunner · 四步链路（I49）', () => {
  it('新开会话：start → openOrResume → 跑一轮(user) → finish(ok)，只一次模型调用', async () => {
    const h = harness();
    const result = await h.runner(input());

    expect(result).toEqual({ outcome: 'ok', detail: `session=${SESSION_ID}` });
    expect(h.calls).toEqual([
      `start:${EVENT_ID}`,
      `open:${ORG}:${EVENT_ID}`,
      'turn:prompt',
      'finish:ok',
    ]);
    // ③ 只有一轮、且只能是 user：I49 已删掉 ⑤ appendTurn(assistant)
    expect(h.turns).toHaveLength(1);
    expect(h.turns[0]).toMatchObject({ sessionId: SESSION_ID, orgId: ORG, principal: `butler:${ORG}`, triggerEventId: EVENT_ID });
  });

  it('续接已有会话：同样一条链路，resumed 不影响步骤', async () => {
    const h = harness({ resumed: true });
    expect(await h.runner(input())).toEqual({ outcome: 'ok', detail: `session=${SESSION_ID}` });
    expect(h.calls).toEqual([`start:${EVENT_ID}`, `open:${ORG}:${EVENT_ID}`, 'turn:prompt', 'finish:ok']);
  });

  it('prompt 里带事件信封关键字段（org/type/event_id/主体/投递次数）', async () => {
    const h = harness();
    await h.runner(input({ deliveryCount: 3 }));

    const content = h.turns[0]?.content ?? '';
    for (const needle of [ORG, 'session.opened', EVENT_ID, 'session:s-1', '3', 'domain=business']) {
      expect(content).toContain(needle);
    }
    expect(content).toContain('不要复述本提示');
  });

  it('可注入 buildPrompt 覆盖缺省 prompt', async () => {
    const h = harness();
    const runner = createWakeRunner({
      session: {
        async openOrResume() {
          return { sessionId: SESSION_ID, resumed: true, agentId: AGENT_ID, presetId: PRESET_ID };
        },
        async appendTurn(request) {
          h.turns.push(request);
          return { replyText: 'ok' };
        },
      },
      wakeLog: {
        async start() {
          return { wakeId: 'wake-1' };
        },
        async finish() {
          return undefined;
        },
      },
      buildPrompt: () => '自定义 prompt',
    });
    await runner(input());
    expect(h.turns[0]?.content).toBe('自定义 prompt');
  });

  it('wake_log 落账带归属 agent/preset，成功时 reason 为 NULL', async () => {
    const h = harness();
    await h.runner(input());
    expect(h.finishes).toHaveLength(1);
    expect(h.finishes[0]).toMatchObject({
      wakeId: 'wake-1',
      outcome: 'ok',
      sessionId: SESSION_ID,
      reason: null,
      agentId: AGENT_ID,
      presetId: PRESET_ID,
    });
  });
});

describe('createWakeRunner · 失败判定', () => {
  it('① 记账失败：不进会话、按可重投失败回', async () => {
    const h = harness({ startError: new Error('pg 挂了') });
    expect(await h.runner(input())).toEqual({ outcome: 'failed', reason: 'wake-log-start-failed', retryable: true });
    expect(h.calls).toEqual([`start:${EVENT_ID}`]);
    expect(h.errors).toHaveLength(1);
    expect(h.errors[0]?.phase).toBe('wake-log');
  });

  it('② 开会话失败：finish(failed) 带上游码，sessionId 与归属全 NULL', async () => {
    const h = harness({ openError: codeError('BUTLER_SESSION_UNAVAILABLE', '上游 503') });
    const result = await h.runner(input());

    expect(result).toEqual({ outcome: 'failed', reason: 'session-open-failed', retryable: true });
    expect(h.finishes[0]).toMatchObject({ outcome: 'failed', sessionId: null, agentId: null, presetId: null });
    expect(String(h.finishes[0]?.reason)).toContain('session-open-failed:BUTLER_SESSION_UNAVAILABLE');
    expect(h.calls).not.toContain('turn:prompt');
  });

  it('③ 跑一轮失败（构建 #16 的 MISSING_INPUT 形态）：finish(failed) 带 sessionId', async () => {
    const h = harness({
      turnError: codeError('BUTLER_SESSION_TURN_FAILED', '管家会话写回失败（上游 MISSING_INPUT）：turn.input 为必填非空字符串'),
    });
    const result = await h.runner(input());

    expect(result).toEqual({ outcome: 'failed', reason: 'session-write-failed', retryable: true });
    expect(h.finishes[0]).toMatchObject({ outcome: 'failed', sessionId: SESSION_ID, agentId: AGENT_ID, presetId: PRESET_ID });
    expect(String(h.finishes[0]?.reason)).toContain('MISSING_INPUT');
  });

  it('③ 空正文 → WAKE_EMPTY_REPLY（不许静默当成功）', async () => {
    const h = harness({ replyText: '   ' });
    const result = await h.runner(input());

    expect(result).toEqual({ outcome: 'failed', reason: WAKE_EMPTY_REPLY, retryable: true });
    expect(h.finishes[0]).toMatchObject({ outcome: 'failed', sessionId: SESSION_ID, reason: WAKE_EMPTY_REPLY });
  });

  it('401/403 不重投：retryable=false', async () => {
    const h = harness({
      turnError: codeError('BUTLER_SESSION_UNAUTHORIZED', '令牌无效（上游 401）'),
    });
    const result = await h.runner(input());

    expect(result.outcome).toBe('failed');
    expect(result).toMatchObject({ retryable: false });
  });

  it('finish 自身失败不影响结论（只记一行，不抛）', async () => {
    const h = harness({ finishError: new Error('pg 又挂了') });
    expect(await h.runner(input())).toEqual({ outcome: 'ok', detail: `session=${SESSION_ID}` });
    expect(h.errors.map((entry) => entry.phase)).toEqual(['wake-log']);
  });

  it('上游 message 超长按上限截断（尾标 truncated）', async () => {
    const h = harness({ turnError: codeError('BUTLER_SESSION_TURN_FAILED', 'x'.repeat(MAX_WAKE_REASON_LENGTH + 200)) });
    await h.runner(input());

    const reason = String(h.finishes[0]?.reason);
    expect(reason.length).toBeLessThanOrEqual(MAX_WAKE_REASON_LENGTH + '…(truncated)'.length);
    expect(reason.endsWith('…(truncated)')).toBe(true);
  });

  it('runner 永不抛：会话替身抛非 Error 值也能归成 failed', async () => {
    const h = harness({ turnError: 'boom' as unknown as Error });
    const result = await h.runner(input());
    expect(result.outcome).toBe('failed');
  });

  it('超时：appendTurn 挂住按 failed 回（可重投），不永远阻塞', async () => {
    const runner = createWakeRunner({
      session: {
        async openOrResume() {
          return { sessionId: SESSION_ID, resumed: false, agentId: AGENT_ID, presetId: PRESET_ID };
        },
        appendTurn() {
          return new Promise<{ replyText: string }>(() => undefined);
        },
      },
      wakeLog: { async start() { return { wakeId: 'wake-1' }; }, async finish() { return undefined; } },
      timeoutMs: 20,
    });

    const result = await runner(input());
    expect(result).toMatchObject({ outcome: 'failed', reason: 'session-write-failed' });
  });

  it('timeoutMs 非法直接拒绝装配', () => {
    expect(() =>
      createWakeRunner({
        session: {} as WakeSessionPort,
        wakeLog: {} as WakeLogPort,
        timeoutMs: 0,
      }),
    ).toThrow(/timeoutMs/);
  });
});

describe('buildWakePrompt', () => {
  it('缺省 prompt 只摊平事实、不写业务规则', () => {
    const prompt = buildWakePrompt(input());
    expect(prompt).toContain('事件类型：session.opened');
    expect(prompt).toContain(`事件 id：${EVENT_ID}`);
    expect(prompt).toContain('幂等键：idem-1');
    expect(prompt).toContain('因果 id：cause-1');
  });

  it('可选字段缺失时不出现空行标签', () => {
    const prompt = buildWakePrompt(
      input({ event: event({ idempotency_key: undefined, causation_id: undefined }) }),
    );
    expect(prompt).not.toContain('幂等键');
    expect(prompt).not.toContain('因果 id');
  });
});

describe('retryableOf', () => {
  it('只有权限/令牌类不重投，其余（含未知）都重投', () => {
    expect(retryableOf(undefined)).toBe(true);
    expect(retryableOf('session-write-failed:BUTLER_SESSION_UNAUTHORIZED:401')).toBe(false);
    expect(retryableOf('session-write-failed:BUTLER_SESSION_TURN_FAILED:boom')).toBe(true);
    expect(retryableOf('session-open-failed:BUTLER_SESSION_UNAVAILABLE:503')).toBe(true);
    expect(retryableOf(WAKE_EMPTY_REPLY)).toBe(true);
  });
});
