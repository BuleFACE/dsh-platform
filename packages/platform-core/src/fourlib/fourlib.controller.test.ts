/**
 * B36-I01 单测：四库资源写/读端点（issue #404 判据 1–5 逐条对着写）。
 *
 * 判别口径（与 `verify_cmd` 对齐：`npx vitest run src/fourlib/fourlib.controller.test.ts`）：
 *   - 判据 1：POST 合法体 → 201，回 `{orgId,resourceType,scope,scopeId,key}`，**不回明文 value**；
 *   - 判据 2：platform 带 scopeId / 非 platform 缺 scopeId → 400 `FOURLIB_SCOPE_INVALID`；
 *   - 判据 3：同身份二次写入 → 行数不变、`updatedAt` 变大（API 不暴露 id，表无 version 列，故不断言二者）；
 *   - 判据 4：list 必须带 resourceType+scope；非 platform 必须带 scopeId，否则 400；
 *   - 判据 5：`matchFourLibPath` 导出且**整段**判定（`/v1/orgs/a/fourlibX` 不命中）。
 *
 * 桩的纪律：服务侧用真实 `FourLibService` + `MemoryFourLibProvider`（不 mock service 契约），
 * 这样判据 3 的"行数不变 + updatedAt 前移"是存储底座真实行为，而不是桩的自我承诺；
 * 只有鉴权用 `staticFourLibTokenAuth`（演示期实现，同 members 口径）。
 */

import { describe, expect, it } from 'vitest';
import {
  FOURLIB_SCOPE_INVALID,
  FourLibController,
  type FourLibHttpResponse,
  type FourLibSubject,
  matchFourLibPath,
  staticFourLibTokenAuth,
} from './fourlib.controller.js';
import { FourLibService } from './fourlib.service.js';
import { MemoryFourLibProvider } from './memory-provider.js';
import { MemoryOwnershipRegistry } from './ownership.js';

const TOKEN = 'v1-fourlib-token';
const ORG = 'org-a';
const OTHER_ORG = 'org-b';
const USER = 'u-1234';
const ASSISTANT = 'agt-1';

const USER_SUBJECT: FourLibSubject = { uid: USER, typ: 'user', orgId: ORG };
const AUTH = { authorization: `Bearer ${TOKEN}` };
const RESOURCE_PATH = `/v1/orgs/${ORG}/fourlib/resource`;

type Json = Record<string, unknown>;

interface Harness {
  controller: FourLibController;
  service: FourLibService;
  provider: MemoryFourLibProvider;
  ownership: MemoryOwnershipRegistry;
}

function harness(options: { subject?: FourLibSubject; token?: string } = {}): Harness {
  const provider = new MemoryFourLibProvider({ orgId: ORG });
  const ownership = new MemoryOwnershipRegistry();
  const service = new FourLibService(provider, { ownership });
  const controller = new FourLibController({
    auth: staticFourLibTokenAuth({ token: options.token ?? TOKEN, subject: options.subject ?? USER_SUBJECT }),
    service,
  });
  return { controller, service, provider, ownership };
}

function jsonOf(response: FourLibHttpResponse): Json {
  return JSON.parse(response.body) as Json;
}

function errorOf(response: FourLibHttpResponse): { code: string; message: string; details?: Json } {
  const body = jsonOf(response);
  const error = body.error;
  if (error === null || typeof error !== 'object' || Array.isArray(error)) {
    throw new Error(`响应没有 error 信封: ${response.body}`);
  }
  const record = error as Json;
  return {
    code: String(record.code),
    message: String(record.message),
    ...(record.details === undefined ? {} : { details: record.details as Json }),
  };
}

function upsert(
  controller: FourLibController,
  body: unknown,
  options: { path?: string; headers?: Record<string, string | undefined> } = {},
): Promise<FourLibHttpResponse> {
  return controller.handleHttp({
    method: 'POST',
    path: options.path ?? RESOURCE_PATH,
    headers: options.headers ?? AUTH,
    body: JSON.stringify(body),
  });
}

function get(
  controller: FourLibController,
  path: string,
  headers: Record<string, string | undefined> = AUTH,
): Promise<FourLibHttpResponse> {
  return controller.handleHttp({ method: 'GET', path, headers });
}

/* ─────────────────────────── 判据 1 ─────────────────────────── */

describe('判据 1：POST 合法体 → 201，回身份五元组且不回明文 value', () => {
  it('user 层写入返回 201 与 {orgId,resourceType,scope,scopeId,key}，正文不出现在响应里', async () => {
    const { controller } = harness();
    const secret = 'SECRET-VALUE-4096';
    const response = await upsert(controller, {
      resourceType: 'param',
      scope: 'user',
      scopeId: USER,
      key: 'max_tokens',
      value: secret,
      label: '单轮上限',
    });

    expect(response.status).toBe(201);
    expect(response.headers['content-type']).toContain('application/json');

    const body = jsonOf(response);
    expect(body).toMatchObject({
      orgId: ORG,
      resourceType: 'param',
      scope: 'user',
      scopeId: USER,
      key: 'max_tokens',
      label: '单轮上限',
    });
    expect(body).not.toHaveProperty('value');
    expect(response.body).not.toContain(secret);
    expect(typeof body.createdAt).toBe('string');
    expect(typeof body.updatedAt).toBe('string');
  });

  it('platform 层省略 scopeId → 201 且响应 scopeId 为 null', async () => {
    const { controller } = harness();
    const response = await upsert(controller, {
      resourceType: 'rule',
      scope: 'platform',
      key: 'house-style',
      value: '简洁优先',
    });

    expect(response.status).toBe(201);
    expect(jsonOf(response)).toMatchObject({ orgId: ORG, scope: 'platform', scopeId: null });
  });

  it('agent 令牌写 assistant 层：ctx 由主体派生，归属成立 → 201', async () => {
    const { controller, ownership } = harness({
      subject: { uid: ASSISTANT, typ: 'agent', orgId: ORG, ownerUserId: USER },
    });
    await ownership.registerAssistant(USER, ASSISTANT);

    const response = await upsert(controller, {
      resourceType: 'knowledge',
      scope: 'assistant',
      scopeId: ASSISTANT,
      key: 'kb-a1',
      value: '助手知识',
    });

    expect(response.status).toBe(201);
    expect(jsonOf(response)).toMatchObject({ scope: 'assistant', scopeId: ASSISTANT, key: 'kb-a1' });
  });
});

/* ─────────────────────────── 判据 2 ─────────────────────────── */

describe('判据 2：scope 形状与 001 CHECK 同口径，违反 → 400 FOURLIB_SCOPE_INVALID', () => {
  const base = { resourceType: 'param', key: 'k', value: 'v' } as const;

  it.each([
    ['platform 携带 scopeId', { ...base, scope: 'platform', scopeId: ORG }],
    ['platform 携带空串 scopeId', { ...base, scope: 'platform', scopeId: '' }],
    ['user 缺 scopeId', { ...base, scope: 'user' }],
    ['assistant scopeId 为空白', { ...base, scope: 'assistant', scopeId: '   ' }],
    ['project scopeId 为 null', { ...base, scope: 'project', scopeId: null }],
  ])('%s', async (_name, body) => {
    const { controller } = harness();
    const response = await upsert(controller, body);

    expect(response.status).toBe(400);
    const error = errorOf(response);
    expect(error.code).toBe(FOURLIB_SCOPE_INVALID);
    expect(error.details?.field).toBe('scopeId');
  });

  it('非法 scope 词表 → 400 INVALID_ARGUMENT（不是 scope 形状错）', async () => {
    const { controller } = harness();
    const response = await upsert(controller, { ...base, scope: 'tenant', scopeId: 'x' });

    expect(response.status).toBe(400);
    expect(errorOf(response).code).toBe('INVALID_ARGUMENT');
    expect(errorOf(response).details?.field).toBe('scope');
  });
});

/* ─────────────────────────── 判据 3 ─────────────────────────── */

describe('判据 3：同身份二次写入 → 行数不变、updatedAt 变大', () => {
  it('同 scope/scopeId/key 覆盖写入只留一行，时间戳前移（不断言 id / version）', async () => {
    const { controller, provider } = harness();
    const identity = { resourceType: 'knowledge', scope: 'user', scopeId: USER, key: 'kb-1' } as const;

    const first = jsonOf(await upsert(controller, { ...identity, value: '第一版' }));
    // 内存 provider 的 nowIso() 是毫秒级；留一点间隔避免同毫秒比较失真
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = jsonOf(await upsert(controller, { ...identity, value: '第二版' }));

    const rows = await provider.list({ resourceType: 'knowledge', scope: 'user', scopeId: USER, orgId: ORG });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.value).toBe('第二版');
    expect(rows[0]?.key).toBe('kb-1');

    expect(second.key).toBe(first.key);
    expect(Date.parse(String(second.updatedAt))).toBeGreaterThan(Date.parse(String(first.updatedAt)));
    // 表无 version 列、API 不暴露 id：这里断言的是"没有这两个字段"，不是它们的取值
    expect(second).not.toHaveProperty('id');
    expect(second).not.toHaveProperty('version');
  });
});

/* ─────────────────────────── 判据 4 ─────────────────────────── */

describe('判据 4：list 必带 resourceType+scope；非 platform 必带 scopeId', () => {
  it('缺 resourceType → 400', async () => {
    const { controller } = harness();
    const response = await get(controller, `${RESOURCE_PATH}?scope=platform`);

    expect(response.status).toBe(400);
    expect(errorOf(response).code).toBe('INVALID_ARGUMENT');
    expect(errorOf(response).details?.field).toBe('resourceType');
  });

  it('缺 scope → 400', async () => {
    const { controller } = harness();
    const response = await get(controller, `${RESOURCE_PATH}?resourceType=param`);

    expect(response.status).toBe(400);
    expect(errorOf(response).code).toBe('INVALID_ARGUMENT');
    expect(errorOf(response).details?.field).toBe('scope');
  });

  it('非 platform 缺 scopeId → 400 FOURLIB_SCOPE_INVALID', async () => {
    const { controller } = harness();
    const response = await get(controller, `${RESOURCE_PATH}?resourceType=param&scope=user`);

    expect(response.status).toBe(400);
    expect(errorOf(response).code).toBe(FOURLIB_SCOPE_INVALID);
    expect(errorOf(response).details?.field).toBe('scopeId');
  });

  it('合法 list 按 key 升序回本层资源（带 value），platform 层无需 scopeId', async () => {
    const { controller } = harness();
    await upsert(controller, { resourceType: 'param', scope: 'platform', key: 'zeta', value: 'z' });
    await upsert(controller, { resourceType: 'param', scope: 'platform', key: 'alpha', value: 'a' });
    await upsert(controller, { resourceType: 'param', scope: 'user', scopeId: USER, key: 'only-user', value: 'u' });

    const platform = await get(controller, `${RESOURCE_PATH}?resourceType=param&scope=platform`);
    expect(platform.status).toBe(200);
    const platformBody = jsonOf(platform);
    expect(platformBody).toMatchObject({ orgId: ORG, resourceType: 'param', scope: 'platform', scopeId: null, total: 2 });
    const platformItems = platformBody.items as Json[];
    expect(platformItems.map((item) => item.key)).toEqual(['alpha', 'zeta']);
    expect(platformItems[0]?.value).toBe('a');

    const userLayer = await get(
      controller,
      `${RESOURCE_PATH}?resourceType=param&scope=user&scopeId=${USER}`,
    );
    expect(userLayer.status).toBe(200);
    expect((jsonOf(userLayer).items as Json[]).map((item) => item.key)).toEqual(['only-user']);
  });
});

/* ─────────────────────────── 判据 5 ─────────────────────────── */

describe('判据 5：matchFourLibPath 导出且整段判定', () => {
  it('集合与单条两种形状命中', () => {
    expect(matchFourLibPath(RESOURCE_PATH)).toEqual({ kind: 'collection', orgId: ORG });
    expect(matchFourLibPath(`${RESOURCE_PATH}/`)).toEqual({ kind: 'collection', orgId: ORG });
    expect(matchFourLibPath(`${RESOURCE_PATH}?resourceType=param&scope=user&scopeId=u-1`)).toEqual({
      kind: 'collection',
      orgId: ORG,
    });
    expect(matchFourLibPath(`${RESOURCE_PATH}/param/platform/max_tokens`)).toEqual({
      kind: 'item',
      orgId: ORG,
      resourceTypeSegment: 'param',
      scopeSegment: 'platform',
      key: 'max_tokens',
    });
    expect(matchFourLibPath(`${RESOURCE_PATH}/knowledge/user/kb%2F1?scopeId=${USER}`)).toEqual({
      kind: 'item',
      orgId: ORG,
      resourceTypeSegment: 'knowledge',
      scopeSegment: 'user',
      key: 'kb/1',
    });
  });

  it.each([
    ['/v1/orgs/a/fourlibX', '段名不完整'],
    ['/v1/orgs/a/fourlib', '缺 resource 段'],
    ['/v1/orgs/a/fourlib/resourceX', 'resource 段名不完整'],
    ['/v1/orgs/a/fourlib/resource/param', '单条段数不足'],
    ['/v1/orgs/a/fourlib/resource/param/platform', '单条段数不足（缺 key）'],
    ['/v1/orgs/a/fourlib/resource/param/platform/k/extra', '单条段数过多'],
    ['/v1/orgs/a/members', '其他端点'],
    ['/v1/fourlib/resource', '缺 org 段'],
    ['/v2/orgs/a/fourlib/resource', '版本不符'],
    ['/v1/orgs//fourlib/resource', 'orgId 为空'],
  ])('%s 不命中（%s）', (path) => {
    expect(matchFourLibPath(path)).toBeNull();
  });
});

/* ─────────────────────────── 附加边界 ─────────────────────────── */

describe('附加边界：单条读取 / 跨层 / 鉴权 / 跨组织', () => {
  it('GET 单条：命中 200 带 value，未命中 404 NOT_FOUND', async () => {
    const { controller } = harness();
    await upsert(controller, {
      resourceType: 'rule',
      scope: 'user',
      scopeId: USER,
      key: 'tone',
      value: '直接',
    });

    const hit = await get(controller, `${RESOURCE_PATH}/rule/user/tone?scopeId=${USER}`);
    expect(hit.status).toBe(200);
    expect(jsonOf(hit)).toMatchObject({ orgId: ORG, scope: 'user', scopeId: USER, key: 'tone', value: '直接' });

    const miss = await get(controller, `${RESOURCE_PATH}/rule/user/nope?scopeId=${USER}`);
    expect(miss.status).toBe(404);
    expect(errorOf(miss).code).toBe('NOT_FOUND');
  });

  it('user 令牌读 assistant 层 → 403 FORBIDDEN（只读自己的层 + platform）', async () => {
    const { controller } = harness();
    const response = await get(controller, `${RESOURCE_PATH}?resourceType=rule&scope=assistant&scopeId=${ASSISTANT}`);

    expect(response.status).toBe(403);
    expect(errorOf(response).code).toBe('FORBIDDEN');
  });

  it('user 令牌写 assistant 层 → 403 FORBIDDEN（归属断言在 service 内，不绕过）', async () => {
    const { controller } = harness();
    const response = await upsert(controller, {
      resourceType: 'rule',
      scope: 'assistant',
      scopeId: ASSISTANT,
      key: 'k',
      value: 'v',
    });

    expect(response.status).toBe(403);
    expect(errorOf(response).code).toBe('FORBIDDEN');
  });

  it('无令牌 → 401 UNAUTHORIZED', async () => {
    const { controller } = harness();
    const response = await get(controller, `${RESOURCE_PATH}?resourceType=param&scope=platform`, {});

    expect(response.status).toBe(401);
    expect(errorOf(response).code).toBe('UNAUTHORIZED');
  });

  it('令牌绑 org-a、路径走 org-b → 403 ORG_MISMATCH', async () => {
    const { controller } = harness();
    const response = await get(
      controller,
      `/v1/orgs/${OTHER_ORG}/fourlib/resource?resourceType=param&scope=platform`,
    );

    expect(response.status).toBe(403);
    expect(errorOf(response).code).toBe('ORG_MISMATCH');
  });

  it('body 带 orgId（想绕路径租户）→ 400 INVALID_ARGUMENT', async () => {
    const { controller } = harness();
    const response = await upsert(controller, {
      resourceType: 'param',
      scope: 'user',
      scopeId: USER,
      key: 'k',
      value: 'v',
      orgId: OTHER_ORG,
    });

    expect(response.status).toBe(400);
    expect(errorOf(response).code).toBe('INVALID_ARGUMENT');
    expect(errorOf(response).details?.field).toBe('body');
  });

  it('非 POST/GET 方法 → 404 NOT_FOUND（契约无 405）', async () => {
    const { controller } = harness();
    const response = await controller.handleHttp({ method: 'DELETE', path: RESOURCE_PATH, headers: AUTH });

    expect(response.status).toBe(404);
    expect(errorOf(response).code).toBe('NOT_FOUND');
  });
});
