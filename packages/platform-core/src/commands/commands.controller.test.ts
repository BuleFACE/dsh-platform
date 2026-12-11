/**
 * B33-I08 单测：命令面门面控制器行为断言（非静态检查）。
 *
 * 覆盖：
 * - flag on：turns 202 + commandId，信封发到 dsh.cmd.<sid>.turn、Msg-Id=commandId；
 * - 鉴权顺序：先鉴权后判 flag——无令牌 / 错令牌一律 401（含 flag off 场景）；已授权 off 非白名单 → 404；
 * - 查询：只读 `dsh_command_state` 假存储，accepted/running/终态视图可读；未命中 404；off 404；
 * - 对外视图不透出 `retryable`（KV 记录仍保留）；orgId 头/体冲突以头为准并记审计；
 * - 非法 body / 非法参数 400；发布 / 读库失败 503；legacy 路径一律 `handled:false`。
 * - B33-F7：legacy 交回点上移到鉴权之后、orgId 校验与 flag/名单之前（契约 §十三 C8）；
 *   正反守门四条：legacy 在名单外仍交回，非 legacy 在名单外仍 404、非法 orgId 仍 400。
 */

import { describe, expect, it } from 'vitest';
import {
  CommandsController,
  commandPrincipalResolver,
  type CommandsHttpRequest,
  type CommandsOrgIdConflictAudit,
} from './commands.controller.js';
import { parseCommandBusConfig, type CommandBusConfig } from './config.js';
import { generateUlid } from '@dsh/shared';
import type { PrincipalTokenProvider } from './principal.js';
import {
  InMemoryPublishedCommandRegistry,
  type CommandPublisher,
  type CommandStateRecord,
  type CommandStateStore,
  type PublishedCommandRegistry,
} from './store.js';

const API_KEY = 'facade-secret-key';
/** 合法形态 orgId（小写字母/数字/连字符，长度 2–32）。 */
const VALID_ORG = 'org-a';

function staticProvider(key: string): PrincipalTokenProvider {
  return { getApiKey: () => key };
}
const NOW = new Date('2026-12-09T12:00:00.000Z');
const FIXED_ID = '01JC4Z9K3M8Q2V7T5R1W6X0Y4B';

function record(over: Partial<CommandStateRecord>): CommandStateRecord {
  return {
    status: 'accepted',
    attempt: 1,
    startedAt: null,
    endedAt: null,
    resultRef: { sessionId: 's-1', lastSequence: null },
    error: null,
    retryable: false,
    ...over,
  };
}

interface FakePublisher extends CommandPublisher {
  calls: { subject: string; envelope: unknown; msgId: string }[];
  throwNext: boolean;
}

interface Harness {
  controller: CommandsController;
  publisher: FakePublisher;
  store: CommandStateStore & { records: Map<string, CommandStateRecord> };
  published: PublishedCommandRegistry;
  config: CommandBusConfig;
  audits: CommandsOrgIdConflictAudit[];
  /** `markPublished` 调用记录（断言非法入参 0 次入账）。 */
  markPublishedCalls: string[];
}

function makeHarness(
  options: {
    flag?: 'off' | 'on';
    whitelist?: string;
    apiKey?: string;
    records?: Record<string, CommandStateRecord>;
    publisherThrow?: boolean;
  } = {},
): Harness {
  const config = parseCommandBusConfig({
    DSH_COMMAND_BUS: options.flag ?? 'on',
    DSH_COMMAND_BUS_ALLOWLIST: options.whitelist ?? '',
  });

  const publisher: FakePublisher = {
    calls: [],
    throwNext: options.publisherThrow ?? false,
    async publish(subject, envelope, msgId) {
      if (this.throwNext) throw new Error('nats down');
      this.calls.push({ subject, envelope, msgId });
      return { seq: this.calls.length, duplicate: false };
    },
  };

  const records = new Map<string, CommandStateRecord>(Object.entries(options.records ?? {}));
  const store: CommandStateStore & { records: Map<string, CommandStateRecord> } = {
    records,
    async get(commandId) {
      return records.get(commandId) ?? null;
    },
  };

  const audits: CommandsOrgIdConflictAudit[] = [];
  const basePublished = new InMemoryPublishedCommandRegistry();
  const markPublishedCalls: string[] = [];
  const published: PublishedCommandRegistry = {
    markPublished(commandId: string) {
      markPublishedCalls.push(commandId);
      basePublished.markPublished(commandId);
    },
    isPublished(commandId: string) {
      return basePublished.isPublished(commandId);
    },
  };
  const controller = new CommandsController({
    config,
    resolvePrincipal: commandPrincipalResolver(staticProvider(options.apiKey ?? API_KEY)),
    publisher,
    store,
    published,
    now: () => NOW,
    newCommandId: () => FIXED_ID,
    audit: (entry) => audits.push(entry),
  });

  return { controller, publisher, store, published, config, audits, markPublishedCalls };
}

function req(over: Partial<CommandsHttpRequest>): CommandsHttpRequest {
  return {
    method: 'POST',
    path: '/v1/sessions/s-1/turns',
    headers: { authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({ kind: 'turn', input: '你好' }),
    ...over,
  };
}

async function run(harness: Harness, request: CommandsHttpRequest) {
  const result = await harness.controller.handleHttp(request);
  if (!result.handled) return { handled: false as const };
  const body = result.response.body === '' ? {} : JSON.parse(result.response.body);
  return { handled: true as const, status: result.response.status, body };
}

/** B33-F1：非法 orgId 必须 400 INVALID_ARGUMENT，且不发布、不入已发布台账、绝不回 202。 */
function expectRejectedInvalidOrg(
  harness: Harness,
  result: { handled: false } | { handled: true; status: number; body: unknown },
): void {
  expect(result.handled).toBe(true);
  if (!result.handled) return;
  expect(result.status).toBe(400);
  expect(result.body.error.code).toBe('INVALID_ARGUMENT');
  expect(result.body.error.details.field).toBe('orgId');
  expect(harness.publisher.calls).toHaveLength(0);
  expect(harness.markPublishedCalls).toHaveLength(0);
  expect(result.status).not.toBe(202);
}

describe('POST /v1/sessions/:sid/turns（flag on）', () => {
  it('202 + commandId；信封发到四段主题 dsh.cmd.<orgId>.<sid>.turn，Msg-Id=commandId', async () => {
    const harness = makeHarness({ flag: 'on' });
    const result = await run(
      harness,
      req({
        path: '/v1/sessions/s-mfrggzdfmztw/turns',
        headers: { authorization: `Bearer ${API_KEY}`, 'x-org-id': 'org-a' },
      }),
    );

    expect(result.handled).toBe(true);
    if (!result.handled) return;
    expect(result.status).toBe(202);
    expect(result.body).toEqual({ commandId: FIXED_ID });

    expect(harness.publisher.calls).toHaveLength(1);
    const call = harness.publisher.calls[0]!;
    expect(call.subject).toBe('dsh.cmd.org-a.s-mfrggzdfmztw.turn');
    expect(call.msgId).toBe(FIXED_ID);
    const envelope = call.envelope as Record<string, unknown>;
    expect(envelope.domain).toBe('business');
    expect(envelope.type).toBe('command.turn');
    expect(envelope.producer).toBe('platform-core');
    expect(envelope.schemaVersion).toBe('2.0');
    expect(envelope.caller).toMatchObject({ kind: 'rest' });
    expect(envelope.sessionId).toBe('s-mfrggzdfmztw');
  });

  it('请求体 input / presetId / traceId 进入信封 payload', async () => {
    const harness = makeHarness({ flag: 'on' });
    await run(
      harness,
      req({
        path: '/v1/sessions/s-1/turns',
        headers: { authorization: `Bearer ${API_KEY}`, 'x-org-id': VALID_ORG, 'x-request-id': 'trace-9' },
        body: JSON.stringify({ kind: 'turn', input: '接着说', presetId: 'dsh-default' }),
      }),
    );
    const envelope = harness.publisher.calls[0]!.envelope as Record<string, unknown>;
    expect(envelope.payload).toEqual({ input: '接着说', presetId: 'dsh-default' });
    expect(envelope.traceId).toBe('trace-9');
  });

  it('发布失败 → 503 UPSTREAM_UNAVAILABLE', async () => {
    const harness = makeHarness({ flag: 'on', publisherThrow: true });
    const result = await run(
      harness,
      req({ headers: { authorization: `Bearer ${API_KEY}`, 'x-org-id': VALID_ORG } }),
    );
    expect(result.handled).toBe(true);
    if (!result.handled) return;
    expect(result.status).toBe(503);
    expect(result.body.error.code).toBe('UPSTREAM_UNAVAILABLE');
  });

  it('缺令牌 / 错令牌 → 401', async () => {
    const harness = makeHarness({ flag: 'on' });
    const missing = await run(harness, req({ headers: {} }));
    expect(missing.handled).toBe(true);
    if (missing.handled) expect(missing.status).toBe(401);

    const wrong = await run(harness, req({ headers: { authorization: 'Bearer nope' } }));
    expect(wrong.handled).toBe(true);
    if (wrong.handled) expect(wrong.status).toBe(401);
  });

  it('非法 JSON / 非对象 body → 400', async () => {
    const harness = makeHarness({ flag: 'on' });
    const headers = { authorization: `Bearer ${API_KEY}`, 'x-org-id': VALID_ORG };
    const badJson = await run(harness, req({ headers, body: '{not-json' }));
    expect(badJson.handled).toBe(true);
    if (badJson.handled) expect(badJson.status).toBe(400);

    const notObject = await run(harness, req({ headers, body: '[1,2,3]' }));
    expect(notObject.handled).toBe(true);
    if (notObject.handled) expect(notObject.status).toBe(400);
  });

  it('非法 sessionId / 非法 deadlineMs → 400', async () => {
    const harness = makeHarness({ flag: 'on' });
    const headers = { authorization: `Bearer ${API_KEY}`, 'x-org-id': VALID_ORG };
    const badSid = await run(harness, req({ headers, path: '/v1/sessions/bad sid!/turns' }));
    expect(badSid.handled).toBe(true);
    if (badSid.handled) expect(badSid.status).toBe(400);

    const badDeadline = await run(
      harness,
      req({ headers, body: JSON.stringify({ kind: 'turn', deadlineMs: -5 }) }),
    );
    expect(badDeadline.handled).toBe(true);
    if (badDeadline.handled) expect(badDeadline.status).toBe(400);
  });

  it.each(['s-1.2', 's-1:2'])('含 `.`/`:` 的 sid %s 交回 legacy：handled:false，不发命令流', async (sid) => {
    const harness = makeHarness({ flag: 'on' });
    const result = await run(
      harness,
      req({ headers: { authorization: `Bearer ${API_KEY}`, 'x-org-id': VALID_ORG }, path: `/v1/sessions/${sid}/turns` }),
    );
    expect(result.handled).toBe(false);
    expect(harness.publisher.calls).toHaveLength(0);
  });

  it('sid 过前置 pattern 但 v2 schema 校验不过 → 400 INVALID_ARGUMENT，不发布', async () => {
    const harness = makeHarness({ flag: 'on' });
    const result = await run(
      harness,
      req({ headers: { authorization: `Bearer ${API_KEY}`, 'x-org-id': VALID_ORG }, path: '/v1/sessions/S-1/turns' }),
    );
    expect(result.handled).toBe(true);
    if (!result.handled) return;
    expect(result.status).toBe(400);
    expect(result.body.error.code).toBe('INVALID_ARGUMENT');
    expect(harness.publisher.calls).toHaveLength(0);
  });

  it('body 缺 kind → 400 INVALID_ARGUMENT，不发布', async () => {
    const harness = makeHarness({ flag: 'on' });
    const result = await run(
      harness,
      req({ headers: { authorization: `Bearer ${API_KEY}`, 'x-org-id': VALID_ORG }, body: JSON.stringify({ input: '你好' }) }),
    );
    expect(result.handled).toBe(true);
    if (!result.handled) return;
    expect(result.status).toBe(400);
    expect(result.body.error.code).toBe('INVALID_ARGUMENT');
    expect(result.body.error.details.field).toBe('kind');
    expect(harness.publisher.calls).toHaveLength(0);
  });

  it('kind 不在闭集（turn/close/cancel）→ 400 INVALID_ARGUMENT，不发布', async () => {
    const harness = makeHarness({ flag: 'on' });
    const result = await run(
      harness,
      req({ headers: { authorization: `Bearer ${API_KEY}`, 'x-org-id': VALID_ORG }, body: JSON.stringify({ kind: 'bogus', input: '你好' }) }),
    );
    expect(result.handled).toBe(true);
    if (!result.handled) return;
    expect(result.status).toBe(400);
    expect(result.body.error.code).toBe('INVALID_ARGUMENT');
    expect(harness.publisher.calls).toHaveLength(0);
  });

  it('kind=close/cancel 入口尚未开放 → 400 VERB_NOT_OPEN，不发布', async () => {
    const harness = makeHarness({ flag: 'on' });
    for (const kind of ['close', 'cancel'] as const) {
      const result = await run(
        harness,
        req({ headers: { authorization: `Bearer ${API_KEY}`, 'x-org-id': VALID_ORG }, body: JSON.stringify({ kind, input: '你好' }) }),
      );
      expect(result.handled).toBe(true);
      if (!result.handled) continue;
      expect(result.status).toBe(400);
      expect(result.body.error.details.code).toBe('VERB_NOT_OPEN');
    }
    expect(harness.publisher.calls).toHaveLength(0);
  });
});

describe('B33-F1 门面 orgId 入口校验', () => {
  it.each([
    ['Org-A', '大写字母'],
    ['org.a', '点号'],
    ['org_a', '下划线'],
    ['org a', '空格'],
    ['org-测试', '非 ASCII'],
    ['a', '长度 1'],
    ['x'.repeat(33), '长度 33'],
  ])('头 orgId %s（%s）→ 400 INVALID_ARGUMENT，不发布、不入台账、不回 202', async (org) => {
    const harness = makeHarness({ flag: 'on' });
    const result = await run(
      harness,
      req({ headers: { authorization: `Bearer ${API_KEY}`, 'x-org-id': org } }),
    );
    expectRejectedInvalidOrg(harness, result);
  });

  it('不带 x-org-id 且 body 无 orgId → 400 INVALID_ARGUMENT（行为收紧：原先落 dsh.cmd..sid.turn 由消费侧 TERM）', async () => {
    const harness = makeHarness({ flag: 'on' });
    const result = await run(harness, req({}));
    expectRejectedInvalidOrg(harness, result);
  });

  it('body.orgId 非法 → 400 INVALID_ARGUMENT，不发布', async () => {
    const harness = makeHarness({ flag: 'on' });
    const result = await run(
      harness,
      req({ body: JSON.stringify({ kind: 'turn', orgId: 'Org-A', input: 'hi' }) }),
    );
    expectRejectedInvalidOrg(harness, result);
  });

  it('头非法、body 合法：以头为准仍 400，不发布', async () => {
    const harness = makeHarness({ flag: 'on' });
    const result = await run(
      harness,
      req({
        headers: { authorization: `Bearer ${API_KEY}`, 'x-org-id': 'Org-A' },
        body: JSON.stringify({ kind: 'turn', orgId: 'org-b', input: 'hi' }),
      }),
    );
    expectRejectedInvalidOrg(harness, result);
  });

  it('鉴权优先：令牌非法 + orgId 非法 → 401，不泄露 orgId 校验结论', async () => {
    const harness = makeHarness({ flag: 'on' });
    const result = await run(
      harness,
      req({ headers: { authorization: 'Bearer nope', 'x-org-id': 'Org-A' } }),
    );
    expect(result.handled).toBe(true);
    if (!result.handled) return;
    expect(result.status).toBe(401);
    expect(harness.publisher.calls).toHaveLength(0);
    expect(harness.markPublishedCalls).toHaveLength(0);
  });

  it('legacy sid（s-1.2）+ 无 x-org-id → 仍 handled:false 交回既有路由，不 400、不发布', async () => {
    const harness = makeHarness({ flag: 'on' });
    const result = await run(harness, req({ path: '/v1/sessions/s-1.2/turns' }));
    expect(result.handled).toBe(false);
    expect(harness.publisher.calls).toHaveLength(0);
    expect(harness.markPublishedCalls).toHaveLength(0);
  });

  it('legacy sid（s-1:2）+ 非法 orgId（Org.A）→ 仍 handled:false（legacy 通道不看组织）', async () => {
    const harness = makeHarness({ flag: 'on' });
    const result = await run(
      harness,
      req({
        headers: { authorization: `Bearer ${API_KEY}`, 'x-org-id': 'Org.A' },
        path: '/v1/sessions/s-1:2/turns',
      }),
    );
    expect(result.handled).toBe(false);
    expect(harness.publisher.calls).toHaveLength(0);
  });
});

describe('B33-F7 legacy 交回上移（鉴权之后、orgId 校验与 flag/名单之前；契约 §十三 C8）', () => {
  it('正①：on + 非空名单 + legacy sid（s-1.2）+ 无 x-org-id → handled:false，不发布、不入台账', async () => {
    const harness = makeHarness({ flag: 'on', whitelist: 'org-dsh-test:*' });
    const result = await run(harness, req({ path: '/v1/sessions/s-1.2/turns' }));
    expect(result.handled).toBe(false);
    expect(harness.publisher.calls).toHaveLength(0);
    expect(harness.markPublishedCalls).toHaveLength(0);
  });

  it('正②：on + 非空名单 + legacy sid（s-1:2）+ 名单外 orgId（org-other-1）→ handled:false，不发布', async () => {
    const harness = makeHarness({ flag: 'on', whitelist: 'org-dsh-test:*' });
    const result = await run(
      harness,
      req({
        headers: { authorization: `Bearer ${API_KEY}`, 'x-org-id': 'org-other-1' },
        path: '/v1/sessions/s-1:2/turns',
      }),
    );
    expect(result.handled).toBe(false);
    expect(harness.publisher.calls).toHaveLength(0);
    expect(harness.markPublishedCalls).toHaveLength(0);
  });

  it('反守门①：on + 非空名单 + 非 legacy sid（s-9）+ 名单外 orgId（org-other-1）→ 仍 404 COMMAND_BUS_DISABLED（F5 不退化）', async () => {
    const harness = makeHarness({ flag: 'on', whitelist: 'org-dsh-test:*' });
    const result = await run(
      harness,
      req({
        headers: { authorization: `Bearer ${API_KEY}`, 'x-org-id': 'org-other-1' },
        path: '/v1/sessions/s-9/turns',
      }),
    );
    expect(result.handled).toBe(true);
    if (!result.handled) return;
    expect(result.status).toBe(404);
    expect(result.body.error.code).toBe('COMMAND_BUS_DISABLED');
    expect(harness.publisher.calls).toHaveLength(0);
  });

  it('反守门②：on + 空名单 + 非 legacy sid（s-9）+ 非法 orgId（Org.DSH）→ 仍 400 INVALID_ARGUMENT（F1 不退化）', async () => {
    const harness = makeHarness({ flag: 'on' });
    const result = await run(
      harness,
      req({
        headers: { authorization: `Bearer ${API_KEY}`, 'x-org-id': 'Org.DSH' },
        path: '/v1/sessions/s-9/turns',
      }),
    );
    expect(result.handled).toBe(true);
    if (!result.handled) return;
    expect(result.status).toBe(400);
    expect(result.body.error.code).toBe('INVALID_ARGUMENT');
    expect(result.body.error.details.field).toBe('orgId');
    expect(harness.publisher.calls).toHaveLength(0);
  });
});

describe('POST /v1/sessions/:sid/turns（flag off 灰度）', () => {
  it('无令牌 + flag off → 401（先鉴权，不泄露 flag / 白名单状态）', async () => {
    const harness = makeHarness({ flag: 'off', whitelist: 'org-a:s-1' });
    const result = await run(harness, req({ headers: {}, path: '/v1/sessions/s-1/turns' }));
    expect(result.handled).toBe(true);
    if (!result.handled) return;
    expect(result.status).toBe(401);
    expect(harness.publisher.calls).toHaveLength(0);
  });

  it('已授权但 off 且未命中白名单 → 404 COMMAND_BUS_DISABLED', async () => {
    const harness = makeHarness({ flag: 'off', whitelist: 'org-a:s-1' });
    const result = await run(
      harness,
      req({ headers: { authorization: `Bearer ${API_KEY}`, 'x-org-id': 'org-z' }, path: '/v1/sessions/s-9/turns' }),
    );
    expect(result.handled).toBe(true);
    if (!result.handled) return;
    expect(result.status).toBe(404);
    expect(result.body.error.code).toBe('COMMAND_BUS_DISABLED');
    expect(harness.publisher.calls).toHaveLength(0);
  });

  it('off 但白名单命中 (orgId, sessionId) → 202', async () => {
    const harness = makeHarness({ flag: 'off', whitelist: 'org-a:s-1' });
    const result = await run(
      harness,
      req({
        path: '/v1/sessions/s-1/turns',
        headers: { authorization: `Bearer ${API_KEY}`, 'x-org-id': 'org-a' },
      }),
    );
    expect(result.handled).toBe(true);
    if (result.handled) expect(result.status).toBe(202);
    expect(harness.publisher.calls).toHaveLength(1);
  });

  it('off 白名单按 body.orgId 兜底命中', async () => {
    const harness = makeHarness({ flag: 'off', whitelist: 'org-b:s-2' });
    const result = await run(
      harness,
      req({ path: '/v1/sessions/s-2/turns', body: JSON.stringify({ kind: 'turn', orgId: 'org-b', input: 'hi' }) }),
    );
    expect(result.handled).toBe(true);
    if (result.handled) expect(result.status).toBe(202);
  });

  it('orgId 不匹配白名单 → 404 COMMAND_BUS_DISABLED', async () => {
    const harness = makeHarness({ flag: 'off', whitelist: 'org-a:s-1' });
    const result = await run(
      harness,
      req({ path: '/v1/sessions/s-1/turns', headers: { authorization: `Bearer ${API_KEY}`, 'x-org-id': 'org-z' } }),
    );
    expect(result.handled).toBe(true);
    if (!result.handled) return;
    expect(result.status).toBe(404);
    expect(result.body.error.code).toBe('COMMAND_BUS_DISABLED');
  });

  it('头/体 orgId 不一致：以头为准，并落一条结构化冲突审计', async () => {
    const harness = makeHarness({ flag: 'off', whitelist: 'org-a:s-1' });
    const result = await run(
      harness,
      req({
        path: '/v1/sessions/s-1/turns',
        headers: { authorization: `Bearer ${API_KEY}`, 'x-org-id': 'org-a' },
        body: JSON.stringify({ kind: 'turn', orgId: 'org-b', input: 'hi' }),
      }),
    );
    expect(result.handled).toBe(true);
    if (!result.handled) return;
    // 头 org-a 命中白名单 → 202；body org-b 不参与取值
    expect(result.status).toBe(202);
    expect(harness.audits).toEqual([
      { event: 'commands.org_id_conflict', headerOrgId: 'org-a', bodyOrgId: 'org-b', sessionId: 's-1' },
    ]);
  });
});

describe('GET /v1/commands/:id', () => {
  it.each([
    ['accepted', record({ status: 'accepted' })],
    ['running', record({ status: 'running', startedAt: NOW.toISOString() })],
    ['succeeded', record({ status: 'succeeded', endedAt: NOW.toISOString(), retryable: false })],
    ['failed', record({ status: 'failed', endedAt: NOW.toISOString(), retryable: true, error: { code: 'ENGINE_5XX', message: 'bridge 5xx' } })],
    ['timeout', record({ status: 'timeout', endedAt: NOW.toISOString() })],
    ['cancelled', record({ status: 'cancelled', endedAt: NOW.toISOString() })],
  ] as const)('状态 %s 视图可读（对外不透出 retryable；resultRef.lastSequence=null 容错）', async (status, rec) => {
    const harness = makeHarness({ flag: 'on', records: { [FIXED_ID]: rec } });
    const result = await run(harness, { method: 'GET', path: `/v1/commands/${FIXED_ID}`, headers: { authorization: `Bearer ${API_KEY}` } });
    expect(result.handled).toBe(true);
    if (!result.handled) return;
    expect(result.status).toBe(200);
    expect(result.body.commandId).toBe(FIXED_ID);
    expect(result.body.status).toBe(status);
    expect(result.body.resultRef).toEqual({ sessionId: 's-1', lastSequence: null });
    expect(Object.keys(result.body)).not.toContain('retryable');
    expect(result.body.retryable).toBeUndefined();
  });

  it('KV 记录仍保留 retryable 内部字段（仅对外视图剔除）', async () => {
    const rec = record({ status: 'failed', retryable: true, error: { code: 'ENGINE_5XX', message: 'bridge 5xx' } });
    const harness = makeHarness({ flag: 'on', records: { [FIXED_ID]: rec } });
    await run(harness, { method: 'GET', path: `/v1/commands/${FIXED_ID}`, headers: { authorization: `Bearer ${API_KEY}` } });
    expect(harness.store.records.get(FIXED_ID)?.retryable).toBe(true);
  });

  it('commandId 非法（非 26 位 ULID）→ 400 INVALID_ARGUMENT，不查库', async () => {
    const harness = makeHarness({ flag: 'on' });
    const result = await run(harness, { method: 'GET', path: '/v1/commands/not-a-ulid', headers: { authorization: `Bearer ${API_KEY}` } });
    expect(result.handled).toBe(true);
    if (!result.handled) return;
    expect(result.status).toBe(400);
    expect(result.body.error.code).toBe('INVALID_ARGUMENT');
    expect(harness.store.records.size).toBe(0);
  });

  it('合法 ULID 但 KV 未命中且未发布 → 404 COMMAND_NOT_FOUND（不读会话台账）', async () => {
    const harness = makeHarness({ flag: 'on' });
    const missing = generateUlid(Date.parse('2026-01-01T00:00:00.000Z'));
    expect(missing).toHaveLength(26);
    const result = await run(harness, { method: 'GET', path: `/v1/commands/${missing}`, headers: { authorization: `Bearer ${API_KEY}` } });
    expect(result.handled).toBe(true);
    if (!result.handled) return;
    expect(result.status).toBe(404);
    expect(result.body.error.code).toBe('COMMAND_NOT_FOUND');
  });

  it('已发布未消费窗口：KV 无记录 → 200 accepted 视图（resultRef 为 null，不造序号）', async () => {
    const harness = makeHarness({ flag: 'on' });
    // POST 成功即记入已发布台账（KV 记录由消费侧落地，此刻尚未存在）。
    const posted = await run(
      harness,
      req({
        path: '/v1/sessions/s-mfrggzdfmztw/turns',
        headers: { authorization: `Bearer ${API_KEY}`, 'x-org-id': 'org-a' },
      }),
    );
    expect(posted.handled).toBe(true);
    if (posted.handled) expect(posted.status).toBe(202);
    expect(harness.store.records.has(FIXED_ID)).toBe(false);

    const result = await run(harness, {
      method: 'GET',
      path: `/v1/commands/${FIXED_ID}`,
      headers: { authorization: `Bearer ${API_KEY}` },
    });
    expect(result.handled).toBe(true);
    if (!result.handled) return;
    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      commandId: FIXED_ID,
      status: 'accepted',
      attempt: 1,
      startedAt: null,
      endedAt: null,
      resultRef: null,
      error: null,
    });
  });

  it('KV 有记录时一切照旧：accepted 记录按 KV 视图返回，不走台账兜底', async () => {
    const rec = record({ status: 'accepted', resultRef: { sessionId: 's-1', lastSequence: null } });
    const harness = makeHarness({ flag: 'on', records: { [FIXED_ID]: rec } });
    const result = await run(harness, {
      method: 'GET',
      path: `/v1/commands/${FIXED_ID}`,
      headers: { authorization: `Bearer ${API_KEY}` },
    });
    expect(result.handled).toBe(true);
    if (!result.handled) return;
    expect(result.status).toBe(200);
    expect(result.body.status).toBe('accepted');
    expect(result.body.resultRef).toEqual({ sessionId: 's-1', lastSequence: null });
  });

  it('cancelled 终态记录：GET 如实返回 cancelled 视图，endedAt/error/resultRef 原样，不透出 retryable', async () => {
    const rec = record({
      status: 'cancelled',
      startedAt: NOW.toISOString(),
      endedAt: NOW.toISOString(),
      error: null,
      retryable: false,
    });
    const harness = makeHarness({ flag: 'on', records: { [FIXED_ID]: rec } });
    const result = await run(harness, {
      method: 'GET',
      path: `/v1/commands/${FIXED_ID}`,
      headers: { authorization: `Bearer ${API_KEY}` },
    });
    expect(result.handled).toBe(true);
    if (!result.handled) return;
    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      commandId: FIXED_ID,
      status: 'cancelled',
      attempt: 1,
      startedAt: NOW.toISOString(),
      endedAt: NOW.toISOString(),
      resultRef: { sessionId: 's-1', lastSequence: null },
      error: null,
    });
    expect(Object.keys(result.body)).not.toContain('retryable');
  });

  it('无令牌 + flag off → 401（先鉴权，不泄露 flag 状态）', async () => {
    const harness = makeHarness({ flag: 'off', records: { [FIXED_ID]: record({ status: 'succeeded' }) } });
    const result = await run(harness, { method: 'GET', path: `/v1/commands/${FIXED_ID}`, headers: {} });
    expect(result.handled).toBe(true);
    if (!result.handled) return;
    expect(result.status).toBe(401);
  });

  it('已授权 + flag off → 404 COMMAND_BUS_DISABLED（未启用）', async () => {
    const harness = makeHarness({ flag: 'off', records: { [FIXED_ID]: record({ status: 'succeeded' }) } });
    const result = await run(harness, { method: 'GET', path: `/v1/commands/${FIXED_ID}`, headers: { authorization: `Bearer ${API_KEY}` } });
    expect(result.handled).toBe(true);
    if (!result.handled) return;
    expect(result.status).toBe(404);
    expect(result.body.error.code).toBe('COMMAND_BUS_DISABLED');
  });

  it('读库失败 → 503；错令牌 → 401', async () => {
    const harness = makeHarness({ flag: 'on' });
    harness.store.get = async () => {
      throw new Error('kv down');
    };
    const down = await run(harness, { method: 'GET', path: `/v1/commands/${FIXED_ID}`, headers: { authorization: `Bearer ${API_KEY}` } });
    expect(down.handled).toBe(true);
    if (down.handled) expect(down.status).toBe(503);

    const wrong = await run(harness, { method: 'GET', path: `/v1/commands/${FIXED_ID}`, headers: { authorization: 'Bearer x' } });
    expect(wrong.handled).toBe(true);
    if (wrong.handled) expect(wrong.status).toBe(401);
  });
});

describe('legacy 路径回归（本门面不拦截）', () => {
  it.each([
    ['POST', '/v1/sessions'],
    ['POST', '/internal/sessions'],
    ['GET', '/v1/sessions/s-1/agui/snapshot'],
    ['GET', '/v1/sessions'],
    ['DELETE', '/internal/sessions/s-1'],
  ] as const)('%s %s → handled:false', async (method, path) => {
    const harness = makeHarness({ flag: 'on' });
    const result = await run(harness, { method, path, headers: { authorization: `Bearer ${API_KEY}` }, body: '{}' });
    expect(result.handled).toBe(false);
    expect(harness.publisher.calls).toHaveLength(0);
  });
});
