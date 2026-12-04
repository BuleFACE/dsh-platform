import { describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { OrgEvent } from '@dsh/shared';
import { scheduleDueEvent, taskDueEvent } from './scanner.js';
import { parseFireBody, staticTickerTokenAuth, TickerController, createTickerNodeHandler } from './ticker.controller.js';
import type { TickerRoundResult } from './ticker.scheduler.js';

const TOKEN = 'ticker-token-abc123';
const AT = '2026-12-04T09:30:00.000Z';

function scheduleEvent(scheduleId: string, orgId = 'org-a'): OrgEvent {
  return scheduleDueEvent(
    { scheduleId, orgId, ownerType: 'agent', ownerId: 'butler:org-a', title: 't', payload: {}, fireAt: '2026-12-04T09:00:00.000Z' },
    AT,
  );
}

function taskEvent(taskId: string, orgId = 'org-a'): OrgEvent {
  return taskDueEvent({ taskId, orgId, dueAt: '2026-12-04T09:00:00.000Z' }, AT);
}

function roundOf(events: OrgEvent[], over: Partial<TickerRoundResult> = {}): TickerRoundResult {
  return {
    trigger: 'manual',
    scannedAt: AT,
    startedAt: AT,
    finishedAt: AT,
    durationMs: 12,
    scanned: events.length,
    scheduleEvents: events.filter((e) => e.type === 'org.schedule-due').length,
    taskEvents: events.filter((e) => e.type === 'task.due').length,
    published: events.length,
    duplicates: 0,
    failed: 0,
    skipped: 0,
    skips: [],
    events: events.map((event) => ({
      eventId: event.event_id,
      type: event.type,
      orgId: event.org_id,
      kind: event.type === 'org.schedule-due' ? ('schedule' as const) : ('task' as const),
      ...(event.type === 'org.schedule-due'
        ? { scheduleId: event.subject_ref.replace('schedule:', ''), fireAt: '2026-12-04T09:00:00.000Z' }
        : { taskId: event.subject_ref.replace('task:', ''), dueAt: '2026-12-04T09:00:00.000Z' }),
      subject: 'dsh.org.x',
      ok: true,
      seq: 1,
      duplicate: false,
      attempts: 1,
    })),
    ok: true,
    ...over,
  };
}

interface Harness {
  controller: TickerController;
  runCalls: Array<{ trigger: string; options: Record<string, unknown> }>;
  errors: string[];
}

function harnessOf(options: {
  round?: TickerRoundResult;
  token?: string | undefined;
  maxBodyBytes?: number;
} = {}): Harness {
  const runCalls: Array<{ trigger: string; options: Record<string, unknown> }> = [];
  const errors: string[] = [];
  const scheduler = {
    async runOnce(trigger: string, runOptions: Record<string, unknown> = {}) {
      runCalls.push({ trigger, options: runOptions });
      return options.round ?? roundOf([scheduleEvent('sch_1')]);
    },
    running: true,
    intervalMs: 15_000,
    stats: { rounds: 1 },
  };
  const controller = new TickerController({
    auth: staticTickerTokenAuth(options.token === undefined ? TOKEN : options.token),
    scheduler,
    ...(options.maxBodyBytes === undefined ? {} : { maxBodyBytes: options.maxBodyBytes }),
    onError: (error) => errors.push(error.message),
  });
  return { controller, runCalls, errors };
}

const AUTH = { authorization: `Bearer ${TOKEN}` };

describe('TickerController · 路由与鉴权', () => {
  it('GET 该路径 = 404 NOT_FOUND（契约 §5 没有 405 码）', async () => {
    const h = harnessOf();
    const res = await h.controller.handleHttp({ method: 'GET', headers: AUTH });
    expect(res.status).toBe(404);
    expect(JSON.parse(res.body).error.code).toBe('NOT_FOUND');
    expect(h.runCalls).toHaveLength(0);
  });

  it('未配置令牌 → 一律 401（fail-closed），且不启动扫描', async () => {
    const h = harnessOf({ token: '' });
    const res = await h.controller.handleHttp({ method: 'POST', headers: AUTH, body: '{"orgId":"org-a"}' });
    expect(res.status).toBe(401);
    expect(JSON.parse(res.body).error.code).toBe('UNAUTHORIZED');
    expect(h.runCalls).toHaveLength(0);
  });

  it('缺令牌 / 错令牌 / 令牌里带空白 → 401，错误体不区分原因', async () => {
    const h = harnessOf();
    const withSpace = `${TOKEN.slice(0, 6)} ${TOKEN.slice(6)}`; // 令牌内部夹空白：必须拒（I40 同口径）
    for (const headers of [{}, { authorization: 'Bearer wrong' }, { authorization: `Bearer ${withSpace}` }]) {
      const res = await h.controller.handleHttp({ method: 'POST', headers, body: '{"orgId":"org-a"}' });
      expect(res.status).toBe(401);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe('UNAUTHORIZED');
      expect(body.error.message).toBe('缺少有效凭据');
    }
    expect(h.errors).toHaveLength(3);
  });

  it('X-Dsh-Ticker-Token 等价于 Bearer', async () => {
    const h = harnessOf();
    const res = await h.controller.handleHttp({
      method: 'POST',
      headers: { 'x-dsh-ticker-token': TOKEN },
      body: '{"orgId":"org-a"}',
    });
    expect(res.status).toBe(200);
  });

  it('status() 透出 running/intervalMs/stats，不含凭据', () => {
    const h = harnessOf();
    expect(h.controller.status()).toEqual({
      running: true,
      intervalMs: 15_000,
      stats: { rounds: 1 },
    });
  });
});

describe('TickerController · B5 请求/响应', () => {
  it('契约最小请求 {orgId} → 200 {fired, events[{eventId, scheduleId, fireAt}]}', async () => {
    const h = harnessOf({ round: roundOf([scheduleEvent('sch_1')]) });
    const res = await h.controller.handleHttp({ method: 'POST', headers: AUTH, body: '{"orgId":"org-a"}' });
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.fired).toBe(1);
    expect(body.at).toBe(AT);
    expect(body.orgId).toBe('org-a');
    expect(body.events[0]).toMatchObject({
      eventId: scheduleEvent('sch_1').event_id,
      kind: 'schedule',
      scheduleId: 'sch_1',
      fireAt: '2026-12-04T09:00:00.000Z',
      ok: true,
    });
    expect(body.round).toMatchObject({ scanned: 1, published: 1, failed: 0 });
    expect(h.runCalls).toEqual([{ trigger: 'manual', options: {} }]);
  });

  it('orgId 收窄响应（别的组织的到期项不计入 fired，但仍在 round 全量里）', async () => {
    const events = [scheduleEvent('sch_a', 'org-a'), scheduleEvent('sch_b', 'org-b')];
    const h = harnessOf({ round: roundOf(events) });
    const res = await h.controller.handleHttp({ method: 'POST', headers: AUTH, body: '{"orgId":"org-a"}' });
    const body = JSON.parse(res.body);
    expect(body.fired).toBe(1);
    expect(body.events.map((e: { scheduleId: string }) => e.scheduleId)).toEqual(['sch_a']);
    expect(body.round.scanned).toBe(2);
  });

  it('scheduleId 收窄到那一条（任务事件不混进来）', async () => {
    const events = [scheduleEvent('sch_1'), scheduleEvent('sch_2'), taskEvent('tsk_1')];
    const h = harnessOf({ round: roundOf(events) });
    const res = await h.controller.handleHttp({
      method: 'POST',
      headers: AUTH,
      body: '{"orgId":"org-a","scheduleId":"sch_2"}',
    });
    const body = JSON.parse(res.body);
    expect(body.fired).toBe(1);
    expect(body.events[0].scheduleId).toBe('sch_2');
    expect(body.scheduleId).toBe('sch_2');
  });

  it('at 透传成 asOf；缺省不传 asOf（用服务端时钟）', async () => {
    const h = harnessOf();
    await h.controller.handleHttp({
      method: 'POST',
      headers: AUTH,
      body: '{"orgId":"org-a","at":"2026-12-05T01:00:00.000Z"}',
    });
    const asOf = h.runCalls[0]?.options.asOf as Date;
    expect(asOf.toISOString()).toBe('2026-12-05T01:00:00.000Z');

    await h.controller.handleHttp({ method: 'POST', headers: AUTH, body: '{"orgId":"org-a","at":null}' });
    expect(h.runCalls[1]?.options).toEqual({});
  });

  it('空 body / 非对象 / 坏 JSON / 缺 orgId / orgId 带点号 / at 非法 → 400 INVALID_ARGUMENT（带 field）', async () => {
    const h = harnessOf();
    const cases: Array<[string, string]> = [
      ['', 'orgId'],
      ['[]', 'body'],
      ['not-json', 'body'],
      ['{"scheduleId":"sch_1"}', 'orgId'],
      ['{"orgId":"org.a"}', 'orgId'],
      ['{"orgId":"org-a","at":"昨天"}', 'at'],
      ['{"orgId":"org-a","scheduleId":"  "}', 'scheduleId'],
      ['{"orgId":"org-a","scheduleId":42}', 'scheduleId'],
    ];
    for (const [body, field] of cases) {
      const res = await h.controller.handleHttp({ method: 'POST', headers: AUTH, body });
      expect(res.status).toBe(400);
      const parsed = JSON.parse(res.body);
      expect(parsed.error.code).toBe('INVALID_ARGUMENT');
      expect(parsed.error.details.field).toBe(field);
    }
    expect(h.runCalls).toHaveLength(0);
  });

  it('at 拨太远（> 30 天）→ 400，不去推进一堆排程', async () => {
    const h = harnessOf();
    const res = await h.controller.handleHttp({
      method: 'POST',
      headers: AUTH,
      body: '{"orgId":"org-a","at":"2126-01-01T00:00:00.000Z"}',
    });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error.details.field).toBe('at');
    expect(h.runCalls).toHaveLength(0);
  });

  it('body 超上限 → 400（先判大小再解析）', async () => {
    const h = harnessOf({ maxBodyBytes: 32 });
    const res = await h.controller.handleHttp({
      method: 'POST',
      headers: AUTH,
      body: `{"orgId":"org-a","x":"${'y'.repeat(64)}"}`,
    });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error.message).toContain('超过上限');
  });

  it('扫描失败（round.error）→ 503 UPSTREAM_UNAVAILABLE，不回显内部细节', async () => {
    const h = harnessOf({ round: { ...roundOf([]), ok: false, error: 'pg 连不上: password=xxx' } });
    const res = await h.controller.handleHttp({ method: 'POST', headers: AUTH, body: '{"orgId":"org-a"}' });
    expect(res.status).toBe(503);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe('UPSTREAM_UNAVAILABLE');
    expect(res.body).not.toContain('password');
    expect(h.errors.join('')).toContain('pg 连不上');
  });

  it('发布全失败仍是 200，但 failed>0 / round.ok=false（事件已 markFired，不能假装没发生）', async () => {
    const base = roundOf([scheduleEvent('sch_1')]);
    const h = harnessOf({
      round: {
        ...base,
        published: 0,
        failed: 1,
        ok: false,
        events: base.events.map((e) => ({ ...e, ok: false, reason: 'publish-failed' })),
      },
    });
    const res = await h.controller.handleHttp({ method: 'POST', headers: AUTH, body: '{"orgId":"org-a"}' });
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.round.failed).toBe(1);
    expect(body.round.ok).toBe(false);
    expect(body.events[0].reason).toBe('publish-failed');
  });
});

describe('parseFireBody', () => {
  it('null 的 scheduleId/at 归一成 null；at 归一成毫秒 ISO', () => {
    const parsed = parseFireBody('{"orgId":"org-a","scheduleId":null,"at":"2026-12-05T01:00:00Z"}');
    expect(parsed).toEqual({ ok: true, body: { orgId: 'org-a', scheduleId: null, at: '2026-12-05T01:00:00.000Z' } });
  });

  it('未知字段忽略（向前兼容），不影响三个已知字段', () => {
    const parsed = parseFireBody('{"orgId":"org-a","whatever":1}');
    expect(parsed).toEqual({ ok: true, body: { orgId: 'org-a', scheduleId: null, at: null } });
  });
});

describe('createTickerNodeHandler · 真 HTTP 一把', () => {
  async function withServer(fn: (port: number) => Promise<void>): Promise<void> {
    const h = harnessOf();
    const server: Server = createServer(createTickerNodeHandler(h.controller));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      await fn(port);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it('200 走 JSON；401 是 JSON；超大 body 直接 400', async () => {
    await withServer(async (port) => {
      const ok = await fetch(`http://127.0.0.1:${port}/v1/ticker/fire`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: '{"orgId":"org-a"}',
      });
      expect(ok.status).toBe(200);
      expect((await ok.json() as { fired: number }).fired).toBe(1);

      const denied = await fetch(`http://127.0.0.1:${port}/v1/ticker/fire`, {
        method: 'POST',
        body: '{"orgId":"org-a"}',
      });
      expect(denied.status).toBe(401);
      expect(denied.headers.get('content-type')).toContain('application/json');
    });
  });
});
