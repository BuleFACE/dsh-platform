/**
 * B38-I01 单测：角色能力矩阵常量 × 契约章节（`docs/contracts/b38-api-v1.md`）。
 *
 * 判据（issue #457 §7）逐条落在这里：
 *   1. 16 行 × 5 主体 ＝ 80 格，**逐格**断言；期望值是一张字面量表（不循环生成，
 *      否则表错测试也错）。
 *   2. 两条红线（祖先写子孙成员 / 祖先与子孙成员对话）对**全部 5 个主体**都是 deny。
 *   3. `capabilitiesFor('admin')`：维护成员 / 维护智能体账户 / 管组织范围内插件 MCP → allow；
 *      改 `parent_org_id`、任何跨组织动作 → deny。
 *   4. 常量文件里**不出现任何 scope 词**（扫源码，出现即失败）。
 *   5. 契约 §2 表格行数 === 常量条目数，且 80 格与常量**逐格同词**。
 *   6. 本条不改行为：只断言本文件的性质，不 import `identity/**` 任何东西。
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CAPABILITY_QUALIFIERS,
  CAPABILITY_REASONS,
  ORG_ROLE_ACTIONS,
  ORG_ROLE_CAPABILITIES,
  ORG_ROLE_CAPABILITY_ROW_COUNT,
  ORG_ROLE_SUBJECTS,
  REDLINE_ACTIONS,
  STRUCTURAL_DENY,
  capabilitiesFor,
  isAllowed,
  type CapabilityDecision,
  type OrgRoleAction,
  type OrgRoleSubject,
} from './org-role-capabilities.js';

/** 检出根（`packages/platform-core/src/org` 往上四级）。 */
function repoRoot(): string {
  return resolve(dirname(__filename), '..', '..', '..', '..');
}

const CAPABILITIES_SOURCE = resolve(repoRoot(), 'packages/platform-core/src/org/org-role-capabilities.ts');
const CONTRACT_DOC = resolve(repoRoot(), 'docs/contracts/b38-api-v1.md');

/**
 * 一格 → 契约里用的那个词（`allow:REASON` / `allow:REASON@qualifier` / `deny:REASON`）。
 * 契约 §2 与本常量用**同一套词**这件事，就靠这个函数来回比。
 */
function tokenOf(decision: CapabilityDecision): string {
  const base = `${decision.outcome}:${decision.reason}`;
  return decision.qualifier === undefined ? base : `${base}@${decision.qualifier}`;
}

/* ───────────── 判据 1 的期望值：**字面量** 16 行 × 5 主体 ───────────── */

/**
 * 逐行照抄 `docs/design/B38-组织与管家权限模型.md` §三 与契约 §2。
 * 列序固定 ＝ `ORG_ROLE_SUBJECTS`（owner / admin / member / butler / ancestor-butler）。
 */
const EXPECTED: readonly (readonly [OrgRoleAction, string, string, string, string, string])[] = [
  [
    'org.basic_info.read',
    'allow:OWN_ORG_ALLOWED',
    'allow:OWN_ORG_ALLOWED',
    'allow:OWN_ORG_ALLOWED',
    'allow:OWN_ORG_ALLOWED',
    'allow:ANCESTOR_READ_ONLY@read-only',
  ],
  [
    'org.owner.read',
    'allow:OWN_ORG_ALLOWED',
    'allow:OWN_ORG_ALLOWED',
    'allow:OWN_ORG_ALLOWED',
    'allow:OWN_ORG_ALLOWED',
    'allow:ANCESTOR_READ_ONLY@read-only',
  ],
  [
    'org.member.list',
    'allow:OWN_ORG_ALLOWED',
    'allow:OWN_ORG_ALLOWED',
    'allow:OWN_ORG_ALLOWED',
    'allow:OWN_ORG_ALLOWED',
    'allow:ANCESTOR_READ_ONLY@read-only',
  ],
  [
    'org.task.list',
    'allow:OWN_ORG_ALLOWED',
    'allow:OWN_ORG_ALLOWED',
    'allow:SELF_TASKS_ONLY@self-only',
    'allow:OWN_ORG_ALLOWED',
    'allow:ANCESTOR_READ_ONLY@read-only',
  ],
  [
    'org.butler.read',
    'allow:OWN_ORG_ALLOWED',
    'allow:OWN_ORG_ALLOWED',
    'allow:OWN_ORG_ALLOWED',
    'allow:OWN_ORG_ALLOWED',
    'allow:ANCESTOR_READ_ONLY@read-only',
  ],
  [
    'org.library.read',
    'allow:LAYERED_READ@layered',
    'allow:LAYERED_READ@layered',
    'allow:LAYERED_READ@layered',
    'allow:LAYERED_READ@layered',
    'deny:ANCESTOR_CANNOT_READ_TENANT_LIBRARY',
  ],
  [
    'org.member.write',
    'allow:OWN_ORG_ALLOWED',
    'allow:OWN_ORG_ALLOWED',
    'deny:ROLE_NOT_PERMITTED',
    'deny:ROLE_NOT_PERMITTED',
    'deny:ANCESTOR_CANNOT_MAINTAIN_DESCENDANT_MEMBERS',
  ],
  [
    'org.agent_account.write',
    'allow:OWN_ORG_ALLOWED',
    'allow:OWN_ORG_ALLOWED',
    'deny:ROLE_NOT_PERMITTED',
    'deny:ROLE_NOT_PERMITTED',
    'deny:ANCESTOR_WRITE_FORBIDDEN',
  ],
  [
    'org.human_account.write',
    'allow:MANAGEMENT_RELATION_ONLY@management-relation-only',
    'allow:MANAGEMENT_RELATION_ONLY@management-relation-only',
    'deny:ROLE_NOT_PERMITTED',
    'deny:ROLE_NOT_PERMITTED',
    'deny:ANCESTOR_WRITE_FORBIDDEN',
  ],
  [
    'org.config.write',
    'allow:OWN_ORG_ALLOWED',
    'allow:OWN_ORG_ALLOWED',
    'deny:ROLE_NOT_PERMITTED',
    'deny:ROLE_NOT_PERMITTED',
    'deny:ANCESTOR_WRITE_FORBIDDEN',
  ],
  [
    'org.plugin_mcp.manage',
    'allow:OWN_ORG_ALLOWED',
    'allow:OWN_ORG_ALLOWED',
    'deny:ROLE_NOT_PERMITTED',
    'deny:ROLE_NOT_PERMITTED',
    'deny:ANCESTOR_WRITE_FORBIDDEN',
  ],
  [
    'org.butler.dm',
    'allow:OWN_ORG_ALLOWED@bidirectional',
    'allow:OWN_ORG_ALLOWED@bidirectional',
    'allow:OWN_ORG_ALLOWED@bidirectional',
    'allow:OWN_ORG_ALLOWED@bidirectional',
    'allow:DIRECT_CHILD_ONLY@direct-child',
  ],
  [
    'org.member.dm',
    'deny:NOT_APPLICABLE_TO_ROLE',
    'deny:NOT_APPLICABLE_TO_ROLE',
    'deny:NOT_APPLICABLE_TO_ROLE',
    'allow:BUTLER_BIDIRECTIONAL@bidirectional',
    'deny:ANCESTOR_CANNOT_DM_DESCENDANT_MEMBERS',
  ],
  [
    'org.butler.assign',
    'allow:OWN_ORG_ALLOWED',
    'allow:OWN_ORG_ALLOWED',
    'deny:ROLE_NOT_PERMITTED',
    'deny:NOT_APPLICABLE_TO_ROLE',
    'allow:DIRECT_CHILD_ONLY@direct-child',
  ],
  [
    'org.member.assign',
    'allow:OWN_ORG_ALLOWED',
    'allow:OWN_ORG_ALLOWED',
    'deny:ROLE_NOT_PERMITTED',
    'allow:OWN_ORG_ALLOWED',
    'deny:ANCESTOR_CANNOT_ASSIGN_DESCENDANT_MEMBERS',
  ],
  [
    'org.member.peer_dm',
    'deny:PEER_CHAT_OFF_PLATFORM@off-platform',
    'deny:PEER_CHAT_OFF_PLATFORM@off-platform',
    'deny:PEER_CHAT_OFF_PLATFORM@off-platform',
    'deny:PEER_CHAT_OFF_PLATFORM@off-platform',
    'deny:PEER_CHAT_OFF_PLATFORM@off-platform',
  ],
];

describe('B38-I01 · 能力矩阵常量', () => {
  it('主体恰好 5 个、动作恰好 16 个，且两者无重复', () => {
    expect([...ORG_ROLE_SUBJECTS]).toEqual(['owner', 'admin', 'member', 'butler', 'ancestor-butler']);
    expect(ORG_ROLE_ACTIONS.length).toBe(16);
    expect(new Set(ORG_ROLE_ACTIONS).size).toBe(16);
    expect(ORG_ROLE_CAPABILITY_ROW_COUNT).toBe(16);
    expect(Object.keys(ORG_ROLE_CAPABILITIES).length).toBe(16);
  });

  it('16 行 × 5 主体 ＝ 80 格逐格与字面量表一致', () => {
    expect(EXPECTED.length).toBe(16);
    // 常量里的动作顺序与字面量表一致（防「表里顺序被调过」而格子仍对上）
    expect([...ORG_ROLE_ACTIONS]).toEqual(EXPECTED.map((row) => row[0]));

    const mismatches: string[] = [];
    for (const [action, owner, admin, member, butler, ancestor] of EXPECTED) {
      const want: string[] = [owner, admin, member, butler, ancestor];
      ORG_ROLE_SUBJECTS.forEach((subject, index) => {
        const actual = tokenOf(ORG_ROLE_CAPABILITIES[action][subject]);
        if (actual !== want[index]) {
          mismatches.push(`${action} × ${subject}: 期望 ${String(want[index])}，实际 ${actual}`);
        }
      });
    }
    expect(mismatches).toEqual([]);
  });

  it('每一格都写全了（80 格，没有一格省略 / undefined）', () => {
    for (const action of ORG_ROLE_ACTIONS) {
      const row = ORG_ROLE_CAPABILITIES[action];
      expect(Object.keys(row).sort()).toEqual([...ORG_ROLE_SUBJECTS].sort());
      for (const subject of ORG_ROLE_SUBJECTS) {
        const cell: CapabilityDecision = row[subject];
        expect(cell.outcome === 'allow' || cell.outcome === 'deny').toBe(true);
        expect(CAPABILITY_REASONS).toContain(cell.reason);
        if (cell.qualifier !== undefined) {
          expect(CAPABILITY_QUALIFIERS).toContain(cell.qualifier);
        }
      }
    }
  });

  it('reason 串唯一（无重复登记）', () => {
    expect(new Set(CAPABILITY_REASONS).size).toBe(CAPABILITY_REASONS.length);
    expect(CAPABILITY_REASONS.length).toBe(18);
  });
});

/* ───────────── 判据 2：两条红线 × 全部 5 主体 = deny ───────────── */

describe('B38-I01 · 红线（结构性禁止，owner 也不行）', () => {
  it('红线动作表就是那两条', () => {
    expect([...REDLINE_ACTIONS]).toEqual(['org.member.cross_write', 'org.member.cross_dm']);
  });

  it('祖先写子孙成员 = deny，对全部 5 个主体', () => {
    for (const subject of ORG_ROLE_SUBJECTS) {
      const decision = capabilitiesFor(subject, 'org.member.cross_write');
      expect(decision).toEqual({
        outcome: 'deny',
        reason: 'ANCESTOR_CANNOT_MAINTAIN_DESCENDANT_MEMBERS',
      });
      // owner 也不行
      expect(isAllowed(subject, 'org.member.cross_write')).toBe(false);
    }
  });

  it('祖先跟子孙成员对话 = deny，对全部 5 个主体', () => {
    for (const subject of ORG_ROLE_SUBJECTS) {
      const decision = capabilitiesFor(subject, 'org.member.cross_dm');
      expect(decision).toEqual({ outcome: 'deny', reason: 'ANCESTOR_CANNOT_DM_DESCENDANT_MEMBERS' });
      expect(isAllowed(subject, 'org.member.cross_dm')).toBe(false);
    }
  });

  it('表内对应格子与表外红线用同一个 reason（不会漂成两套说法）', () => {
    expect(ORG_ROLE_CAPABILITIES['org.member.write']['ancestor-butler'].reason).toBe(
      'ANCESTOR_CANNOT_MAINTAIN_DESCENDANT_MEMBERS',
    );
    expect(ORG_ROLE_CAPABILITIES['org.member.dm']['ancestor-butler'].reason).toBe(
      'ANCESTOR_CANNOT_DM_DESCENDANT_MEMBERS',
    );
    expect(STRUCTURAL_DENY['org.member.cross_write']).toBe('ANCESTOR_CANNOT_MAINTAIN_DESCENDANT_MEMBERS');
    expect(STRUCTURAL_DENY['org.member.cross_dm']).toBe('ANCESTOR_CANNOT_DM_DESCENDANT_MEMBERS');
  });

  it('结构性禁止 5 条，全部主体一律 deny', () => {
    expect(Object.keys(STRUCTURAL_DENY).length).toBe(5);
    for (const [action, reason] of Object.entries(STRUCTURAL_DENY)) {
      for (const subject of ORG_ROLE_SUBJECTS) {
        expect(capabilitiesFor(subject, action)).toEqual({ outcome: 'deny', reason });
      }
    }
  });
});

/* ───────────── 判据 3：admin 的收窄定义 ───────────── */

describe('B38-I01 · admin 的能力（设计 §五-3：只有三类管理能力）', () => {
  it('allow：维护成员 / 维护智能体账户 / 管组织范围内插件 MCP', () => {
    for (const action of ['org.member.write', 'org.agent_account.write', 'org.plugin_mcp.manage']) {
      expect(capabilitiesFor('admin', action).outcome).toBe('allow');
    }
  });

  it('deny：改 parent_org_id（组织层级）', () => {
    expect(capabilitiesFor('admin', 'org.hierarchy.write')).toEqual({
      outcome: 'deny',
      reason: 'LAYER_CHANGE_OUT_OF_B38',
    });
  });

  it('deny：任何跨组织动作', () => {
    for (const action of ['org.cross.write', 'org.member.cross_write', 'org.member.cross_dm', 'org.member.cross_assign']) {
      expect(capabilitiesFor('admin', action).outcome).toBe('deny');
    }
  });

  it('org.config.write 不等于改层级：admin 能改配置，但不能借此改 parent_org_id', () => {
    expect(capabilitiesFor('admin', 'org.config.write').outcome).toBe('allow');
    expect(capabilitiesFor('admin', 'org.hierarchy.write').outcome).toBe('deny');
  });

  it('admin 与 owner 在本表里只有「同格」差异，不存在 admin 比 owner 更宽的一格', () => {
    for (const action of ORG_ROLE_ACTIONS) {
      const owner = ORG_ROLE_CAPABILITIES[action].owner.outcome;
      const admin = ORG_ROLE_CAPABILITIES[action].admin.outcome;
      if (admin === 'allow') expect(owner).toBe('allow');
    }
  });
});

/* ───────────── 判据 4：常量里不许出现 scope 词 ───────────── */

describe('B38-I01 · 能力 ≠ scope（常量文件不得出现 scope 词）', () => {
  const SCOPE_WORDS = [
    'org:read',
    'org:write',
    'preset:rw',
    'task:rw',
    'agent:rw',
    'event:write',
    'session:read',
    'ticker:fire',
    'session:rw',
    'plugin:rw',
    'mcp:rw',
  ];

  it('org-role-capabilities.ts 里 scope 词出现次数为 0', () => {
    const source = readFileSync(CAPABILITIES_SOURCE, 'utf8');
    for (const word of SCOPE_WORDS) {
      const hits = source.split(word).length - 1;
      expect({ word, hits }).toEqual({ word, hits: 0 });
    }
  });

  it('动作名一律 "." 分段，不用 ":" 分段', () => {
    const source = readFileSync(CAPABILITIES_SOURCE, 'utf8');
    for (const action of ORG_ROLE_ACTIONS) {
      expect(action.includes(':')).toBe(false);
      expect(source).toContain(`'${action}'`);
    }
  });
});

/* ───────────── 判据 5：契约章节与常量等长、逐格同词 ───────────── */

function tableRowsBetween(source: string, startMarker: string, endMarker: string): string[][] {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const block = source.slice(start + startMarker.length, end);
  const rows: string[][] = [];
  let seenHeader = false;
  for (const rawLine of block.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('|')) continue;
    if (!seenHeader) {
      seenHeader = true; // 表头
      continue;
    }
    const cells = line
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.trim());
    // 分隔行 | --- | --- | ...
    if (cells.every((cell) => /^:?-{3,}:?$/.test(cell))) continue;
    rows.push(cells);
  }
  return rows;
}

describe('B38-I01 · 契约章节 docs/contracts/b38-api-v1.md', () => {
  const contract = readFileSync(CONTRACT_DOC, 'utf8');

  it('§2 矩阵表行数 === 常量条目数（两边各改一边会红）', () => {
    const rows = tableRowsBetween(contract, '<!-- matrix-table:start -->', '<!-- matrix-table:end -->');
    expect(rows.length).toBe(Object.keys(ORG_ROLE_CAPABILITIES).length);
    expect(rows.length).toBe(ORG_ROLE_CAPABILITY_ROW_COUNT);
    expect(rows.length).toBe(16);
  });

  it('§2 矩阵表 80 格与常量逐格同词', () => {
    const rows = tableRowsBetween(contract, '<!-- matrix-table:start -->', '<!-- matrix-table:end -->');
    const mismatches: string[] = [];
    rows.forEach((cells, rowIndex) => {
      expect(cells.length).toBe(6);
      const action = (cells[0] ?? '').replace(/`/g, '');
      expect(action).toBe(ORG_ROLE_ACTIONS[rowIndex]);
      ORG_ROLE_SUBJECTS.forEach((subject, subjectIndex) => {
        const expected = tokenOf(ORG_ROLE_CAPABILITIES[action as OrgRoleAction][subject]);
        const actual = cells[subjectIndex + 1];
        if (actual !== expected) {
          mismatches.push(`第 ${rowIndex + 1} 行 ${action} × ${subject}: 契约 ${String(actual)}，常量 ${expected}`);
        }
      });
    });
    expect(mismatches).toEqual([]);
  });

  it('§2 矩阵表列头就是 5 个主体（顺序一致）', () => {
    const head = contract.split('<!-- matrix-table:start -->')[1] ?? '';
    const headerLine = head.split('\n').find((line) => line.trim().startsWith('|'));
    expect(headerLine).toBeDefined();
    const headerCells = (headerLine ?? '')
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.trim());
    expect(headerCells.length).toBe(6);
    expect(headerCells[1]).toContain('owner');
    expect(headerCells[2]).toContain('admin');
    expect(headerCells[3]).toContain('member');
    expect(headerCells[4]).toContain('butler');
    expect(headerCells[5]).toContain('ancestor-butler');
  });

  it('§3 结构性禁止表与 STRUCTURAL_DENY 逐条同词', () => {
    const rows = tableRowsBetween(contract, '<!-- structural-deny-table:start -->', '<!-- structural-deny-table:end -->');
    expect(rows.length).toBe(Object.keys(STRUCTURAL_DENY).length);
    for (const cells of rows) {
      expect(cells.length).toBe(3);
      const action = (cells[0] ?? '').replace(/`/g, '');
      expect(cells[1]).toBe('deny');
      expect(cells[2]).toBe(STRUCTURAL_DENY[action as keyof typeof STRUCTURAL_DENY]);
      for (const subject of ORG_ROLE_SUBJECTS) {
        expect(capabilitiesFor(subject, action).outcome).toBe('deny');
      }
    }
  });

  it('设计文档头写「13 个动作」与实际 16 行的不一致被写进了契约', () => {
    expect(contract).toContain('16 行');
    expect(contract).toContain('13 个动作');
  });
});

/* ───────────── 边界行为：fail-closed ───────────── */

describe('B38-I01 · capabilitiesFor 的兜底', () => {
  it('表外动作 → deny / ACTION_NOT_IN_MATRIX（未知即拒，不抛错）', () => {
    for (const subject of ORG_ROLE_SUBJECTS) {
      expect(capabilitiesFor(subject, 'org.made_up.action')).toEqual({
        outcome: 'deny',
        reason: 'ACTION_NOT_IN_MATRIX',
      });
    }
  });

  it('空串 / 大小写不同的动作名也是 deny（不做模糊匹配）', () => {
    expect(capabilitiesFor('owner', '').outcome).toBe('deny');
    expect(capabilitiesFor('owner', 'ORG.MEMBER.WRITE').outcome).toBe('deny');
  });

  it('本组织 owner 能做、祖先管家不能做的写动作对得上（读格子除外）', () => {
    const writeActions: readonly string[] = [
      'org.member.write',
      'org.agent_account.write',
      'org.human_account.write',
      'org.config.write',
      'org.plugin_mcp.manage',
    ];
    for (const action of writeActions) {
      expect(capabilitiesFor('owner', action).outcome).toBe('allow');
      expect(capabilitiesFor('member', action).outcome).toBe('deny');
      expect(capabilitiesFor('ancestor-butler', action).outcome).toBe('deny');
    }
  });

  it('isAllowed 与 capabilitiesFor 结论一致', () => {
    for (const action of ORG_ROLE_ACTIONS) {
      for (const subject of ORG_ROLE_SUBJECTS) {
        expect(isAllowed(subject, action)).toBe(capabilitiesFor(subject, action).outcome === 'allow');
      }
    }
  });

  it('纯函数：重复调用结果稳定（同格等值）', () => {
    for (const action of ORG_ROLE_ACTIONS) {
      for (const subject of ORG_ROLE_SUBJECTS as readonly OrgRoleSubject[]) {
        expect(capabilitiesFor(subject, action)).toEqual(capabilitiesFor(subject, action));
      }
    }
  });
});
