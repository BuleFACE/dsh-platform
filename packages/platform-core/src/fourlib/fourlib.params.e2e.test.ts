/**
 * B36-I08 端到端：**API 写入 param → resolveParams 解析 → 模板渲染出实际值**。
 *
 * 判别口径（与 `verify_cmd` 对齐：`npx vitest run src/fourlib/fourlib.params.e2e.test.ts`）：
 *   - 判据 1：写 `scope='platform' {k:'v'}` → 解析得 `'v'`；
 *   - 判据 2：`user` 层同 key 覆盖 `platform` 层（优先级 user > assistant > project > platform）；
 *   - 判据 3：同 key 两层不同值 → 产出 `conflict` 条目，且各层条目全部保留（存储里一条不少）；
 *   - 判据 4：`{{param:k}}` 渲染为 `'v'`；缺失时 `keep` / `empty` / `throw` 三策略各 1 例，`throw` 带 code。
 *
 * 为什么这一条不再走纯单测：`fourlib.params.test.ts` / `fourlib.render.test.ts` 各自只钉住解析层或渲染层，
 * 中间"写进去的字节长什么样"由桩自证。本用例全程无桩：写入走真实的 HTTP 入口
 * `FourLibController.handleHttp`（`POST /v1/orgs/:orgId/fourlib/resource`，框架无关的纯入参 → 纯出参，
 * 与 `createFourLibNodeHandler` 同一条链路），存储用 `MemoryFourLibProvider`（唯一性/租户口径与
 * `migrations/001~004` 逐字对齐），解析/合并/渲染直接用 `resolveParams` / `renderTemplate` 真实现。
 * 只有鉴权用 `staticFourLibTokenAuth`（演示期实现，与 controller 单测同口径）——它不是被测对象。
 *
 * 桩的纪律：不改 service 契约、不 mock 三策略；`onMissing` 的 `keep`/`empty`/`throw` 是既有契约
 * （render.ts:7-11），本用例只断言其行为，不新增/不弱化策略语义。
 */

import { describe, expect, it } from 'vitest';
import {
  FourLibController,
  staticFourLibTokenAuth,
  type FourLibHttpResponse,
  type FourLibSubject,
} from './fourlib.controller.js';
import { FourLibService } from './fourlib.service.js';
import { MemoryFourLibProvider } from './memory-provider.js';
import { MemoryOwnershipRegistry } from './ownership.js';
import { resolveParams } from './params.js';
import { renderTemplate } from './render.js';
import { FourLibValidationError } from './fourlib.types.js';

const ORG = 'org-i08';
const TOKEN = 'v1-i08-token';
const USER = 'u-i08';
const AGENT = 'agt-i08';
const PROJECT = 'proj-i08';

const RESOURCE_PATH = `/v1/orgs/${ORG}/fourlib/resource`;
const AUTH = { authorization: `Bearer ${TOKEN}` };

/**
 * 用户主体：可写 platform / user / project（带 projectId）三层。
 *
 * B36-I07 起写入要在控制器层判 `org:write`（platform 层写入同样要），读要 `org:read`；
 * 本文件是被 I07 的判权影响的下游用例，只补 fixture 的 scopes，**不动任何断言**。
 */
const USER_SUBJECT: FourLibSubject = {
  uid: USER,
  typ: 'user',
  orgId: ORG,
  projectId: PROJECT,
  scopes: ['org:read', 'org:write'],
};
/** agent 主体：assistant 层写入要求 ctx.assistantId 与 scopeId 一致，用户令牌做不到。 */
const AGENT_SUBJECT: FourLibSubject = {
  uid: AGENT,
  typ: 'agent',
  orgId: ORG,
  ownerUserId: USER,
  projectId: PROJECT,
  scopes: ['org:read', 'org:write'],
};

interface Harness {
  /** 用户令牌的 HTTP 入口（默认主体） */
  controller: FourLibController;
  /** 同一存储/服务的另一个主体令牌入口：assistant 层写入必须换 agent 令牌 */
  as: (subject: FourLibSubject) => FourLibController;
  service: FourLibService;
  provider: MemoryFourLibProvider;
}

/**
 * 组装真实链路：MemoryFourLibProvider（存储）+ FourLibService（归属断言）+ FourLibController（HTTP 入口）。
 * 归属表登记了 AGENT / PROJECT 的真实 owner，所以 assistant / project 写入不是靠 strict=false 放过去的，
 * 而是 owner 匹配通过 —— 判据 2/3 的"多层同 key"必须写进真层，不能拿未登记主体糊过去。
 * 多个令牌共用一个 service：换主体只换身份，不换库，否则"同 key 两层"会落在两个互不可见的存储上。
 */
async function harness(): Promise<Harness> {
  const provider = new MemoryFourLibProvider({ orgId: ORG });
  const ownership = new MemoryOwnershipRegistry();
  await ownership.registerAssistant(USER, AGENT);
  await ownership.registerProject(USER, PROJECT, AGENT);
  const service = new FourLibService(provider, { ownership });
  const as = (subject: FourLibSubject): FourLibController =>
    new FourLibController({
      auth: staticFourLibTokenAuth({ token: TOKEN, subject }),
      service,
    });
  return { controller: as(USER_SUBJECT), as, service, provider };
}

/** 真实 HTTP 形状的写入：body 就是线上 POST 的 JSON 正文。 */
function postParam(
  controller: FourLibController,
  body: Record<string, unknown>,
): Promise<FourLibHttpResponse> {
  return controller.handleHttp({
    method: 'POST',
    path: RESOURCE_PATH,
    headers: AUTH,
    body: JSON.stringify(body),
  });
}

/** 同步收集抛出的错误（不用 `expect().toThrow` 是因为要读 error 上的 code 字段）。 */
function captureThrow(fn: () => unknown): unknown {
  try {
    fn();
    return undefined;
  } catch (error) {
    return error;
  }
}

describe('B36-I08 参数端到端：API 写入 → 解析 → 渲染', () => {
  it('判据 1：HTTP 写 scope=platform {k:v} → resolveParams 解析得 v', async () => {
    const { controller, provider } = await harness();

    const written = await postParam(controller, {
      resourceType: 'param',
      scope: 'platform',
      key: 'k',
      value: 'v',
    });
    // 写入成功（201）：先把"API 这一侧真的写进去了"钉住，否则后面的解析结论无从谈起
    expect(written.status).toBe(201);

    const params = await resolveParams(provider, { orgId: ORG });
    const resolved = params.get('k');
    expect(resolved).toBeDefined();
    expect(resolved?.value).toBe('v');
    // 来源层也要对：platform 层、scopeId 恒为 null（与 001 的 chk_fourlib_scope_id 同口径）
    expect(resolved?.scope).toBe('platform');
    expect(resolved?.scopeId).toBeNull();
  });

  it('判据 2：user 层同 key 覆盖 platform（优先级 user > assistant > project > platform）', async () => {
    const { controller, as, provider } = await harness();
    const agentController = as(AGENT_SUBJECT);
    const KEY = 'theme';

    // 四层同 key、四个不同值，全部经 HTTP 入口写入
    expect(
      (await postParam(controller, { resourceType: 'param', scope: 'platform', key: KEY, value: 'platform-value' })).status,
    ).toBe(201);
    expect(
      (await postParam(controller, {
        resourceType: 'param',
        scope: 'project',
        scopeId: PROJECT,
        key: KEY,
        value: 'project-value',
      })).status,
    ).toBe(201);
    expect(
      (await postParam(agentController, {
        resourceType: 'param',
        scope: 'assistant',
        scopeId: AGENT,
        key: KEY,
        value: 'assistant-value',
      })).status,
    ).toBe(201);
    expect(
      (await postParam(controller, {
        resourceType: 'param',
        scope: 'user',
        scopeId: USER,
        key: KEY,
        value: 'user-value',
      })).status,
    ).toBe(201);

    // 逐层收窄上下文，胜出者严格按 user → assistant → project → platform 下沉
    const full = await resolveParams(provider, { orgId: ORG, userId: USER, assistantId: AGENT, projectId: PROJECT });
    expect(full.get(KEY)).toMatchObject({ value: 'user-value', scope: 'user', scopeId: USER });

    const withoutUser = await resolveParams(provider, { orgId: ORG, assistantId: AGENT, projectId: PROJECT });
    expect(withoutUser.get(KEY)).toMatchObject({ value: 'assistant-value', scope: 'assistant', scopeId: AGENT });

    const projectOnly = await resolveParams(provider, { orgId: ORG, projectId: PROJECT });
    expect(projectOnly.get(KEY)).toMatchObject({ value: 'project-value', scope: 'project', scopeId: PROJECT });

    const platformOnly = await resolveParams(provider, { orgId: ORG });
    expect(platformOnly.get(KEY)).toMatchObject({ value: 'platform-value', scope: 'platform', scopeId: null });
  });

  it('判据 3：同 key 两层不同值 → conflict 条目，且各层条目全保留', async () => {
    const { controller, service, provider } = await harness();
    const CODE = 'env';

    expect(
      (await postParam(controller, { resourceType: 'param', scope: 'platform', key: CODE, value: 'platform-env' })).status,
    ).toBe(201);
    expect(
      (await postParam(controller, {
        resourceType: 'param',
        scope: 'user',
        scopeId: USER,
        key: CODE,
        value: 'user-env',
      })).status,
    ).toBe(201);

    const merged = await service.merge('param', { orgId: ORG, userId: USER });
    const entry = merged.entries.find((item) => item.key === CODE);
    expect(entry).toBeDefined();
    if (entry === undefined) throw new Error(`合并结果缺少 ${CODE}`);

    // 打 conflict，且只此一条冲突
    expect(entry.status).toBe('conflict');
    expect(merged.conflicts.map((item) => item.key)).toEqual([CODE]);

    // 各层条目全部保留：两条都在，按 user → platform 排列，值各自原样
    expect(entry.layers.map((layer) => layer.scope)).toEqual(['user', 'platform']);
    expect(entry.layers.map((layer) => layer.resource.value)).toEqual(['user-env', 'platform-env']);

    // 生效值取最高优先层（user），冲突不静默改写优先级
    expect(entry.active.scope).toBe('user');
    expect(entry.active.value).toBe('user-env');

    // 存储底座里两层各自一条，低优先层没有被覆盖或删除 —— "全部保留"落到持久层而非只在视图里
    const platformRows = await provider.list({ resourceType: 'param', scope: 'platform', scopeId: null });
    const userRows = await provider.list({ resourceType: 'param', scope: 'user', scopeId: USER });
    expect(platformRows.filter((row) => row.key === CODE)).toHaveLength(1);
    expect(userRows.filter((row) => row.key === CODE)).toHaveLength(1);
    expect(platformRows.find((row) => row.key === CODE)?.value).toBe('platform-env');
    expect(userRows.find((row) => row.key === CODE)?.value).toBe('user-env');

    // 冲突期间解析仍给出唯一生效值（user），不因冲突变成"两值并存"
    const params = await resolveParams(provider, { orgId: ORG, userId: USER });
    expect(params.get(CODE)?.value).toBe('user-env');
  });

  it('判据 4：{{param:k}} 渲染为 v；缺失时 keep/empty/throw 三策略各 1 例，throw 带 code', async () => {
    const { controller, service, provider } = await harness();
    const ctx = { orgId: ORG, userId: USER };

    expect(
      (await postParam(controller, { resourceType: 'param', scope: 'platform', key: 'k', value: 'v' })).status,
    ).toBe(201);

    // 写入 → 解析 → 渲染，全链路取值
    const params = await resolveParams(provider, ctx);
    const hit = renderTemplate('{{param:k}}', params);
    expect(hit.text).toBe('v');
    expect(hit.missing).toEqual([]);
    // 同样一条链路走 service.render（controller 的渲染入口由 I07 提供，此处只用服务层真实现）
    expect(await service.render('值={{param:k}}', ctx)).toEqual({ text: '值=v', missing: [] });

    const TEMPLATE = '值={{param:k}} 缺={{param:nope}}';

    // keep（默认）：占位原样保留，key 记入 missing
    const keep = renderTemplate(TEMPLATE, params);
    expect(keep.text).toBe('值=v 缺={{param:nope}}');
    expect(keep.missing).toEqual(['nope']);

    // empty：替换为空串，key 仍记入 missing
    const empty = renderTemplate(TEMPLATE, params, { onMissing: 'empty' });
    expect(empty.text).toBe('值=v 缺=');
    expect(empty.missing).toEqual(['nope']);

    // throw：抛 FourLibValidationError，且带机器可判的 code。
    // 「code」位在既有类型上是 (name, field) 二元组：field='param' 即"缺参数"码位
    // （fourlib.types.ts 本批禁碰，不能给 FourLibValidationError 新增 code 字段，也不改 render.ts 语义）。
    const thrown = captureThrow(() => renderTemplate(TEMPLATE, params, { onMissing: 'throw' }));
    expect(thrown).toBeInstanceOf(FourLibValidationError);
    if (!(thrown instanceof FourLibValidationError)) throw new Error('throw 策略没有抛 FourLibValidationError');
    expect(thrown.name).toBe('FourLibValidationError');
    expect(thrown.field).toBe('param');
    expect(thrown.reason).toContain('nope');

    // 服务层同策略同样抛（渲染不返回半截文本）
    await expect(service.render(TEMPLATE, ctx, { onMissing: 'throw' })).rejects.toBeInstanceOf(
      FourLibValidationError,
    );
  });
});
