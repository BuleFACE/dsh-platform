/**
 * B35-I01 · org_node 仓储与装配单测（验收判据 1–4）。
 *
 * 证据口径（issue §7 evidence tier B）：本机无 pnpm/PG，这里不做真库连测——用 fake pool 断言
 * 「SQL 形态 + 入参 + 行映射 + 守卫」，用 .sql 文件做 DDL 防漂移与幂等闸门，用 `createOrgRuntime`
 * 断言「仓储注册上了、W1 两个槽位（B35-I11 起：激活态是真实例、休眠态仍 undefined）」。
 * 真库执行归部署侧 bootstrap（seed.mjs 递归执行
 * 非 `.down.sql`），本条只保证 DDL 自身幂等。
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PgPoolLike, PgPoolWithEnd } from '../session/session-binding.js';
import {
  ORG_NODE_DDL,
  ORG_NODE_DDL_DOWN,
  ORG_NODE_DEFAULT_LIMIT,
  ORG_NODE_MAX_TREE_DEPTH,
  ORG_NODE_REPOSITORY,
  ORG_NODE_STATUSES,
  OrgNodeRepository,
  isOrgNodeStatus,
} from './org-node.repository.js';
import { ORG_MEMBERS_SERVICE, PROJECT_REPOSITORY, createOrgRuntime } from './org.module.js';
import { OrgMembersService } from './members.service.js';
import { ProjectRbacGuard, ProjectRepository } from './project.repository.js';

class FakePool implements PgPoolLike {
  readonly calls: { text: string; params?: unknown[] }[] = [];
  private readonly queue: { rows: Record<string, unknown>[] }[] = [];

  enqueue(result: { rows: Record<string, unknown>[] }): this {
    this.queue.push(result);
    return this;
  }

  async query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> {
    this.calls.push({ text, params });
    const next = this.queue.shift();
    if (next === undefined) return { rows: [] };
    return next;
  }

  get lastCall(): { text: string; params?: unknown[] } {
    return this.calls[this.calls.length - 1] as { text: string; params?: unknown[] };
  }
}

class FakePoolWithEnd extends FakePool implements PgPoolWithEnd {
  ended = false;
  async end(): Promise<void> {
    this.ended = true;
  }
}

function orgNodeRow(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    org_id: 'org-a',
    display_name: '示例组织',
    parent_org_id: null,
    status: 'active',
    created_at: '2026-12-11T01:00:00.000Z',
    updated_at: '2026-12-11T01:00:00.000Z',
    ...overrides,
  };
}

const normalize = (sql: string): string => sql.replace(/\r\n/g, '\n').trimEnd();
const readSql = (name: string): string => readFileSync(path.join(__dirname, 'migrations', name), 'utf8');
/** 去掉 `--` 注释行，只留可执行语句：用来证明 down 只 drop 自己那张表。 */
const statementsOf = (sql: string): string =>
  sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .trim();

describe('取值校验与常量', () => {
  it('状态三态；其余值一律不认', () => {
    for (const s of ORG_NODE_STATUSES) expect(isOrgNodeStatus(s)).toBe(true);
    expect(ORG_NODE_STATUSES).toEqual(['active', 'suspended', 'archived']);
    expect(isOrgNodeStatus('deleted')).toBe(false);
    expect(isOrgNodeStatus('')).toBe(false);
    expect(isOrgNodeStatus(undefined)).toBe(false);
  });

  it('DI token 与默认分页稳定', () => {
    expect(ORG_NODE_REPOSITORY).toBe('ORG_NODE_REPOSITORY');
    expect(ORG_NODE_DEFAULT_LIMIT).toBe(100);
  });
});

describe('DDL 防漂移闸门（常量 ⇄ .sql 逐字一致）', () => {
  it('ORG_NODE_DDL 与 007_org_node.up.sql 一致（仅归一化行尾与末尾空白）', () => {
    expect(normalize(ORG_NODE_DDL)).toBe(normalize(readSql('007_org_node.up.sql')));
  });

  it('ORG_NODE_DDL_DOWN 与 007_org_node.down.sql 一致', () => {
    expect(normalize(ORG_NODE_DDL_DOWN)).toBe(normalize(readSql('007_org_node.down.sql')));
  });
});

describe('迁移结构：判据 1（org_id PK / display_name NOT NULL / status / created_at）', () => {
  it('PK 是 org_id 且非空，display_name NOT NULL 且非空', () => {
    expect(ORG_NODE_DDL).toContain('CREATE TABLE IF NOT EXISTS org_node');
    expect(ORG_NODE_DDL).toContain("org_id        TEXT PRIMARY KEY CHECK (org_id <> '')");
    expect(ORG_NODE_DDL).toContain("display_name  TEXT NOT NULL CHECK (display_name <> '')");
  });

  it('status 三态 CHECK、created_at / updated_at 带 DEFAULT now()', () => {
    expect(ORG_NODE_DDL).toContain("CHECK (status IN ('active','suspended','archived'))");
    expect(ORG_NODE_DDL).toContain('created_at    TIMESTAMPTZ NOT NULL DEFAULT now()');
    expect(ORG_NODE_DDL).toContain('updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()');
  });

  it('父组织自引用被 CHECK 挡住；parent 索引与 status 索引都在', () => {
    expect(ORG_NODE_DDL).toContain('chk_org_node_parent_not_self');
    expect(ORG_NODE_DDL).toContain('parent_org_id IS NULL OR parent_org_id <> org_id');
    expect(ORG_NODE_DDL).toContain('idx_org_node_parent');
    expect(ORG_NODE_DDL).toContain('idx_org_node_status');
  });

  it('不预埋多租户开关（无 enabled/tenant_mode 之类的列）', () => {
    expect(ORG_NODE_DDL).not.toMatch(/\b(enabled|tenant_mode|multi_tenant|is_tenant)\b/i);
  });
});

describe('迁移幂等：判据 4（up/down 可重复执行，且不做回填）', () => {
  it('up 全是 IF NOT EXISTS：重复执行不报错', () => {
    expect(ORG_NODE_DDL).toContain('CREATE TABLE IF NOT EXISTS org_node');
    const indexCount = ORG_NODE_DDL.split('CREATE INDEX IF NOT EXISTS').length - 1;
    expect(indexCount).toBe(2);
    // 只允许 IF NOT EXISTS 形态的 CREATE INDEX（裸 CREATE INDEX 重复执行会炸）
    expect(ORG_NODE_DDL.split('CREATE INDEX').length - 1).toBe(indexCount);
  });

  it('up 不含任何回填/改写（无 INSERT / ALTER / UPDATE）', () => {
    const body = statementsOf(ORG_NODE_DDL);
    expect(body).not.toMatch(/INSERT INTO/i);
    expect(body).not.toMatch(/ALTER TABLE/i);
    expect(body).not.toMatch(/^UPDATE /im);
  });

  it('down 只有一条 DROP TABLE IF EXISTS org_node：不动别的表，且可重复执行', () => {
    expect(statementsOf(ORG_NODE_DDL_DOWN)).toBe('DROP TABLE IF EXISTS org_node;');
  });
});

describe('create', () => {
  it('写库形态：INSERT + ON CONFLICT DO NOTHING，org_id 由调用方给，parent 缺省 NULL', async () => {
    const pool = new FakePool();
    const repo = new OrgNodeRepository(pool);
    pool.enqueue({ rows: [orgNodeRow()] });

    const created = await repo.create({ orgId: 'org-a', displayName: '示例组织' });

    const call = pool.lastCall;
    expect(call.text).toContain('INSERT INTO org_node');
    expect(call.text).toContain('ON CONFLICT (org_id) DO NOTHING');
    expect(call.text).toContain('RETURNING');
    expect(call.params).toEqual(['org-a', '示例组织', null]);
    expect(created).toEqual({
      orgId: 'org-a',
      displayName: '示例组织',
      parentOrgId: null,
      status: 'active',
      createdAt: '2026-12-11T01:00:00.000Z',
      updatedAt: '2026-12-11T01:00:00.000Z',
    });
  });

  it('带父组织透传 parentOrgId', async () => {
    const pool = new FakePool();
    const repo = new OrgNodeRepository(pool);
    pool.enqueue({ rows: [orgNodeRow({ parent_org_id: 'org-root' })] });
    const created = await repo.create({ orgId: 'org-a', displayName: '子组织', parentOrgId: 'org-root' });
    expect(pool.lastCall.params?.[2]).toBe('org-root');
    expect(created.parentOrgId).toBe('org-root');
  });

  it('已存在 → 抛错（不是静默 upsert 覆盖）', async () => {
    const pool = new FakePool();
    const repo = new OrgNodeRepository(pool);
    pool.enqueue({ rows: [] });
    await expect(repo.create({ orgId: 'org-a', displayName: '示例组织' })).rejects.toThrow(/已存在 org-a/);
  });

  it('非法入参一律不查库：空 orgId / 空 displayName / 空 parentOrgId / parent 等于自身', async () => {
    const pool = new FakePool();
    const repo = new OrgNodeRepository(pool);
    await expect(repo.create({ orgId: '', displayName: 'x' })).rejects.toThrow(/orgId/);
    await expect(repo.create({ orgId: '  ', displayName: 'x' })).rejects.toThrow(/orgId/);
    await expect(repo.create({ orgId: 'org-a', displayName: '' })).rejects.toThrow(/displayName/);
    await expect(repo.create({ orgId: 'org-a', displayName: 'x', parentOrgId: '' })).rejects.toThrow(
      /parentOrgId/,
    );
    await expect(
      repo.create({ orgId: 'org-a', displayName: 'x', parentOrgId: 'org-a' }),
    ).rejects.toThrow(/不能等于 orgId/);
    expect(pool.calls).toHaveLength(0);
  });

  it('行里状态非法 → 抛错（不把脏行当正常组织返回）', async () => {
    const pool = new FakePool();
    const repo = new OrgNodeRepository(pool);
    pool.enqueue({ rows: [orgNodeRow({ status: 'deleted' })] });
    await expect(repo.create({ orgId: 'org-a', displayName: '示例组织' })).rejects.toThrow(/状态非法/);
  });
});

describe('get', () => {
  it('命中 → 映射成 camelCase', async () => {
    const pool = new FakePool();
    const repo = new OrgNodeRepository(pool);
    pool.enqueue({ rows: [orgNodeRow({ org_id: 'org-b', display_name: 'B 组织', parent_org_id: 'org-a' })] });
    const node = await repo.get('org-b');
    expect(pool.lastCall.text).toContain('WHERE org_id = $1');
    expect(pool.lastCall.params).toEqual(['org-b']);
    expect(node?.orgId).toBe('org-b');
    expect(node?.parentOrgId).toBe('org-a');
  });

  it('空行 → null（不存在与读失败分开）', async () => {
    const pool = new FakePool();
    const repo = new OrgNodeRepository(pool);
    pool.enqueue({ rows: [] });
    expect(await repo.get('org-x')).toBeNull();
  });

  it('空 orgId 不查库', async () => {
    const pool = new FakePool();
    const repo = new OrgNodeRepository(pool);
    await expect(repo.get('')).rejects.toThrow(/orgId/);
    expect(pool.calls).toHaveLength(0);
  });
});

describe('list', () => {
  it('无过滤：SELECT + 稳定排序 + 默认 LIMIT 100', async () => {
    const pool = new FakePool();
    const repo = new OrgNodeRepository(pool);
    pool.enqueue({ rows: [orgNodeRow(), orgNodeRow({ org_id: 'org-b' })] });
    const nodes = await repo.list();
    const call = pool.lastCall;
    expect(call.text).toContain('ORDER BY created_at ASC, org_id ASC');
    expect(call.text).toContain('LIMIT $1');
    expect(call.text).not.toContain('WHERE');
    expect(call.params).toEqual([100]);
    expect(nodes.map((n) => n.orgId)).toEqual(['org-a', 'org-b']);
  });

  it('status 过滤下推为 SQL 条件', async () => {
    const pool = new FakePool();
    const repo = new OrgNodeRepository(pool);
    pool.enqueue({ rows: [orgNodeRow({ status: 'suspended' })] });
    const nodes = await repo.list({ status: 'suspended', limit: 5 });
    const call = pool.lastCall;
    expect(call.text).toContain('WHERE status = $1');
    expect(call.text).toContain('LIMIT $2');
    expect(call.params).toEqual(['suspended', 5]);
    expect(nodes[0]?.status).toBe('suspended');
  });

  it('parentOrgId=null → IS NULL（只列顶层）；给值 → 等值过滤', async () => {
    const pool = new FakePool();
    const repo = new OrgNodeRepository(pool);
    pool.enqueue({ rows: [] });
    await repo.list({ parentOrgId: null });
    expect(pool.lastCall.text).toContain('parent_org_id IS NULL');
    expect(pool.lastCall.params).toEqual([100]);

    pool.enqueue({ rows: [] });
    await repo.list({ parentOrgId: 'org-root', status: 'active' });
    expect(pool.lastCall.text).toContain('WHERE status = $1 AND parent_org_id = $2');
    expect(pool.lastCall.params).toEqual(['active', 'org-root', 100]);
  });

  it('非法 limit / 非法 status 不查库', async () => {
    const pool = new FakePool();
    const repo = new OrgNodeRepository(pool);
    await expect(repo.list({ limit: 0 })).rejects.toThrow(/limit/);
    await expect(repo.list({ limit: 1.5 })).rejects.toThrow(/limit/);
    await expect(repo.list({ status: 'deleted' as never })).rejects.toThrow(/status/);
    expect(pool.calls).toHaveLength(0);
  });
});

describe('updateStatus', () => {
  it('条件写库：SET status + 刷新 updated_at，返回新行', async () => {
    const pool = new FakePool();
    const repo = new OrgNodeRepository(pool);
    pool.enqueue({ rows: [orgNodeRow({ status: 'suspended', updated_at: '2026-12-12T03:00:00.000Z' })] });
    const node = await repo.updateStatus('org-a', 'suspended');
    const call = pool.lastCall;
    expect(call.text).toContain('UPDATE org_node');
    expect(call.text).toContain('SET status = $2, updated_at = now()');
    expect(call.text).toContain('WHERE org_id = $1');
    expect(call.params).toEqual(['org-a', 'suspended']);
    expect(node.status).toBe('suspended');
    expect(node.updatedAt).toBe('2026-12-12T03:00:00.000Z');
  });

  it('命中 0 行 → 抛错（不把不存在的组织当改成功）', async () => {
    const pool = new FakePool();
    const repo = new OrgNodeRepository(pool);
    pool.enqueue({ rows: [] });
    await expect(repo.updateStatus('org-x', 'archived')).rejects.toThrow(/组织不存在 org-x/);
  });

  it('非法 status / 空 orgId 不查库', async () => {
    const pool = new FakePool();
    const repo = new OrgNodeRepository(pool);
    await expect(repo.updateStatus('org-a', 'deleted' as never)).rejects.toThrow(/status/);
    await expect(repo.updateStatus('', 'active')).rejects.toThrow(/orgId/);
    expect(pool.calls).toHaveLength(0);
  });
});

describe('祖先链查询：isAncestor / ancestorsOf（B38-I03a 判据 1–6）', () => {
  it('三层 A→B→C：isAncestor 单次递归查询，起点是子孙、参数顺序钉死', async () => {
    const pool = new FakePool();
    const repo = new OrgNodeRepository(pool);
    pool.enqueue({ rows: [{ hit: 1 }] });

    expect(await repo.isAncestor('org-a', 'org-c')).toBe(true);

    const call = pool.lastCall;
    expect(call.text).toContain('WITH RECURSIVE up(org_id, parent_org_id, depth) AS');
    // 起点必须是「子孙」（$2），沿 parent_org_id 往上走；否则方向反了就会把越权判成合法
    expect(call.text).toContain('FROM org_node WHERE org_id = $2');
    expect(call.text).toContain('JOIN up ON p.org_id = up.parent_org_id');
    expect(call.text).toContain('WHERE org_id = $1');
    expect(call.params).toEqual(['org-a', 'org-c', ORG_NODE_MAX_TREE_DEPTH]);
    // 一条 SQL 走完：不是「按层循环查 N 次」（5 层以上会变成 N 次往返）
    expect(pool.calls).toHaveLength(1);
  });

  it('反向与同级都返回 false：C→A 不是祖先、A→A 严格不成立且不查库', async () => {
    const pool = new FakePool();
    const repo = new OrgNodeRepository(pool);
    pool.enqueue({ rows: [] });
    expect(await repo.isAncestor('org-c', 'org-a')).toBe(false);

    // 自身不是自己的祖先：直接短路，连库都不碰
    expect(await repo.isAncestor('org-a', 'org-a')).toBe(false);
    expect(pool.calls).toHaveLength(1);
  });

  it('组织不存在的行不抛错、也不算祖先', async () => {
    const pool = new FakePool();
    const repo = new OrgNodeRepository(pool);
    pool.enqueue({ rows: [] });
    expect(await repo.isAncestor('ghost', 'org-a')).toBe(false);
    pool.enqueue({ rows: [] });
    expect(await repo.isAncestor('org-a', 'ghost')).toBe(false);
  });

  it('空串 / 全空白入参抛错（与 get 同体例），且不查库', async () => {
    const pool = new FakePool();
    const repo = new OrgNodeRepository(pool);
    await expect(repo.isAncestor('', 'org-a')).rejects.toThrow(/ancestorOrgId/);
    await expect(repo.isAncestor('org-a', '  ')).rejects.toThrow(/descendantOrgId/);
    expect(pool.calls).toHaveLength(0);
  });

  it('ancestorsOf 自底向上、不含自身：C → [B, A]', async () => {
    const pool = new FakePool();
    const repo = new OrgNodeRepository(pool);
    pool.enqueue({
      rows: [
        { org_id: 'org-b', depth: 2 },
        { org_id: 'org-a', depth: 3 },
      ],
    });

    expect(await repo.ancestorsOf('org-c')).toEqual(['org-b', 'org-a']);

    const call = pool.lastCall;
    expect(call.text).toContain('WITH RECURSIVE up(org_id, parent_org_id, depth) AS');
    expect(call.text).toContain('ORDER BY depth ASC');
    expect(call.params).toEqual(['org-c', ORG_NODE_MAX_TREE_DEPTH]);
    expect(pool.calls).toHaveLength(1);
  });

  it('ancestorsOf：顶层组织 / 不存在的组织 → []（不抛错）', async () => {
    const pool = new FakePool();
    const repo = new OrgNodeRepository(pool);
    pool.enqueue({ rows: [] });
    expect(await repo.ancestorsOf('org-a')).toEqual([]);
    pool.enqueue({ rows: [] });
    expect(await repo.ancestorsOf('ghost')).toEqual([]);
  });

  it('ancestorsOf 空 orgId 抛错且不查库', async () => {
    const pool = new FakePool();
    const repo = new OrgNodeRepository(pool);
    await expect(repo.ancestorsOf('')).rejects.toThrow(/orgId/);
    expect(pool.calls).toHaveLength(0);
  });

  /**
   * 判据 5：脏数据成环必须有限步收敛。
   *
   * 单测口径（本机无 PG）：钉住 SQL 的防环两道闸 —— `CYCLE … SET is_cycle USING path`（PG 14+，
   * 发现环即停并把成环行标 is_cycle）+ `depth < 上限`（没被 CYCLE 认出来的病态链也有界）；
   * 再用「库已按该 SQL 返回带环结果」的桩断言映射层不会把环行当祖先、不会无限追加。
   * 真库执行证据见 issue #458 判据 0（PG 16.16 上以 VALUES 假树只读跑同一条 CTE，A→B→A 与 A→A 均有限返回）；
   * 最终验收归 PR CI 的 `pnpm test`。
   */
  it('成环脏数据（A→B→A / A→A）：CYCLE + 深度上限双闸，查询有限步返回', async () => {
    const pool = new FakePool();
    const repo = new OrgNodeRepository(pool);

    // A→B→A 时 ancestorsOf('A')：CYCLE 会在重复出现的 A 上标 is_cycle，过滤后只剩 B
    pool.enqueue({ rows: [{ org_id: 'org-b', depth: 2 }] });
    expect(await repo.ancestorsOf('org-a')).toEqual(['org-b']);
    const call = pool.lastCall;
    expect(call.text).toContain('CYCLE org_id SET is_cycle USING path');
    expect(call.text).toContain('NOT is_cycle');
    expect(call.text).toContain('up.depth < $2');
    expect(pool.calls).toHaveLength(1);

    // 自指脏数据（绕过 chk_org_node_parent_not_self 手工写入）：
    // ancestorsOf 无祖先、isAncestor 自己不认自己。
    pool.enqueue({ rows: [] });
    expect(await repo.ancestorsOf('org-self')).toEqual([]);
    expect(await repo.isAncestor('org-self', 'org-self')).toBe(false);

    // 深度上限本身是有限正整数，且真的被当参数下发（不是写死 0 或 undefined）
    expect(Number.isInteger(ORG_NODE_MAX_TREE_DEPTH)).toBe(true);
    expect(ORG_NODE_MAX_TREE_DEPTH).toBeGreaterThan(0);
  });
});

describe('装配：判据 3（org.module 注册 org_node 仓储 + W1 两个槽位接线状态）', () => {
  const PG = { DSH__SESSION__PG__URL: 'postgres://fake/db' };

  it('激活时 orgNodeRepository 注册，且与既有仓储共用同一个池', () => {
    const pool = new FakePoolWithEnd();
    const runtime = createOrgRuntime(PG, { createPool: (): PgPoolWithEnd => pool });
    expect(runtime.dormant).toBe(false);
    expect(runtime.orgNodeRepository).toBeInstanceOf(OrgNodeRepository);
    expect(runtime.pool).toBe(pool);
    // 既有四个仓储一个不少（不回归）
    expect(runtime.orgConfigRepository).toBeDefined();
    expect(runtime.presetRepository).toBeDefined();
    expect(runtime.taskRepository).toBeDefined();
    expect(runtime.scheduleRepository).toBeDefined();
  });

  it('休眠时不为 orgNodeRepository 建任何东西（零副作用）', () => {
    let created = 0;
    const runtime = createOrgRuntime(
      {},
      {
        createPool: (): PgPoolWithEnd => {
          created += 1;
          return new FakePoolWithEnd();
        },
      },
    );
    expect(runtime.dormant).toBe(true);
    expect(created).toBe(0);
    expect(runtime.orgNodeRepository).toBeUndefined();
  });

  it('W1 两个槽位在激活态是真实例（B35-I11 接线后不再是死槽），token 稳定', () => {
    const runtime = createOrgRuntime(PG, { createPool: (): PgPoolWithEnd => new FakePoolWithEnd() });
    // token 稳定性是真契约，与接线状态无关
    expect(ORG_MEMBERS_SERVICE).toBe('ORG_MEMBERS_SERVICE');
    expect(PROJECT_REPOSITORY).toBe('PROJECT_REPOSITORY');
    // 判据 1/2：实例真的被建出来，不是"工厂返回 runtime.xxx"但没人赋值的空转
    expect(runtime.orgMembersService).not.toBeUndefined();
    expect(runtime.orgMembersService).toBeInstanceOf(OrgMembersService);
    // `PROJECT_REPOSITORY` 只吐仓储；守卫与仓储共用同一个实例（否则守卫读不到仓储写的 project_member 行）
    expect(runtime.projectAccess).not.toBeUndefined();
    expect(runtime.projectAccess?.repository).toBeInstanceOf(ProjectRepository);
    expect(runtime.projectAccess?.guard).toBeInstanceOf(ProjectRbacGuard);
  });

  it('W1 两个槽位在休眠态仍 undefined（没有 PG 就一个实例都不建）', () => {
    let created = 0;
    const runtime = createOrgRuntime(
      {},
      {
        createPool: (): PgPoolWithEnd => {
          created += 1;
          return new FakePoolWithEnd();
        },
      },
    );
    expect(runtime.dormant).toBe(true);
    expect(created).toBe(0);
    expect(runtime.orgMembersService).toBeUndefined();
    expect(runtime.projectAccess).toBeUndefined();
  });
});
