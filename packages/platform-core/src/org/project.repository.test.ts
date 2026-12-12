/**
 * B35-I03 · project / project_member 仓储 + 项目级 RBAC 单测（issue #371 验收判据 1–4）。
 *
 * 证据口径（issue §7 evidence tier B）：本机无 pnpm / PG，所以不连真库，但**也不用"enqueue 假结果"**——
 * 这里实现了一个小号的 `FakeProjectPg`：它按 SQL 前缀分派，在内存里维护 `project` / `project_member`
 * 两张表的行、唯一约束（含 `uq_project_owner_active_name` 与 owner 部分唯一索引）和外键。
 * 也就是说：**库的行为由假库给出，越权判定的行为全部来自被测源码 `ProjectRbacGuard`**，
 * 测试里没有一行"如果 uid 不在 members 里就 403"之类的自定义 filter（本批 I08 因此被打回，这里刻意避开）。
 *
 * 每个 RBAC 用例的路径都是：`new ProjectRepository(fakeDb)` + `new ProjectRbacGuard(repository)` → 真跑
 * `guard.authorize(...)`，断言的是 `ProjectAccessDenied`（status / code）与 `ProjectAccessDeniedError`，
 * 不是测试自己算的布尔值。**不走 Nest DI**（`PROJECT_REPOSITORY` 槽位接线归 I11，本条不碰 `org.module.ts`）。
 *
 * DDL 仍有防漂移闸门：常量 ⇄ `migrations/010_project.*.sql` 逐字比对（对齐 org_node / task 的既有做法）。
 * 真库执行归部署侧 bootstrap（seed.mjs 递归执行非 `.down.sql`），本条只保证 DDL 自身幂等。
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PgPoolLike } from '../session/session-binding.js';
import {
  PROJECT_ACTIONS,
  PROJECT_ARCHIVE_REASON_MAX,
  PROJECT_DDL,
  PROJECT_DDL_DOWN,
  PROJECT_DEFAULT_LIMIT,
  PROJECT_MEMBER_ROLES,
  PROJECT_NAME_MAX,
  PROJECT_STATUSES,
  ProjectAccessDeniedError,
  ProjectConflictError,
  ProjectOwnerImmutableError,
  ProjectRbacGuard,
  ProjectRepository,
  isProjectMemberRole,
  isProjectStatus,
} from './project.repository.js';
import type { ProjectAccessDenied } from './project.repository.js';

/* ───────────────────────────── 假库（真实语义，不是固定返回值） ───────────────────────────── */

/**
 * 内存版 `project` / `project_member`：只实现这两张表，遇到没覆盖的 SQL 直接抛错（防止源码改了 SQL 而
 * 假库悄悄返回空行、用例假绿）。
 */
class FakeProjectPg implements PgPoolLike {
  readonly queries: string[] = [];
  readonly projects = new Map<string, Record<string, unknown>>();
  readonly members = new Map<string, Record<string, unknown>>();
  private tick = 0;

  private now(): string {
    return new Date(Date.UTC(2026, 11, 12, 9, 0, 0) + this.tick++ * 1000).toISOString();
  }

  private memberKey(projectId: string, userId: string): string {
    return `${projectId}\u0000${userId}`;
  }

  private hasOwner(projectId: string): boolean {
    for (const row of this.members.values()) {
      if (row.project_id === projectId && row.role === 'owner') return true;
    }
    return false;
  }

  async query(text: string, params: unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> {
    const sql = text.replace(/\s+/g, ' ').trim();
    this.queries.push(sql);

    if (sql.startsWith('INSERT INTO project (')) {
      const [projectId, orgId, name, description, ownerUserId] = params.map((value) => String(value));
      for (const row of this.projects.values()) {
        if (row.owner_user_id === ownerUserId && row.name === name && row.status === 'active') {
          return { rows: [] }; // uq_project_owner_active_name
        }
      }
      if (this.projects.has(projectId)) return { rows: [] };
      const at = this.now();
      const row: Record<string, unknown> = {
        project_id: projectId,
        org_id: orgId,
        name,
        description: description ?? '',
        owner_user_id: ownerUserId,
        status: 'active',
        created_at: at,
        updated_at: at,
        archived_at: null,
        archive_reason: null,
      };
      this.projects.set(projectId, row);
      return { rows: [{ ...row }] };
    }

    if (sql.startsWith('INSERT INTO project_member (')) {
      const projectId = String(params[0]);
      const userId = String(params[1]);
      const role = params.length >= 4 ? String(params[2]) : 'owner';
      const addedBy = params.length >= 4 ? String(params[3]) : String(params[1]);
      if (!this.projects.has(projectId)) {
        throw new Error(`假库：project_member 外键失败，项目不存在 ${projectId}`); // fk_project_member_project
      }
      const key = this.memberKey(projectId, userId);
      if (this.members.has(key)) return { rows: [] }; // PRIMARY KEY (project_id, user_id)
      if (role === 'owner' && this.hasOwner(projectId)) return { rows: [] }; // uq_project_member_single_owner
      const row: Record<string, unknown> = {
        project_id: projectId,
        user_id: userId,
        role,
        joined_at: this.now(),
        added_by: addedBy,
      };
      this.members.set(key, row);
      return { rows: [{ ...row }] };
    }

    if (sql.startsWith('SELECT') && sql.includes('FROM project WHERE project_id = $1')) {
      const row = this.projects.get(String(params[0]));
      return { rows: row === undefined ? [] : [{ ...row }] };
    }

    if (sql.startsWith('SELECT') && sql.includes('FROM project WHERE org_id = $1')) {
      const orgId = String(params[0]);
      const status = params.length === 3 ? String(params[1]) : undefined;
      const limit = Number(params[params.length - 1]);
      const rows = [...this.projects.values()]
        .filter((row) => row.org_id === orgId && (status === undefined || row.status === status))
        .sort((a, b) => {
          const at = String(a.created_at);
          const bt = String(b.created_at);
          if (at !== bt) return at < bt ? 1 : -1;
          return String(a.project_id) < String(b.project_id) ? 1 : -1;
        })
        .slice(0, limit)
        .map((row) => ({ ...row }));
      return { rows };
    }

    if (
      sql.startsWith('SELECT') &&
      sql.includes('FROM project_member WHERE project_id = $1 AND user_id = $2')
    ) {
      const row = this.members.get(this.memberKey(String(params[0]), String(params[1])));
      return { rows: row === undefined ? [] : [{ ...row }] };
    }

    if (sql.startsWith('SELECT') && sql.includes('FROM project_member WHERE project_id = $1')) {
      const projectId = String(params[0]);
      const rows = [...this.members.values()]
        .filter((row) => row.project_id === projectId)
        .sort((a, b) => {
          const at = String(a.joined_at);
          const bt = String(b.joined_at);
          if (at !== bt) return at < bt ? -1 : 1;
          return String(a.user_id) < String(b.user_id) ? -1 : 1;
        })
        .map((row) => ({ ...row }));
      return { rows };
    }

    if (sql.startsWith('DELETE FROM project_member')) {
      const key = this.memberKey(String(params[0]), String(params[1]));
      const row = this.members.get(key);
      if (row === undefined || row.role === 'owner') return { rows: [] };
      this.members.delete(key);
      return { rows: [{ ...row }] };
    }

    if (sql.startsWith('UPDATE project') && sql.includes("SET status = 'archived'")) {
      const row = this.projects.get(String(params[0]));
      if (row === undefined || row.status !== 'active') return { rows: [] };
      const at = this.now();
      row.status = 'archived';
      row.archive_reason = String(params[1]);
      row.archived_at = at;
      row.updated_at = at;
      return { rows: [{ ...row }] };
    }

    if (sql.startsWith('UPDATE project') && sql.includes("SET status = 'active'")) {
      const row = this.projects.get(String(params[0]));
      if (row === undefined || row.status !== 'archived') return { rows: [] };
      row.status = 'active';
      row.archived_at = null;
      row.archive_reason = null;
      row.updated_at = this.now();
      return { rows: [{ ...row }] };
    }

    throw new Error(`假库未覆盖的 SQL：${sql}`);
  }
}

const normalize = (sql: string): string => sql.replace(/\r\n/g, '\n').trimEnd();
const readSql = (name: string): string => readFileSync(path.join(__dirname, 'migrations', name), 'utf8');
/** 去掉 `--` 注释行，只留可执行语句。 */
const statementsOf = (sql: string): string =>
  sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .trim();

/**
 * 一次构造：假库 + 仓储 + 守卫。**直接 new，不经 Nest DI**（`PROJECT_REPOSITORY` 槽位接线归 I11）。
 * 所有 RBAC 用例都走这里，保证判定用的是源码里的 `ProjectRbacGuard`。
 */
function setup(): { db: FakeProjectPg; repository: ProjectRepository; guard: ProjectRbacGuard } {
  const db = new FakeProjectPg();
  const repository = new ProjectRepository(db);
  return { db, repository, guard: new ProjectRbacGuard(repository) };
}

/* ───────────────────────────── 常量 ───────────────────────────── */

describe('取值校验与常量', () => {
  it('两种状态、两种角色；其余值一律不认', () => {
    expect(PROJECT_STATUSES).toEqual(['active', 'archived']);
    expect(PROJECT_MEMBER_ROLES).toEqual(['owner', 'member']);
    expect(isProjectStatus('active')).toBe(true);
    expect(isProjectStatus('deleted')).toBe(false);
    expect(isProjectStatus(undefined)).toBe(false);
    expect(isProjectMemberRole('owner')).toBe(true);
    expect(isProjectMemberRole('admin')).toBe(false);
    expect(isProjectMemberRole(null)).toBe(false);
  });

  it('默认分页与列长上限对齐契约', () => {
    expect(PROJECT_DEFAULT_LIMIT).toBe(100);
    expect(PROJECT_NAME_MAX).toBe(128);
    expect(PROJECT_ARCHIVE_REASON_MAX).toBe(200);
    expect(PROJECT_ACTIONS).toEqual([
      'project:read',
      'project:write',
      'project:member:read',
      'project:member:manage',
    ]);
  });
});

/* ───────────────────────────── DDL ───────────────────────────── */

describe('DDL 防漂移闸门（常量 ⇄ .sql 逐字一致）', () => {
  it('PROJECT_DDL 与 010_project.up.sql 一致（仅归一化行尾与末尾空白）', () => {
    expect(normalize(PROJECT_DDL)).toBe(normalize(readSql('010_project.up.sql')));
  });

  it('PROJECT_DDL_DOWN 与 010_project.down.sql 一致', () => {
    expect(normalize(PROJECT_DDL_DOWN)).toBe(normalize(readSql('010_project.down.sql')));
  });
});

describe('迁移结构：判据 1（project 表）', () => {
  it('project_id 是 PK 且非空', () => {
    expect(PROJECT_DDL).toContain('CREATE TABLE IF NOT EXISTS project (');
    expect(PROJECT_DDL).toContain("project_id     TEXT PRIMARY KEY CHECK (project_id <> '')");
  });

  it('org_id 非空且外键指向 org_node(org_id)，ON DELETE RESTRICT', () => {
    expect(PROJECT_DDL).toContain("org_id         TEXT NOT NULL CHECK (org_id <> '')");
    expect(PROJECT_DDL).toContain('ADD CONSTRAINT fk_project_org_node');
    expect(PROJECT_DDL).toContain('FOREIGN KEY (org_id) REFERENCES org_node (org_id) ON DELETE RESTRICT');
  });

  it('name / status / created_at 齐备，status 只有 active|archived', () => {
    expect(PROJECT_DDL).toContain("name           TEXT NOT NULL CHECK (name <> ''");
    expect(PROJECT_DDL).toContain("CHECK (status IN ('active','archived'))");
    expect(PROJECT_DDL).toContain('created_at     TIMESTAMPTZ NOT NULL DEFAULT now()');
  });

  it('索引：org 维度、owner 维度、活跃内不重名（部分唯一索引）', () => {
    expect(PROJECT_DDL).toContain('idx_project_org_status ON project (org_id, status)');
    expect(PROJECT_DDL).toContain('idx_project_owner      ON project (owner_user_id)');
    expect(PROJECT_DDL).toContain('uq_project_owner_active_name');
    expect(PROJECT_DDL).toContain("ON project (owner_user_id, name) WHERE status = 'active'");
  });
});

describe('迁移结构：判据 2（project_member 表）', () => {
  it('(project_id, user_id) 复合主键 + role 两态', () => {
    expect(PROJECT_DDL).toContain('CREATE TABLE IF NOT EXISTS project_member (');
    expect(PROJECT_DDL).toContain('PRIMARY KEY (project_id, user_id)');
    expect(PROJECT_DDL).toContain("role       TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner','member'))");
    expect(PROJECT_DDL).toContain("added_by   TEXT NOT NULL CHECK (added_by <> '')");
  });

  it('project_id 外键指向 project(project_id)；owner 部分唯一索引；user 反查索引', () => {
    expect(PROJECT_DDL).toContain('ADD CONSTRAINT fk_project_member_project');
    expect(PROJECT_DDL).toContain('FOREIGN KEY (project_id) REFERENCES project (project_id) ON DELETE RESTRICT');
    expect(PROJECT_DDL).toContain('uq_project_member_single_owner');
    expect(PROJECT_DDL).toContain("ON project_member (project_id) WHERE role = 'owner'");
    expect(PROJECT_DDL).toContain('idx_project_member_user ON project_member (user_id)');
  });

  it('两条外键都走 pg_constraint 判重（PG 无 ADD CONSTRAINT IF NOT EXISTS）', () => {
    expect(PROJECT_DDL.split('DO $$').length - 1).toBe(2);
    expect(PROJECT_DDL.split('END $$;').length - 1).toBe(2);
    expect(PROJECT_DDL).toContain('SELECT 1 FROM pg_constraint');
    expect(PROJECT_DDL).toContain("conname = 'fk_project_org_node'");
    expect(PROJECT_DDL).toContain("conrelid = 'project'::regclass");
    expect(PROJECT_DDL).toContain("conname = 'fk_project_member_project'");
    expect(PROJECT_DDL).toContain("conrelid = 'project_member'::regclass");
    expect(PROJECT_DDL).toContain('ADD CONSTRAINT fk_project_org_node');
  });
});

describe('迁移幂等（判据 4）', () => {
  it('up 全是 IF NOT EXISTS：重复执行不报错', () => {
    const body = statementsOf(PROJECT_DDL); // 注释行可能提到 DDL 关键字，计数前先剔除
    const createTable = body.split('CREATE TABLE').length - 1;
    const createTableGuard = body.split('CREATE TABLE IF NOT EXISTS').length - 1;
    expect(createTable).toBe(2);
    expect(createTableGuard).toBe(2);

    const plainIndex = body.split('CREATE INDEX').length - 1;
    const plainIndexGuard = body.split('CREATE INDEX IF NOT EXISTS').length - 1;
    expect(plainIndex).toBe(3);
    expect(plainIndexGuard).toBe(3);

    const uniqueIndex = body.split('CREATE UNIQUE INDEX').length - 1;
    const uniqueIndexGuard = body.split('CREATE UNIQUE INDEX IF NOT EXISTS').length - 1;
    expect(uniqueIndex).toBe(2);
    expect(uniqueIndexGuard).toBe(2);
  });

  it('up 不做回填：无 INSERT / UPDATE / DELETE；ALTER 只出现在判重守卫里', () => {
    const body = statementsOf(PROJECT_DDL);
    expect(body).not.toMatch(/INSERT INTO/i);
    expect(body).not.toMatch(/^UPDATE /im);
    expect(body).not.toMatch(/^DELETE /im);
    // ALTER TABLE 只有 2 条，且都在 `DO $$ ... IF NOT EXISTS (pg_constraint) ... $$` 里
    expect(body.split('ALTER TABLE').length - 1).toBe(2);
    for (const block of body.split('DO $$').slice(1)) {
      expect(block).toContain('IF NOT EXISTS (');
      expect(block).toContain('pg_constraint');
    }
  });

  it('down 先成员后项目（外键顺序），且可重复执行', () => {
    expect(statementsOf(PROJECT_DDL_DOWN)).toBe(
      ['DROP TABLE IF EXISTS project_member;', 'DROP TABLE IF EXISTS project;'].join('\n'),
    );
  });
});

/* ───────────────────────────── 仓储 ───────────────────────────── */

describe('create：owner 自动成为成员行', () => {
  it('写库形态：project INSERT（ON CONFLICT DO NOTHING）+ owner 成员行', async () => {
    const { db, repository } = setup();
    const project = await repository.create({ orgId: 'org-a', name: '客服知识库', ownerUserId: 'u-owner' });

    expect(project.projectId).toMatch(/^prj_/);
    expect(project).toMatchObject({
      orgId: 'org-a',
      name: '客服知识库',
      description: '',
      ownerUserId: 'u-owner',
      status: 'active',
      archivedAt: null,
      archiveReason: null,
    });
    const owner = await repository.findMember(project.projectId, 'u-owner');
    expect(owner?.role).toBe('owner');
    expect(owner?.addedBy).toBe('u-owner');
    expect(db.queries.some((q) => q.includes('ON CONFLICT DO NOTHING'))).toBe(true);
  });

  it('同一 owner 活跃项目重名 → ProjectConflictError（不静默覆盖）', async () => {
    const { repository } = setup();
    await repository.create({ orgId: 'org-a', name: '同名项目', ownerUserId: 'u-owner' });
    await expect(
      repository.create({ orgId: 'org-a', name: '同名项目', ownerUserId: 'u-owner' }),
    ).rejects.toThrow(ProjectConflictError);
  });

  it('归档后同名可重建（部分唯一索引只管活跃）', async () => {
    const { repository } = setup();
    const first = await repository.create({ orgId: 'org-a', name: '同名项目', ownerUserId: 'u-owner' });
    await repository.archive(first.projectId, 'owner_left');
    const second = await repository.create({ orgId: 'org-a', name: '同名项目', ownerUserId: 'u-owner' });
    expect(second.projectId).not.toBe(first.projectId);
  });

  it('非法入参一律不查库：空 orgId / 空 name / 空 owner / 超长 name', async () => {
    const { db, repository } = setup();
    await expect(repository.create({ orgId: '', name: 'x', ownerUserId: 'u' })).rejects.toThrow(/orgId/);
    await expect(repository.create({ orgId: 'org-a', name: '  ', ownerUserId: 'u' })).rejects.toThrow(/name/);
    await expect(repository.create({ orgId: 'org-a', name: 'x', ownerUserId: '' })).rejects.toThrow(/ownerUserId/);
    await expect(
      repository.create({ orgId: 'org-a', name: 'x'.repeat(PROJECT_NAME_MAX + 1), ownerUserId: 'u' }),
    ).rejects.toThrow(/超长/);
    expect(db.queries).toHaveLength(0);
  });
});

describe('get / listByOrg', () => {
  it('get 命中映射成 camelCase；不存在返回 null', async () => {
    const { repository } = setup();
    const created = await repository.create({ orgId: 'org-a', name: 'p1', ownerUserId: 'u1' });
    const got = await repository.get(created.projectId);
    expect(got?.projectId).toBe(created.projectId);
    expect(await repository.get('prj_不存在')).toBeNull();
    await expect(repository.get('')).rejects.toThrow(/projectId/);
  });

  it('listByOrg 必须带 orgId，只列本组织；status 可过滤', async () => {
    const { repository } = setup();
    const a1 = await repository.create({ orgId: 'org-a', name: 'a1', ownerUserId: 'u1' });
    await repository.create({ orgId: 'org-a', name: 'a2', ownerUserId: 'u2' });
    await repository.create({ orgId: 'org-b', name: 'b1', ownerUserId: 'u3' });

    const inA = await repository.listByOrg('org-a');
    expect(inA.map((p) => p.name).sort()).toEqual(['a1', 'a2']);
    expect(inA.every((p) => p.orgId === 'org-a')).toBe(true);

    await repository.archive(a1.projectId, 'done');
    const activeA = await repository.listByOrg('org-a', { status: 'active' });
    expect(activeA.map((p) => p.name)).toEqual(['a2']);
    const archivedA = await repository.listByOrg('org-a', { status: 'archived' });
    expect(archivedA.map((p) => p.name)).toEqual(['a1']);

    await expect(repository.listByOrg('')).rejects.toThrow(/orgId/);
    await expect(repository.listByOrg('org-a', { limit: 0 })).rejects.toThrow(/limit/);
    await expect(repository.listByOrg('org-a', { status: 'deleted' as never })).rejects.toThrow(/status/);
  });
});

describe('成员读写：addMember / listMembers / removeMember', () => {
  it('加成员落 role=member；清单按加入顺序列出 owner 在前', async () => {
    const { repository } = setup();
    const project = await repository.create({ orgId: 'org-a', name: 'p', ownerUserId: 'u-owner' });
    await repository.addMember({ projectId: project.projectId, userId: 'u-b', addedBy: 'u-owner' });
    const members = await repository.listMembers(project.projectId);
    expect(members.map((m) => [m.userId, m.role])).toEqual([
      ['u-owner', 'owner'],
      ['u-b', 'member'],
    ]);
  });

  it('重复加成员 → ProjectConflictError；直接加 owner → ProjectOwnerImmutableError', async () => {
    const { repository } = setup();
    const project = await repository.create({ orgId: 'org-a', name: 'p', ownerUserId: 'u-owner' });
    await repository.addMember({ projectId: project.projectId, userId: 'u-b', addedBy: 'u-owner' });
    await expect(
      repository.addMember({ projectId: project.projectId, userId: 'u-b', addedBy: 'u-owner' }),
    ).rejects.toThrow(ProjectConflictError);
    await expect(
      repository.addMember({ projectId: project.projectId, userId: 'u-c', addedBy: 'u-owner', role: 'owner' }),
    ).rejects.toThrow(ProjectOwnerImmutableError);
  });

  it('owner 成员行不可移除；普通成员可移除；移除不存在成员 → 抛错', async () => {
    const { repository } = setup();
    const project = await repository.create({ orgId: 'org-a', name: 'p', ownerUserId: 'u-owner' });
    await repository.addMember({ projectId: project.projectId, userId: 'u-b', addedBy: 'u-owner' });

    await expect(repository.removeMember(project.projectId, 'u-owner')).rejects.toThrow(
      ProjectOwnerImmutableError,
    );
    const removed = await repository.removeMember(project.projectId, 'u-b');
    expect(removed.userId).toBe('u-b');
    expect(await repository.findMember(project.projectId, 'u-b')).toBeNull();
    await expect(repository.removeMember(project.projectId, 'u-b')).rejects.toThrow(/不是项目/);
  });
});

describe('状态机：archive / restore', () => {
  it('归档写 archived_at 与原因；重复归档抛冲突', async () => {
    const { repository } = setup();
    const project = await repository.create({ orgId: 'org-a', name: 'p', ownerUserId: 'u-owner' });
    const archived = await repository.archive(project.projectId, 'owner_left');
    expect(archived.status).toBe('archived');
    expect(archived.archivedAt).not.toBeNull();
    expect(archived.archiveReason).toBe('owner_left');
    await expect(repository.archive(project.projectId, 'again')).rejects.toThrow(ProjectConflictError);
  });

  it('恢复清空归档字段，成员行保留', async () => {
    const { repository } = setup();
    const project = await repository.create({ orgId: 'org-a', name: 'p', ownerUserId: 'u-owner' });
    await repository.addMember({ projectId: project.projectId, userId: 'u-b', addedBy: 'u-owner' });
    await repository.archive(project.projectId, 'owner_left');
    const restored = await repository.restore(project.projectId);
    expect(restored.status).toBe('active');
    expect(restored.archivedAt).toBeNull();
    expect(restored.archiveReason).toBeNull();
    expect((await repository.listMembers(project.projectId)).length).toBe(2);
    await expect(repository.restore(project.projectId)).rejects.toThrow(ProjectConflictError);
  });
});

/* ───────────────────────────── 判据 3：项目级 RBAC ───────────────────────────── */

describe('判据 3 · 项目级 RBAC：非成员 / 跨项目访问 → 403（真跑 ProjectRbacGuard）', () => {
  it('成员读项目 → 放行，且带出成员角色', async () => {
    const { repository, guard } = setup();
    const project = await repository.create({ orgId: 'org-a', name: 'p', ownerUserId: 'u-owner' });
    const result = await guard.authorize({ userId: 'u-owner', orgId: 'org-a' }, project.projectId, 'project:read');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.project.projectId).toBe(project.projectId);
      expect(result.membership.role).toBe('owner');
    }
  });

  it('**非成员访问项目资源 → 403 PROJECT_MEMBER_REQUIRED**', async () => {
    const { repository, guard } = setup();
    const project = await repository.create({ orgId: 'org-a', name: 'p', ownerUserId: 'u-owner' });

    const result = await guard.authorize({ userId: 'u-stranger', orgId: 'org-a' }, project.projectId, 'project:read');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
      expect(result.code).toBe('PROJECT_MEMBER_REQUIRED');
    }
  });

  it('**跨项目越权：A 是项目 1 的 owner，访问项目 2（同组织、非成员）→ 403**', async () => {
    const { repository, guard } = setup();
    const p1 = await repository.create({ orgId: 'org-a', name: 'p1', ownerUserId: 'u-a' });
    const p2 = await repository.create({ orgId: 'org-a', name: 'p2', ownerUserId: 'u-b' });
    // u-c 是 p2 的成员，但不是 p1 的成员
    await repository.addMember({ projectId: p2.projectId, userId: 'u-c', addedBy: 'u-b' });

    // 先证明仓储层照常能读到 p2（仓储无鉴权），拒绝只能来自守卫
    expect((await repository.get(p2.projectId))?.ownerUserId).toBe('u-b');

    const ownResult = await guard.authorize({ userId: 'u-a', orgId: 'org-a' }, p1.projectId, 'project:write');
    expect(ownResult.ok).toBe(true);

    const crossResult = await guard.authorize({ userId: 'u-a', orgId: 'org-a' }, p2.projectId, 'project:write');
    expect(crossResult.ok).toBe(false);
    if (!crossResult.ok) {
      expect(crossResult.status).toBe(403);
      expect(crossResult.code).toBe('PROJECT_MEMBER_REQUIRED');
    }

    // 成员 u-c 访问 p1 同样 403（双向越权都拒绝）
    const reverse = await guard.authorize({ userId: 'u-c', orgId: 'org-a' }, p1.projectId, 'project:read');
    expect(reverse.ok).toBe(false);
    if (!reverse.ok) expect(reverse.status).toBe(403);
  });

  it('assert 在拒绝时抛 ProjectAccessDeniedError（status=403 可直接映射 HTTP）', async () => {
    const { repository, guard } = setup();
    const project = await repository.create({ orgId: 'org-a', name: 'p', ownerUserId: 'u-owner' });
    await expect(
      guard.assert({ userId: 'u-stranger' }, project.projectId, 'project:read'),
    ).rejects.toThrow(ProjectAccessDeniedError);
    try {
      await guard.assert({ userId: 'u-stranger' }, project.projectId, 'project:read');
      throw new Error('本行不可达：非成员竟被放行');
    } catch (error) {
      expect(error).toBeInstanceOf(ProjectAccessDeniedError);
      const denied = error as ProjectAccessDeniedError;
      expect(denied.status).toBe(403);
      expect(denied.code).toBe('PROJECT_MEMBER_REQUIRED');
    }
  });

  it('跨组织 → 403 PROJECT_ORG_MISMATCH（即使正好是成员也拒）', async () => {
    const { repository, guard } = setup();
    const project = await repository.create({ orgId: 'org-a', name: 'p', ownerUserId: 'u-owner' });
    const result = await guard.authorize({ userId: 'u-owner', orgId: 'org-b' }, project.projectId, 'project:read');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
      expect(result.code).toBe('PROJECT_ORG_MISMATCH');
    }
  });

  it('成员管成员 → 403 PROJECT_OWNER_REQUIRED；owner 管成员放行', async () => {
    const { repository, guard } = setup();
    const project = await repository.create({ orgId: 'org-a', name: 'p', ownerUserId: 'u-owner' });
    await repository.addMember({ projectId: project.projectId, userId: 'u-b', addedBy: 'u-owner' });

    const memberDenied = await guard.authorize({ userId: 'u-b' }, project.projectId, 'project:member:manage');
    expect(memberDenied.ok).toBe(false);
    if (!memberDenied.ok) {
      expect(memberDenied.status).toBe(403);
      expect(memberDenied.code).toBe('PROJECT_OWNER_REQUIRED');
    }

    const ownerAllowed = await guard.authorize({ userId: 'u-owner' }, project.projectId, 'project:member:manage');
    expect(ownerAllowed.ok).toBe(true);
  });

  it('项目不存在 → 404 PROJECT_NOT_FOUND（与 403 区分，但都不吐数据）', async () => {
    const { guard } = setup();
    const result = await guard.authorize({ userId: 'u-owner', orgId: 'org-a' }, 'prj_不存在', 'project:read');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(404);
      expect(result.code).toBe('PROJECT_NOT_FOUND');
    }
  });

  it('归档项目：成员读放行，写 409 PROJECT_ARCHIVED', async () => {
    const { repository, guard } = setup();
    const project = await repository.create({ orgId: 'org-a', name: 'p', ownerUserId: 'u-owner' });
    await repository.archive(project.projectId, 'owner_left');

    expect((await guard.authorize({ userId: 'u-owner' }, project.projectId, 'project:read')).ok).toBe(true);
    const write = await guard.authorize({ userId: 'u-owner' }, project.projectId, 'project:write');
    expect(write.ok).toBe(false);
    if (!write.ok) {
      expect(write.status).toBe(409);
      expect(write.code).toBe('PROJECT_ARCHIVED');
    }
  });

  it('listMembers 便捷包装：先鉴权再吐成员清单（非成员拿不到清单）', async () => {
    const { repository, guard } = setup();
    const project = await repository.create({ orgId: 'org-a', name: 'p', ownerUserId: 'u-owner' });
    await repository.addMember({ projectId: project.projectId, userId: 'u-b', addedBy: 'u-owner' });

    const denied = await guard.listMembers({ userId: 'u-stranger' }, project.projectId, repository);
    expect(Array.isArray(denied)).toBe(false);
    if (!Array.isArray(denied)) {
      expect((denied as ProjectAccessDenied).status).toBe(403);
      expect((denied as ProjectAccessDenied).code).toBe('PROJECT_MEMBER_REQUIRED');
    }
    const allowed = await guard.listMembers({ userId: 'u-b' }, project.projectId, repository);
    expect(Array.isArray(allowed)).toBe(true);
    if (Array.isArray(allowed)) expect(allowed.map((m) => m.userId)).toEqual(['u-owner', 'u-b']);
  });

  it('非法入参不查库：空 userId / 空 projectId / 非法 action', async () => {
    const { db, guard } = setup();
    await expect(guard.authorize({ userId: '' }, 'prj_x', 'project:read')).rejects.toThrow(/userId/);
    await expect(guard.authorize({ userId: 'u' }, '', 'project:read')).rejects.toThrow(/projectId/);
    await expect(guard.authorize({ userId: 'u' }, 'prj_x', 'project:delete' as never)).rejects.toThrow(/action/);
    expect(db.queries).toHaveLength(0);
  });
});

/* ───────────────────────────── 判据 4：不依赖 Nest DI ───────────────────────────── */

describe('判据 4：实现可直接实例化，不依赖 org.module / Nest DI（接线归 I11）', () => {
  it('只给一个 pool 就能起仓储与守卫（构造函数即入口）', async () => {
    const db = new FakeProjectPg();
    const repository = new ProjectRepository(db);
    const guard = new ProjectRbacGuard(repository);
    expect(repository).toBeInstanceOf(ProjectRepository);
    expect(guard).toBeInstanceOf(ProjectRbacGuard);

    const project = await repository.create({ orgId: 'org-a', name: 'p', ownerUserId: 'u-owner' });
    expect((await guard.authorize({ userId: 'u-owner' }, project.projectId, 'project:read')).ok).toBe(true);
    // 守卫与仓储共用同一个池：仓储写的成员行，守卫立刻读得到（非成员照样 403）
    expect((await guard.authorize({ userId: 'u-stranger' }, project.projectId, 'project:read')).ok).toBe(false);
  });

  it('本文件不 import org.module（白名单外零改动，DI 由 I11 统一接）', () => {
    for (const name of ['project.repository.ts', 'project.repository.test.ts']) {
      const source = readFileSync(path.join(__dirname, name), 'utf8');
      expect(source).not.toMatch(/from '(\.\.?\/)+org\.module\.js'/);
      expect(source).not.toMatch(/import \{[^}]*createOrgRuntime[^}]*\}/);
    }
  });
});
