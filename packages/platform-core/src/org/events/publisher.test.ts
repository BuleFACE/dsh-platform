import { describe, expect, it } from 'vitest';
import { generateUlid, type OrgEvent } from '@dsh/shared';
import { OrgEventPublisher, jetStreamOf, type JetStreamPublishLike } from './publisher.js';

const encoder = new TextEncoder();

interface Call {
  subject: string;
  payload: string;
  msgID?: string;
  timeout?: number;
}

interface FakeJs extends JetStreamPublishLike {
  calls: Call[];
  seq: number;
  duplicate?: boolean;
  failTimes?: number;
}

function fakeJs(): FakeJs {
  const js: FakeJs = {
    calls: [],
    seq: 0,
    async publish(subject, payload, options) {
      js.calls.push({
        subject,
        payload: new TextDecoder().decode(payload),
        ...(options?.msgID === undefined ? {} : { msgID: options.msgID }),
        ...(options?.timeout === undefined ? {} : { timeout: options.timeout }),
      });
      if ((js.failTimes ?? 0) > 0) {
        js.failTimes = (js.failTimes ?? 0) - 1;
        throw new Error('nats publish timeout');
      }
      js.seq += 1;
      return js.duplicate === true ? { seq: js.seq, duplicate: true } : { seq: js.seq };
    },
  };
  return js;
}

function event(over: Partial<OrgEvent> = {}): OrgEvent {
  return {
    event_id: generateUlid(1_700_000_000_000),
    type: 'org.morning',
    org_id: 'org-a',
    domain: 'org',
    subject_ref: 'org:org-a',
    occurred_at: '2026-12-05T01:00:00.000Z',
    principal: { type: 'agent', id: 'agt_butler1' },
    ...over,
  };
}

function publisher(js: FakeJs, options: Parameters<typeof buildOptions>[0] = {}) {
  const sleeps: number[] = [];
  const p = new OrgEventPublisher(async () => js, buildOptions(options, sleeps));
  return { p, sleeps };
}

function buildOptions(
  options: { attempts?: number; timeoutMs?: number; msgIdFrom?: 'event_id' | 'idempotency_key'; backoffMs?: number },
  sleeps: number[] = [],
) {
  return {
    ...options,
    sleep: async (ms: number) => {
      sleeps.push(ms);
    },
  };
}

describe('OrgEventPublisher 发布（B29-I31）', () => {
  it('合法事件：subject 由信封推导，Msg-Id=event_id，payload 原样即事件', async () => {
    const js = fakeJs();
    const { p } = publisher(js);
    const ev = event();
    const result = await p.publish(ev);

    expect(result).toMatchObject({ ok: true, eventId: ev.event_id, duplicate: false, attempts: 1 });
    if (result.ok) expect(result.subject).toBe('dsh.org.org-a.org.morning');
    expect(js.calls).toHaveLength(1);
    expect(js.calls[0]!.subject).toBe('dsh.org.org-a.org.morning');
    expect(js.calls[0]!.msgID).toBe(ev.event_id);
    expect(js.calls[0]!.timeout).toBe(5_000);
    expect(JSON.parse(js.calls[0]!.payload)).toEqual(ev);
  });

  it('不改写事件：occurred_at / 可选字段原样，不补键不删键', async () => {
    const js = fakeJs();
    const { p } = publisher(js);
    const ev = event({ idempotency_key: 'schedule:sch_1:2026-12-05T01:00:00.000Z', causation_id: generateUlid() });
    await p.publish(ev);
    expect(JSON.parse(js.calls[0]!.payload)).toEqual(ev);
  });

  it('非法事件不发，回结构化原因', async () => {
    const js = fakeJs();
    const { p } = publisher(js);
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ ...event(), org_id: '' }, 'empty_field'],
      [{ ...event(), domain: 'task' }, 'domain_type_mismatch'],
      [{ ...event(), event_id: 'not-a-ulid' }, 'bad_ulid'],
      [{ ...event(), org_id: 'org.a' }, 'bad_org_id'],
      [{ ...event(), occurred_at: '2026-12-05 01:00:00' }, 'bad_time'],
      [{ ...event(), principal: { type: 'robot', id: 'x' } }, 'unknown_principal_type'],
    ];
    for (const [bad, reason] of cases) {
      const result = await p.publish(bad);
      expect(result).toMatchObject({ ok: false, reason: 'invalid', validationError: reason, attempts: 0 });
    }
    expect(js.calls).toHaveLength(0);
  });

  it('非对象入参也不发', async () => {
    const js = fakeJs();
    const { p } = publisher(js);
    expect(await p.publish(null)).toMatchObject({ ok: false, reason: 'invalid' });
    expect(await p.publish({ hello: 'world' })).toMatchObject({ ok: false, reason: 'invalid' });
    expect(js.calls).toHaveLength(0);
  });

  it('publish 抖动：退避重试，同 event_id 重发（server 侧靠 Msg-Id 去重）', async () => {
    const js = fakeJs();
    js.failTimes = 2;
    const { p, sleeps } = publisher(js);
    const ev = event();
    const result = await p.publish(ev);

    expect(result).toMatchObject({ ok: true, attempts: 3 });
    expect(sleeps).toEqual([100, 200]);
    expect(js.calls.map((c) => c.msgID)).toEqual([ev.event_id, ev.event_id, ev.event_id]);
  });

  it('重试用尽：ok=false，attempts=3，不抛异常', async () => {
    const js = fakeJs();
    js.failTimes = 99;
    const { p, sleeps } = publisher(js);
    const result = await p.publish(event());
    expect(result).toMatchObject({ ok: false, reason: 'publish-failed', attempts: 3 });
    if (!result.ok) expect(result.detail).toContain('nats publish timeout');
    expect(sleeps).toEqual([100, 200]);
  });

  it('server 判定重复投递时透出 duplicate=true', async () => {
    const js = fakeJs();
    js.duplicate = true;
    const { p } = publisher(js);
    const result = await p.publish(event());
    expect(result).toMatchObject({ ok: true, duplicate: true });
  });

  it('msgIdFrom=idempotency_key：有键用键，无键明确拒绝而不是退回 event_id', async () => {
    const js = fakeJs();
    const { p } = publisher(js, { msgIdFrom: 'idempotency_key' });
    const withKey = event({ idempotency_key: 'tick:sch_1:1700000000' });
    const ok = await p.publish(withKey);
    expect(ok.ok).toBe(true);
    expect(js.calls[0]!.msgID).toBe('tick:sch_1:1700000000');

    const withoutKey = event();
    const rejected = await p.publish(withoutKey);
    expect(rejected).toMatchObject({ ok: false, reason: 'missing-idempotency-key', attempts: 0 });
    expect(js.calls).toHaveLength(1);
  });

  it('默认口径下两条「同业务不同 event_id」的事件 Msg-Id 不同（逻辑去重归 I33）', async () => {
    const js = fakeJs();
    const { p } = publisher(js);
    const key = 'tick:sch_1:1700000000';
    await p.publish(event({ idempotency_key: key }));
    await p.publish(event({ idempotency_key: key }));
    expect(js.calls[0]!.msgID).not.toBe(js.calls[1]!.msgID);
  });

  it('provider 惰性：构造不取 client，每次 publish 取一次可抛；provider 抛错归 publish-failed', async () => {
    let calls = 0;
    const js = fakeJs();
    const p = new OrgEventPublisher(
      async () => {
        calls += 1;
        if (calls === 1) throw new Error('connection closed');
        return js;
      },
      { attempts: 2, sleep: async () => {} },
    );
    expect(calls).toBe(0);
    const result = await p.publish(event());
    expect(result).toMatchObject({ ok: true, attempts: 2 });
    expect(calls).toBe(2);
  });

  it('subjectOf 与 publish 一致，且永远落在 dsh.org. 前缀下', async () => {
    const js = fakeJs();
    const { p } = publisher(js);
    const ev = event({ type: 'business.project-risk', domain: 'business', org_id: 'org-b' });
    expect(p.subjectOf(ev)).toBe('dsh.org.org-b.business.project-risk');
    const result = await p.publish(ev);
    if (result.ok) expect(result.subject).toBe(p.subjectOf(ev));
  });

  it('并发发布互不串：两条事件各自 subject 与 msgID', async () => {
    const js = fakeJs();
    const { p } = publisher(js);
    const a = event({ org_id: 'org-a' });
    const b = event({ type: 'task.created', domain: 'task', org_id: 'org-b', subject_ref: 'task:tsk_1' });
    await Promise.all([p.publish(a), p.publish(b)]);
    const subjects = js.calls.map((c) => c.subject).sort();
    expect(subjects).toEqual(['dsh.org.org-a.org.morning', 'dsh.org.org-b.task.created']);
    expect(new Set(js.calls.map((c) => c.msgID)).size).toBe(2);
  });

  it('构造参数校验：attempts / timeoutMs 必须正整数', () => {
    const js = fakeJs();
    expect(() => new OrgEventPublisher(async () => js, { attempts: 0 })).toThrow(/attempts 非法/);
    expect(() => new OrgEventPublisher(async () => js, { timeoutMs: 0 })).toThrow(/timeoutMs 非法/);
  });

  it('jetStreamOf：把连接对象包成 provider（沿用其 jetstream()）', async () => {
    const js = fakeJs();
    let asked = 0;
    const provider = jetStreamOf({
      jetstream: () => {
        asked += 1;
        return js;
      },
    });
    expect(asked).toBe(0);
    const p = new OrgEventPublisher(provider);
    await p.publish(event());
    expect(asked).toBe(1);
    expect(js.calls).toHaveLength(1);
  });

  it('payload 是 UTF-8 字节而不是字符串（publish 契约）', async () => {
    const js = fakeJs();
    let payloadKind = '';
    const p = new OrgEventPublisher(async () => ({
      async publish(subject: string, payload: Uint8Array) {
        payloadKind = payload instanceof Uint8Array ? 'uint8' : typeof payload;
        return { seq: 1 };
      },
    }));
    await p.publish(event({ subject_ref: '组织:组织一' }));
    expect(payloadKind).toBe('uint8');
    expect(encoder.encode('x')).toBeInstanceOf(Uint8Array);
    expect(js.calls).toHaveLength(0);
  });
});
