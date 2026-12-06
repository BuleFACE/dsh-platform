/**
 * B29-I32 单测：`POST /v1/events` 注入端点。
 *
 * 重点：① 201 新事件 / 200 重复 event_id；② 非管理员（缺 `event:write`）403；③ 信封按 D-3 校验，
 * 非法给 `details.reason`；④ `principal` 与 `org_id` 不许冒充；⑤ 发布失败 503、非 POST 404。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import type { OrgEventPublishResult } from './publisher.js';
import {
  EVENTS_PATH,
  EventsController,
  createEventsNodeHandler,
  type EventsControllerOptions,
  type EventsHttpRequest,
  type EventPublisherPort,
  staticEventsTokenAuth,
} from './events.controller.js';

const TOKEN = 'v1-events-token';
const ORG = 'org-a';
const FIXED_ULID = '01J9ZZZZZZZZZZZZZZZZZZZZZZ';
const NOW = new Date('2026-12-04T10:00:00.000Z');

function makeController(
  options: {
    scopes?: string[];
    orgId?: string | null;
    typ?: 'user' | 'service' | 'agent';
    publish?: (input: unknown) => OrgEventPublishResult;
    throwOnPublish?: boolean;
    token?: string;
  } = {},
) {
  const published: unknown[] = [];
  const publisher: EventPublisherPort = {
    async publish(input) {
      published.push(input);
      if (options.throwOnPublish === true) throw new Error('nats down');
      if (options.publish) return options.publish(input);
      return { ok: true, eventId: 'evt', subject: 'dsh.org.org-a.org.morning', seq: 1, duplicate: false, attempts: 1 };
    },
  };
  const deps: EventsControllerOptions = {
    auth: staticEventsTokenAuth({
      token: options.token ?? TOKEN,
      subject: {
        uid: 'u-owner',
        ...(options.orgId === null ? {} : { orgId: options.orgId ?? ORG }),
        scopes: options.scopes ?? ['event:write'],
        typ: options.typ ?? 'user',
      },
    }),
    publisher,
    now: () => NOW,
    newEventId: () => FIXED_ULID,
  };
  return { controller: new EventsController(deps), published };
}

function req(over: Partial<EventsHttpRequest> = {}): EventsHttpRequest {
  return {
    method: 'POST',
    path: EVENTS_PATH,
    headers: { authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ type: 'org.morning', domain: 'org', subject_ref: 'org:org-a' }),
    ...over,
  };
}

interface EventResponseBody {
  eventId?: string;
  subject?: string;
  seq?: number;
  duplicate?: boolean;
  error?: { code?: string; message?: string; details?: { reason?: string; field?: string; orgId?: string } };
}

function bodyOf(response: { body: string }): EventResponseBody {
  return JSON.parse(response.body) as EventResponseBody;
}

describe('EventsController · 鉴权', () => {
  it('无令牌 401；缺 event:write 403；agent 主体 403 FORBIDDEN_POLICY', async () => {
    const none = await makeController().controller.handleHttp(req({ headers: {} }));
    expect(none.status).toBe(401);
    expect(bodyOf(none).error?.code).toBe('UNAUTHORIZED');

    const noScope = await makeController({ scopes: ['session:read'] }).controller.handleHttp(req());
    expect(noScope.status).toBe(403);
    expect(bodyOf(noScope).error?.code).toBe('TOKEN_SCOPE_MISMATCH');

    const agent = await makeController({ typ: 'agent' }).controller.handleHttp(req());
    expect(agent.status).toBe(403);
    expect(bodyOf(agent).error?.code).toBe('FORBIDDEN_POLICY');
  });

  it('通配 * 覆盖 event:write', async () => {
    const res = await makeController({ scopes: ['*'] }).controller.handleHttp(req());
    expect(res.status).toBe(201);
  });
});

describe('EventsController · 信封', () => {
  it('缺省字段补齐：event_id / occurred_at / principal / org_id', async () => {
    const { controller, published } = makeController();
    const res = await controller.handleHttp(req());
    expect(res.status).toBe(201);
    const event = published[0] as Record<string, unknown>;
    expect(event.event_id).toBe(FIXED_ULID);
    expect(event.occurred_at).toBe('2026-12-04T10:00:00.000Z');
    expect(event.principal).toEqual({ type: 'user', id: 'u-owner' });
    expect(event.org_id).toBe(ORG);
    expect(bodyOf(res)).toMatchObject({ eventId: 'evt', subject: 'dsh.org.org-a.org.morning', seq: 1 });
  });

  it('domain 与 type 前缀不匹配 → 400 + details.reason', async () => {
    const { controller } = makeController();
    const res = await controller.handleHttp(
      req({ body: JSON.stringify({ type: 'task.morning', domain: 'org', subject_ref: 'org:org-a' }) }),
    );
    expect(res.status).toBe(400);
    expect(bodyOf(res).error?.details.reason).toBe('domain_type_mismatch');
  });

  it('event_id 不是 ULID → 400 bad_ulid；occurred_at 非法 → 400 bad_time', async () => {
    const { controller } = makeController();
    const badId = await controller.handleHttp(
      req({ body: JSON.stringify({ event_id: 'not-a-ulid', type: 'org.morning', domain: 'org', subject_ref: 'org:org-a' }) }),
    );
    expect(badId.status).toBe(400);
    expect(bodyOf(badId).error?.details.reason).toBe('bad_ulid');

    const badTime = await controller.handleHttp(
      req({
        body: JSON.stringify({
          type: 'org.morning',
          domain: 'org',
          subject_ref: 'org:org-a',
          occurred_at: '2026-12-04 10:00',
        }),
      }),
    );
    expect(badTime.status).toBe(400);
    expect(bodyOf(badTime).error?.details.reason).toBe('bad_time');
  });

  it('空 body → 缺 type/domain → 400；非对象 body → 400', async () => {
    const { controller } = makeController();
    expect((await controller.handleHttp(req({ body: '' }))).status).toBe(400);
    expect((await controller.handleHttp(req({ body: '[]' }))).status).toBe(400);
    expect((await controller.handleHttp(req({ body: '{' }))).status).toBe(400);
  });

  it('body 超 16KB → 400', async () => {
    const { controller } = makeController();
    const res = await controller.handleHttp(req({ body: JSON.stringify({ type: 'x'.repeat(17 * 1024) }) }));
    expect(res.status).toBe(400);
    expect(bodyOf(res).error?.details.field).toBe('body');
  });
});

describe('EventsController · 主体与组织不许冒充', () => {
  it('principal 与令牌不一致 → 403 FORBIDDEN_POLICY', async () => {
    const { controller } = makeController();
    const res = await controller.handleHttp(
      req({
        body: JSON.stringify({
          type: 'org.morning',
          domain: 'org',
          subject_ref: 'org:org-a',
          principal: { type: 'user', id: 'u-other' },
        }),
      }),
    );
    expect(res.status).toBe(403);
    expect(bodyOf(res).error?.code).toBe('FORBIDDEN_POLICY');
  });

  it('principal 与令牌一致 → 放行', async () => {
    const { controller } = makeController();
    const res = await controller.handleHttp(
      req({
        body: JSON.stringify({
          type: 'org.morning',
          domain: 'org',
          subject_ref: 'org:org-a',
          principal: { type: 'user', id: 'u-owner' },
        }),
      }),
    );
    expect(res.status).toBe(201);
  });

  it('跨组织 org_id → 403 ORG_MISMATCH；令牌无 org 且 body 无 org_id → 400', async () => {
    const { controller } = makeController();
    const cross = await controller.handleHttp(
      req({ body: JSON.stringify({ type: 'org.morning', domain: 'org', subject_ref: 'org:org-b', org_id: 'org-b' }) }),
    );
    expect(cross.status).toBe(403);
    expect(bodyOf(cross).error?.code).toBe('ORG_MISMATCH');

    const noOrg = await makeController({ orgId: null });
    const res = await noOrg.controller.handleHttp(req());
    expect(res.status).toBe(400);
    expect(bodyOf(res).error?.details.field).toBe('org_id');
  });
});

describe('EventsController · 幂等与失败', () => {
  it('同 event_id 重发 → 200 + duplicate（发布器说重复就算幂等）', async () => {
    const { controller } = makeController({
      publish: (input) => ({
        ok: true,
        eventId: (input as { event_id: string }).event_id,
        subject: 'dsh.org.org-a.org.morning',
        seq: 7,
        duplicate: true,
        attempts: 1,
      }),
    });
    const res = await controller.handleHttp(req({ body: JSON.stringify({ event_id: FIXED_ULID, type: 'org.morning', domain: 'org', subject_ref: 'org:org-a' }) }));
    expect(res.status).toBe(200);
    expect(bodyOf(res).duplicate).toBe(true);
  });

  it('发布失败 → 503；发布器抛错 → 503 且不回显内部信息', async () => {
    const failed = makeController({ publish: () => ({ ok: false, reason: 'publish-failed', attempts: 3 }) });
    const res = await failed.controller.handleHttp(req());
    expect(res.status).toBe(503);
    expect(bodyOf(res).error?.code).toBe('UPSTREAM_UNAVAILABLE');

    const thrown = makeController({ throwOnPublish: true });
    const res2 = await thrown.controller.handleHttp(req());
    expect(res2.status).toBe(503);
    expect(res2.body).not.toContain('nats down');
  });
});

describe('EventsController · 路由', () => {
  it('非 POST / 非本路径 → 404 NOT_FOUND（§5 无 405）', async () => {
    const { controller } = makeController();
    expect((await controller.handleHttp(req({ method: 'GET' }))).status).toBe(404);
    expect((await controller.handleHttp(req({ path: '/v1/event' }))).status).toBe(404);
  });

  it('尾斜杠与 query 都归位', async () => {
    const { controller } = makeController();
    expect((await controller.handleHttp(req({ path: '/v1/events/' }))).status).toBe(201);
    expect((await controller.handleHttp(req({ path: '/v1/events?x=1' }))).status).toBe(201);
  });
});

describe('createEventsNodeHandler · 正文读取顺序（B30-I40）', () => {
  /** 仿 I17 `mount.body.test.ts`：可挂 `req.body`，流按需给 chunks；薄壳未解析时才读流。 */
  function fakeNodeReq(init: { body?: unknown; chunks?: string[] }): IncomingMessage {
    const req: Record<string | symbol, unknown> = {
      method: 'POST',
      url: EVENTS_PATH,
      headers: { authorization: `Bearer ${TOKEN}` },
    };
    if ('body' in init) req.body = init.body;
    req[Symbol.asyncIterator] = async function* iterate() {
      for (const chunk of init.chunks ?? []) yield Buffer.from(chunk, 'utf8');
    };
    return req as unknown as IncomingMessage;
  }

  function runNodeHandler(
    controller: EventsController,
    req: IncomingMessage,
  ): Promise<{ status: number; headers: Record<string, string>; body: string }> {
    return new Promise((resolve) => {
      const res: {
        statusCode: number;
        headers: Record<string, string>;
        body: string;
        setHeader: (key: string, value: string) => void;
        end: (chunk?: string) => void;
      } = {
        statusCode: 0,
        headers: {},
        body: '',
        setHeader(key, value) {
          this.headers[key] = value;
        },
        end(chunk) {
          this.body = chunk ?? '';
          resolve({ status: this.statusCode, headers: this.headers, body: this.body });
        },
      };
      createEventsNodeHandler(controller)(req, res as unknown as ServerResponse);
    });
  }

  it('application/json 已解析为 req.body 对象 → 201 且 eventId 合法（不再回读耗尽的流）', async () => {
    const { controller } = makeController({
      publish: () => ({
        ok: true,
        eventId: FIXED_ULID,
        subject: 'dsh.org.org-a.org.morning',
        seq: 1,
        duplicate: false,
        attempts: 1,
      }),
    });
    const res = await runNodeHandler(
      controller,
      fakeNodeReq({ body: { type: 'org.morning', domain: 'org', subject_ref: 'org:org-a' } }),
    );
    expect(res.status).toBe(201);
    const parsed = bodyOf(res);
    expect(parsed.eventId).toBe(FIXED_ULID);
    expect(parsed.eventId).toMatch(/^[0-9A-Z]{26}$/);
  });

  it('无 body → 400 INVALID_ARGUMENT（org_id 必填）', async () => {
    const { controller } = makeController({ orgId: null });
    const res = await runNodeHandler(controller, fakeNodeReq({ chunks: [] }));
    expect(res.status).toBe(400);
    const parsed = bodyOf(res);
    expect(parsed.error?.code).toBe('INVALID_ARGUMENT');
    expect(parsed.error?.message).toBe('org_id 必填（或使用绑定组织的令牌）');
  });

  it('body 超 16KB → 400 INVALID_ARGUMENT（body 超过上限）', async () => {
    const { controller } = makeController();
    const res = await runNodeHandler(
      controller,
      fakeNodeReq({ body: { type: 'x'.repeat(17 * 1024) } }),
    );
    expect(res.status).toBe(400);
    const parsed = bodyOf(res);
    expect(parsed.error?.code).toBe('INVALID_ARGUMENT');
    expect(parsed.error?.message).toContain('body 超过上限');
  });
});
