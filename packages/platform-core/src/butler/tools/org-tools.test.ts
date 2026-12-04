import { describe, expect, it } from 'vitest';
import {
  ORG_TOOL_MAX_PAYLOAD_BYTES,
  ORG_TOOL_NAMES,
  OrgTools,
  type OrgToolContext,
} from './org-tools.js';
import type { OrgConfig, OrgConfigRepository } from '../../org/org-config.repository.js';
import type { Schedule, ScheduleCreateInput, ScheduleRepository } from '../../org/schedule.repository.js';

function ctx(over: Partial<OrgToolContext> = {}): OrgToolContext {
  return { orgId: 'org-1', triggerEventId: 'evt-1', principalId: 'butler:org-1', agentId: 'agt_butler1', ...over };
}

interface FakeSchedules extends Pick<ScheduleRepository, 'create'> {
  creations: ScheduleCreateInput[];
  failCreate?: Error;
}

function fakeSchedules(): FakeSchedules {
  const repo: FakeSchedules = {
    creations: [],
    async create(input: ScheduleCreateInput): Promise<Schedule> {
      if (repo.failCreate) throw repo.failCreate;
      repo.creations.push(input);
      return {
        scheduleId: `sch_sm${repo.creations.length}`,
        orgId: input.orgId,
        ownerType: input.ownerType,
        ownerId: input.ownerId,
        title: input.title ?? '',
        payload: input.payload ?? {},
        fireAt: input.fireAt.toISOString(),
        repeatEverySeconds: input.repeatEverySeconds ?? null,
        status: 'pending',
        lastFiredAt: null,
        createdAt: new Date(1_700_000_000_000).toISOString(),
      };
    },
  };
  return repo;
}

function orgConfig(over: Partial<OrgConfig> = {}): OrgConfig {
  return {
    orgId: 'org-1',
    name: '一号组织',
    parentOrgId: null,
    responsibilities: '把 DSH 落地',
    members: [
      { uid: 'u-owner', role: 'owner' },
      { uid: 'u-admin', role: 'admin' },
      { uid: 'u-mem', role: 'member' },
    ],
    subscriptions: [],
    schedules: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    ...over,
  };
}

interface FakeOrgs extends Pick<OrgConfigRepository, 'get'> {
  docs: Map<string, OrgConfig>;
  failGet?: Error;
}

function fakeOrgs(...docs: OrgConfig[]): FakeOrgs {
  const map = new Map<string, OrgConfig>();
  for (const doc of docs) map.set(doc.orgId, doc);
  const repo: FakeOrgs = {
    docs: map,
    async get(orgId: string) {
      if (repo.failGet) throw repo.failGet;
      return map.get(orgId) ?? null;
    },
  };
  return repo;
}

function tools(schedules = fakeSchedules(), orgs = fakeOrgs(orgConfig()), opts?: { now?: () => number }) {
  return new OrgTools(
    schedules as unknown as ScheduleRepository,
    orgs as unknown as OrgConfigRepository,
    opts,
  );
}

describe('OrgTools 定义（B29-I39）', () => {
  it('tools/list：两条工具、名字稳定、入参不暴露 orgId/owner', () => {
    const defs = tools().definitions();
    expect(defs.map((d) => d.name)).toEqual([...ORG_TOOL_NAMES]);
    const create = defs.find((d) => d.name === 'schedule.create')!;
    const schema = create.inputSchema as {
      required: string[];
      properties: Record<string, unknown>;
    };
    expect(schema.required).toEqual(['fireAt']);
    expect(Object.keys(schema.properties).sort()).toEqual(['fireAt', 'payload', 'repeatEverySeconds', 'title']);
    expect(schema.properties).not.toHaveProperty('orgId');
    expect(schema.properties).not.toHaveProperty('ownerId');
    const members = defs.find((d) => d.name === 'org.members')!;
    expect((members.inputSchema as { properties: { role: { enum: string[] } } }).properties.role.enum).toEqual([
      'owner',
      'admin',
      'member',
    ]);
  });

  it('定义是副本：外部改返回值不影响下一次 tools/list', () => {
    const t = tools();
    const first = t.definitions();
    first[0].name = 'task.create' as never;
    expect(t.definitions()[0].name).toBe('schedule.create');
  });

  it('未知工具 / 缺 orgId 上下文 → 结构化错误，不抛错', async () => {
    const t = tools();
    expect(await t.call('schedule.delete', {}, ctx())).toMatchObject({
      isError: true,
      structuredContent: { ok: false, code: 'bad-arguments' },
    });
    expect(await t.call('org.members', {}, ctx({ orgId: '' }))).toMatchObject({
      isError: true,
      structuredContent: { ok: false, code: 'internal' },
    });
  });
});

describe('schedule.create（B29-I39）', () => {
  it('组织取上下文、归属取 agentId、一次性排程落 create', async () => {
    const schedules = fakeSchedules();
    const res = await tools(schedules).call(
      'schedule.create',
      { fireAt: '2026-12-05T09:00:00+08:00', title: '早会前看一遍任务' },
      ctx(),
    );
    expect(res.isError).toBeUndefined();
    expect(schedules.creations).toHaveLength(1);
    expect(schedules.creations[0]).toMatchObject({
      orgId: 'org-1',
      ownerType: 'agent',
      ownerId: 'agt_butler1',
      title: '早会前看一遍任务',
      repeatEverySeconds: null,
    });
    expect(schedules.creations[0].fireAt.toISOString()).toBe('2026-12-05T01:00:00.000Z');
    expect(res.structuredContent).toMatchObject({ ok: true, repeatEverySeconds: null });
  });

  it('模型硬塞 orgId/ownerId 不生效（组织与归属只能来自上下文）', async () => {
    const schedules = fakeSchedules();
    await tools(schedules).call(
      'schedule.create',
      { fireAt: '2026-12-05T09:00:00+08:00', orgId: 'org-evil', ownerId: 'agt_evil', ownerType: 'shadow' },
      ctx(),
    );
    expect(schedules.creations[0]).toMatchObject({ orgId: 'org-1', ownerId: 'agt_butler1', ownerType: 'agent' });
  });

  it('没有 agentId 时归属退化到 principalId；两者都空则 internal 且不写库', async () => {
    const withPrincipal = fakeSchedules();
    await tools(withPrincipal).call('schedule.create', { fireAt: '2026-12-05T09:00:00+08:00' }, ctx({ agentId: undefined }));
    expect(withPrincipal.creations[0]).toMatchObject({ ownerId: 'butler:org-1', ownerType: 'agent' });

    const empty = fakeSchedules();
    const res = await tools(empty).call(
      'schedule.create',
      { fireAt: '2026-12-05T09:00:00+08:00' },
      ctx({ agentId: '   ', principalId: '  ' }),
    );
    expect(res.structuredContent).toMatchObject({ code: 'internal' });
    expect(empty.creations).toHaveLength(0);
  });

  it('重复排程：repeatEverySeconds 透传，payload 透传', async () => {
    const schedules = fakeSchedules();
    const res = await tools(schedules).call(
      'schedule.create',
      { fireAt: '2026-12-05T09:00:00+08:00', repeatEverySeconds: 86_400, payload: { hint: '看昨天的日结' } },
      ctx(),
    );
    expect(res.isError).toBeUndefined();
    expect(schedules.creations[0]).toMatchObject({
      repeatEverySeconds: 86_400,
      payload: { hint: '看昨天的日结' },
    });
  });

  it('参数错误六连 → bad-arguments 且不写库', async () => {
    const schedules = fakeSchedules();
    const t = tools(schedules);
    const cases: Record<string, unknown>[] = [
      {}, // 缺 fireAt
      { fireAt: '' }, // 空 fireAt
      { fireAt: '不是时间' },
      { fireAt: 1_800_000_000 }, // 类型错
      { fireAt: '2026-12-05T09:00:00+08:00', repeatEverySeconds: 30 }, // < 60
      { fireAt: '2026-12-05T09:00:00+08:00', repeatEverySeconds: 60.5 }, // 非整数
      { fireAt: '2026-12-05T09:00:00+08:00', payload: [1, 2] }, // 数组
      { fireAt: '2026-12-05T09:00:00+08:00', payload: 'x' }, // 字符串
      { fireAt: '2026-12-05T09:00:00+08:00', payload: { big: 'x'.repeat(ORG_TOOL_MAX_PAYLOAD_BYTES) } }, // 过大
    ];
    for (const args of cases) {
      const res = await t.call('schedule.create', args, ctx());
      expect(res.structuredContent, JSON.stringify(args)).toMatchObject({ ok: false, code: 'bad-arguments' });
    }
    expect(schedules.creations).toHaveLength(0);
  });

  it('同触发事件重复调用 → 只落一条，第二次标 idempotent', async () => {
    const schedules = fakeSchedules();
    const t = tools(schedules);
    const args = { fireAt: '2026-12-05T09:00:00+08:00', title: '看板' };
    const first = await t.call('schedule.create', args, ctx());
    const second = await t.call('schedule.create', args, ctx());
    expect(schedules.creations).toHaveLength(1);
    expect(first.structuredContent?.idempotent).toBeUndefined();
    expect(second.structuredContent).toMatchObject({ ok: true, idempotent: true });
    expect((second.structuredContent?.schedule as Schedule).scheduleId).toBe(
      (first.structuredContent?.schedule as Schedule).scheduleId,
    );
  });

  it('换 trigger / 换参数 / 换组织各自重新执行', async () => {
    const schedules = fakeSchedules();
    const t = tools(schedules);
    const args = { fireAt: '2026-12-05T09:00:00+08:00' };
    await t.call('schedule.create', args, ctx());
    await t.call('schedule.create', args, ctx({ triggerEventId: 'evt-2' }));
    await t.call('schedule.create', { ...args, title: '换个标题' }, ctx());
    await t.call('schedule.create', args, ctx({ orgId: 'org-2' }));
    expect(schedules.creations).toHaveLength(4);
  });

  it('同键并发单飞：两个相同调用只落一条', async () => {
    const schedules = fakeSchedules();
    const t = tools(schedules);
    const args = { fireAt: '2026-12-05T09:00:00+08:00' };
    const [a, b] = await Promise.all([
      t.call('schedule.create', args, ctx()),
      t.call('schedule.create', args, ctx()),
    ]);
    expect(schedules.creations).toHaveLength(1);
    expect(a.structuredContent?.ok).toBe(true);
    expect(b.structuredContent).toMatchObject({ ok: true, idempotent: true });
  });

  it('失败不进幂等表（可改参数重试）；成功才进；TTL 过期重新执行', async () => {
    const schedules = fakeSchedules();
    let now = 1_700_000_000_000;
    const t = tools(schedules, fakeOrgs(orgConfig()), { now: () => now });
    schedules.failCreate = new Error('insert 失败');
    const bad = await t.call('schedule.create', { fireAt: '2026-12-05T09:00:00+08:00' }, ctx());
    expect(bad.structuredContent).toMatchObject({ ok: false, code: 'internal' });
    expect(t.stats().entries).toBe(0);

    schedules.failCreate = undefined;
    const good = await t.call('schedule.create', { fireAt: '2026-12-05T09:00:00+08:00' }, ctx());
    expect(good.structuredContent?.ok).toBe(true);
    expect(t.stats().entries).toBe(1);

    now += 60 * 60 * 1000 + 1; // TTL 过后
    const again = await t.call('schedule.create', { fireAt: '2026-12-05T09:00:00+08:00' }, ctx());
    expect(again.structuredContent?.idempotent).toBeUndefined();
    expect(schedules.creations).toHaveLength(2);
  });
});

describe('org.members（B29-I39）', () => {
  it('列全部成员：uid + role，带组织名与 count，不编造 displayName', async () => {
    const res = await tools().call('org.members', {}, ctx());
    expect(res.isError).toBeUndefined();
    const payload = res.structuredContent as { members: unknown[]; count: number; name: string };
    expect(payload.count).toBe(3);
    expect(payload.name).toBe('一号组织');
    expect(payload.members).toEqual([
      { uid: 'u-owner', role: 'owner' },
      { uid: 'u-admin', role: 'admin' },
      { uid: 'u-mem', role: 'member' },
    ]);
    for (const member of payload.members) {
      expect(Object.keys(member as object).sort()).toEqual(['role', 'uid']);
    }
    expect(res.content[0].text).toContain('u-owner(owner)');
  });

  it('role 过滤；过滤后为空也回成功（不是错误）', async () => {
    const t = tools();
    const admins = await t.call('org.members', { role: 'admin' }, ctx());
    expect((admins.structuredContent as { members: unknown[] }).members).toEqual([{ uid: 'u-admin', role: 'admin' }]);
    expect(admins.content[0].text).toContain('（admin）');

    const none = await tools(fakeSchedules(), fakeOrgs(orgConfig({ members: [] }))).call('org.members', {}, ctx());
    expect(none.isError).toBeUndefined();
    expect(none.structuredContent).toMatchObject({ ok: true, count: 0, members: [] });
    expect(none.content[0].text).toContain('没有成员');
  });

  it('非法 role → bad-arguments', async () => {
    const res = await tools().call('org.members', { role: 'boss' }, ctx());
    expect(res.structuredContent).toMatchObject({ ok: false, code: 'bad-arguments' });
  });

  it('组织未配置 → org-not-found；仓储报错 → internal', async () => {
    const missing = await tools(fakeSchedules(), fakeOrgs()).call('org.members', {}, ctx());
    expect(missing.structuredContent).toMatchObject({ ok: false, code: 'org-not-found' });

    const orgs = fakeOrgs(orgConfig());
    orgs.failGet = new Error('连接池已关闭');
    const broken = await tools(fakeSchedules(), orgs).call('org.members', {}, ctx());
    expect(broken.structuredContent).toMatchObject({ ok: false, code: 'internal' });
  });

  it('只读：不进幂等表，重复调用每次都读库（能看到刚加入的成员）', async () => {
    const orgs = fakeOrgs(orgConfig());
    const t = tools(fakeSchedules(), orgs);
    const first = await t.call('org.members', {}, ctx());
    expect((first.structuredContent as { count: number }).count).toBe(3);
    orgs.docs.set('org-1', orgConfig({ members: [...orgConfig().members, { uid: 'u-new', role: 'member' }] }));
    const second = await t.call('org.members', {}, ctx());
    expect((second.structuredContent as { count: number }).count).toBe(4);
    expect(second.structuredContent?.idempotent).toBeUndefined();
    expect(t.stats().entries).toBe(0);
  });
});
