/**
 * B38-I01 · 组织「角色 × 动作」能力矩阵（**纯判定常量，不接线**）。
 *
 * 权威来源只有一个：`docs/design/B38-组织与管家权限模型.md` §三「能力矩阵」。
 * 本文件是该表的**逐格转写**，§三 有几行这里就有几行；契约章节
 * `docs/contracts/b38-api-v1.md` §2 与本文件逐格同词，两边由 `org-role-capabilities.test.ts`
 * 的「契约表格行数 === 常量条目数」+「80 格逐格同词」两条断言钉死，改一边不改另一边会红。
 *
 * ── 为什么要有这张表（而不是继续用 scope 反推） ──
 *
 * `identity/auth.controller.ts:USER_SCOPE_BY_ROLE` 是**令牌级**粗粒度（11 个 scope 词），
 * 它回答的是「这个令牌能不能碰这个面」，而不是「这个角色能不能做这个动作」。
 * 用 scope 反推角色能力会漏判：写组织那个 scope 词对 `owner` 与 `admin` 是同一个词，于是
 * 「admin 能不能改 parent_org_id」在 scope 层永远问不出答案。
 * 所以**能力与 scope 必须分家**，且本文件**一个 scope 词都不许出现**（`org-role-capabilities.test.ts`
 * 里有一条现成的机械检查：扫本文件源码，命中任一「`<资源>` + `:` + `<动作>`」形态的 scope 词即失败；
 * 连注释里也不许写，否则那条检查就成了摆设）。
 * 动作名一律用 `.` 分段（`org.member.write`），**刻意不用 `:`**，就是为了不与 scope 词形混淆。
 *
 * ── 本条不做什么（越界即失败） ──
 *
 * - 不改 `USER_SCOPE_BY_ROLE`、不改 `toPlatformRole`：那是签发策略，属行为变更，不在 B38-I01。
 *   现状 `admin` 被折成 `owner`（拿 owner 全量 scope），拆开是 I03c 的活；影响判断见
 *   `docs/contracts/b38-api-v1.md` §7。
 * - 不接 `assertOrgAccess`（I03b/I03c）、不改任何守卫、不改任何控制器：本条只提供**可被调用**的
 *   纯函数与常量，没有任何运行时读者。
 *
 * ── 为什么是按主体铺满 5 列，而不是只判三档人类角色 ──
 *
 * §三 的列为 `owner` / `admin` / `member`（人类成员）＋ 本组织管家 ＋ 祖先组织管家。
 * 后两者不是 `org_membership.role` 的取值（库里只有 `owner|admin|member`，见
 * `session/migrations/002_org_membership.up.sql:10`），而是**主体类型**：管家是带 `act=agent`
 * 令牌的主体（`agent_kind ∈ {member,butler}`）。把 5 种主体放在同一张表里，是为了让
 * 「祖先管家永久禁止」这类跨主体的结构性质可以在同一处被断言，而不是散在三个 if 里。
 */

/* ───────────────────────────── 主体 ───────────────────────────── */

/**
 * 能力判定的主体。
 *
 * - `owner` / `admin` / `member`：人类成员，值取自 `org_membership.role`（三值，DB 权威）；
 * - `butler`：**本组织**管家（一个组织一个，主体化后才有令牌）；
 * - `ancestor-butler`：**祖先组织**的管家（`subject.orgId` 是 `target.orgId` 的某级祖先）。
 *
 * 注意：调用方不要拿 `toPlatformRole()` 的返回值直接当本参数传进来——那是两值口径
 * （`admin`→`owner`），传进来等于把 admin 升格成 owner，正好是 判据 0 要避免的那件事。
 */
export const ORG_ROLE_SUBJECTS = ['owner', 'admin', 'member', 'butler', 'ancestor-butler'] as const;
export type OrgRoleSubject = (typeof ORG_ROLE_SUBJECTS)[number];

/* ───────────────────────────── 动作 ───────────────────────────── */

/**
 * 16 个动作，顺序与 §三 表格自上而下逐行一致（第 n 个元素对应表第 n 行）。
 *
 * 表头写「13 个动作」，实际表格是 **16 行**，以表格为准（这个不一致已在 issue #457 回执点名）。
 * 差异来自三行容易被漏数的：「看该组织管家是谁」「跟本组织成员对话」「派活 → 本组织成员」。
 */
export const ORG_ROLE_ACTIONS = [
  'org.basic_info.read', //  1 看组织基本信息（名称 / 状态 / 父组织）
  'org.owner.read', //       2 看负责人是谁
  'org.member.list', //      3 看成员列表
  'org.task.list', //        4 看任务列表 / 进度
  'org.butler.read', //      5 看该组织管家是谁
  'org.library.read', //     6 读四库（knowledge / rule / param）
  'org.member.write', //     7 维护成员（加 / 移 / 改角色）
  'org.agent_account.write', //  8 维护智能体账户（agent_identity + 凭据）
  'org.human_account.write', //  9 维护人类账号
  'org.config.write', //    10 改组织配置（preset / subscriptions / schedules）
  'org.plugin_mcp.manage', // 11 管理组织范围内插件 / MCP 连接
  'org.butler.dm', //       12 跟本组织管家对话
  'org.member.dm', //       13 跟本组织成员对话
  'org.butler.assign', //   14 派活 → 本组织管家
  'org.member.assign', //   15 派活 → 本组织成员
  'org.member.peer_dm', //  16 成员 ↔ 成员对话
] as const;
export type OrgRoleAction = (typeof ORG_ROLE_ACTIONS)[number];

/* ───────────────────────────── 判定结果 ───────────────────────────── */

/**
 * 只两值。**没有第三种 `unknown` / `inherit` / `not-applicable` 值**：
 * 判定点（I03 的 `assertOrgAccess`）只需要「放行 / 拒绝」两种结局，多一个值就多一条
 * fail-open 的分支——§三 里写「—」或「平台不涉及」的格子，在这张表里都是 `deny`，
 * 只是 reason 不同（`NOT_APPLICABLE_TO_ROLE` / `PEER_CHAT_OFF_PLATFORM`），
 * 对调用方来说一律按拒绝处理，符合「脏输入只许导致少放行」的既有口径。
 */
export type CapabilityOutcome = 'allow' | 'deny';

/**
 * 稳定 reason 串（SCREAMING_SNAKE）。**只增不改**：这些串会被 I03c 的判定点透出给审计与
 * 回执断言，改串等于改契约。新增能力出现新语义时才加新串。
 */
export const CAPABILITY_REASONS = [
  // ── allow ──
  'OWN_ORG_ALLOWED', //                           本组织内按角色放行
  'SELF_TASKS_ONLY', //                           仅自己的任务（member）
  'LAYERED_READ', //                              按层读四库
  'ANCESTOR_READ_ONLY', //                        祖先只读（递归可见全部子孙）
  'DIRECT_CHILD_ONLY', //                         祖先仅对**直接下级**可动作（一跳）
  'MANAGEMENT_RELATION_ONLY', //                  只到「成员关系」为止（账号本体在门户）
  'BUTLER_BIDIRECTIONAL', //                      管家 ↔ 本组织成员，双向都能发起
  // ── deny ──
  'ROLE_NOT_PERMITTED', //                        本组织内角色能力不足
  'NOT_APPLICABLE_TO_ROLE', //                    该动作对本主体不成立（§三 写作「—」）
  'PEER_CHAT_OFF_PLATFORM', //                    成员 ↔ 成员对话由令通 / Matrix 提供，平台不判
  'ANCESTOR_CANNOT_READ_TENANT_LIBRARY', //       祖先读子孙四库＝跨租户穿透，禁
  'ANCESTOR_WRITE_FORBIDDEN', //                  祖先对子孙的写动作一律禁
  'ANCESTOR_CANNOT_MAINTAIN_DESCENDANT_MEMBERS', // **红线一**：祖先维护子孙成员，结构性永久禁止
  'ANCESTOR_CANNOT_DM_DESCENDANT_MEMBERS', //      **红线二**：祖先与子孙成员对话，结构性永久禁止
  'ANCESTOR_CANNOT_ASSIGN_DESCENDANT_MEMBERS', //  祖先给子孙成员派活，结构性永久禁止
  'LAYER_CHANGE_OUT_OF_B38', //                   改 parent_org_id / 组织层级，B38 整批不给
  'CROSS_ORG_WRITE_FORBIDDEN', //                 任何跨组织写，B38 整批不给
  'ACTION_NOT_IN_MATRIX', //                      表外动作，fail-closed（未知即拒）
] as const;
export type CapabilityReason = (typeof CAPABILITY_REASONS)[number];

/**
 * 限定词：`allow` 不等于「无条件放行」。判定点看到 `qualifier` 就必须把限定条件也判一遍
 * （例如 `self-only` 要再比 `task.assignee === subject.id`，`direct-child` 要再比
 * `subject.orgId === parent_org_id(target)`）。留空 ＝ 无条件。
 */
export const CAPABILITY_QUALIFIERS = [
  'read-only', //                  只读
  'self-only', //                  仅自己的数据
  'layered', //                    按层（四库 scope 层）
  'bidirectional', //              双向（互相能发起）
  'direct-child', //               仅直接下级（一跳）
  'management-relation-only', //   只到「成员关系」为止，账号本体不归平台
  'off-platform', //               平台不参与，由令通 / Matrix 提供
] as const;
export type CapabilityQualifier = (typeof CAPABILITY_QUALIFIERS)[number];

/** 一格判定。`qualifier` 省略 ＝ 无条件。 */
export interface CapabilityDecision {
  readonly outcome: CapabilityOutcome;
  readonly reason: CapabilityReason;
  readonly qualifier?: CapabilityQualifier;
}

/* ─────────────────────── 能力矩阵：16 行 × 5 主体 ─────────────────────── */

/**
 * §三 表格的逐格转写。**这是唯一真相源**，契约章节 §2 是它的同词镜像。
 *
 * 读法：`ORG_ROLE_CAPABILITIES['org.member.write']['admin']` ＝ `{allow, OWN_ORG_ALLOWED}`。
 * 每格都写全（不写「缺省继承」「同上」），因为任何「省略即默认」的写法都会让某个格子
 * 悄悄变成 fail-open——80 格写满 80 次，就是要把这件事变得不可能。
 */
export const ORG_ROLE_CAPABILITIES = {
  'org.basic_info.read': {
    owner: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    admin: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    member: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    butler: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    'ancestor-butler': { outcome: 'allow', reason: 'ANCESTOR_READ_ONLY', qualifier: 'read-only' },
  },
  'org.owner.read': {
    owner: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    admin: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    member: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    butler: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    'ancestor-butler': { outcome: 'allow', reason: 'ANCESTOR_READ_ONLY', qualifier: 'read-only' },
  },
  'org.member.list': {
    owner: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    admin: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    member: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    butler: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    'ancestor-butler': { outcome: 'allow', reason: 'ANCESTOR_READ_ONLY', qualifier: 'read-only' },
  },
  'org.task.list': {
    owner: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    admin: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    member: { outcome: 'allow', reason: 'SELF_TASKS_ONLY', qualifier: 'self-only' },
    butler: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    'ancestor-butler': { outcome: 'allow', reason: 'ANCESTOR_READ_ONLY', qualifier: 'read-only' },
  },
  'org.butler.read': {
    owner: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    admin: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    member: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    butler: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    'ancestor-butler': { outcome: 'allow', reason: 'ANCESTOR_READ_ONLY', qualifier: 'read-only' },
  },
  'org.library.read': {
    owner: { outcome: 'allow', reason: 'LAYERED_READ', qualifier: 'layered' },
    admin: { outcome: 'allow', reason: 'LAYERED_READ', qualifier: 'layered' },
    member: { outcome: 'allow', reason: 'LAYERED_READ', qualifier: 'layered' },
    butler: { outcome: 'allow', reason: 'LAYERED_READ', qualifier: 'layered' },
    'ancestor-butler': { outcome: 'deny', reason: 'ANCESTOR_CANNOT_READ_TENANT_LIBRARY' },
  },
  'org.member.write': {
    owner: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    admin: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    member: { outcome: 'deny', reason: 'ROLE_NOT_PERMITTED' },
    butler: { outcome: 'deny', reason: 'ROLE_NOT_PERMITTED' },
    'ancestor-butler': { outcome: 'deny', reason: 'ANCESTOR_CANNOT_MAINTAIN_DESCENDANT_MEMBERS' },
  },
  'org.agent_account.write': {
    owner: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    admin: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    member: { outcome: 'deny', reason: 'ROLE_NOT_PERMITTED' },
    butler: { outcome: 'deny', reason: 'ROLE_NOT_PERMITTED' },
    'ancestor-butler': { outcome: 'deny', reason: 'ANCESTOR_WRITE_FORBIDDEN' },
  },
  'org.human_account.write': {
    owner: { outcome: 'allow', reason: 'MANAGEMENT_RELATION_ONLY', qualifier: 'management-relation-only' },
    admin: { outcome: 'allow', reason: 'MANAGEMENT_RELATION_ONLY', qualifier: 'management-relation-only' },
    member: { outcome: 'deny', reason: 'ROLE_NOT_PERMITTED' },
    butler: { outcome: 'deny', reason: 'ROLE_NOT_PERMITTED' },
    'ancestor-butler': { outcome: 'deny', reason: 'ANCESTOR_WRITE_FORBIDDEN' },
  },
  'org.config.write': {
    owner: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    admin: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    member: { outcome: 'deny', reason: 'ROLE_NOT_PERMITTED' },
    butler: { outcome: 'deny', reason: 'ROLE_NOT_PERMITTED' },
    'ancestor-butler': { outcome: 'deny', reason: 'ANCESTOR_WRITE_FORBIDDEN' },
  },
  'org.plugin_mcp.manage': {
    owner: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    admin: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    member: { outcome: 'deny', reason: 'ROLE_NOT_PERMITTED' },
    butler: { outcome: 'deny', reason: 'ROLE_NOT_PERMITTED' },
    'ancestor-butler': { outcome: 'deny', reason: 'ANCESTOR_WRITE_FORBIDDEN' },
  },
  'org.butler.dm': {
    owner: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED', qualifier: 'bidirectional' },
    admin: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED', qualifier: 'bidirectional' },
    member: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED', qualifier: 'bidirectional' },
    butler: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED', qualifier: 'bidirectional' },
    'ancestor-butler': { outcome: 'allow', reason: 'DIRECT_CHILD_ONLY', qualifier: 'direct-child' },
  },
  'org.member.dm': {
    owner: { outcome: 'deny', reason: 'NOT_APPLICABLE_TO_ROLE' },
    admin: { outcome: 'deny', reason: 'NOT_APPLICABLE_TO_ROLE' },
    member: { outcome: 'deny', reason: 'NOT_APPLICABLE_TO_ROLE' },
    butler: { outcome: 'allow', reason: 'BUTLER_BIDIRECTIONAL', qualifier: 'bidirectional' },
    'ancestor-butler': { outcome: 'deny', reason: 'ANCESTOR_CANNOT_DM_DESCENDANT_MEMBERS' },
  },
  'org.butler.assign': {
    owner: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    admin: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    member: { outcome: 'deny', reason: 'ROLE_NOT_PERMITTED' },
    butler: { outcome: 'deny', reason: 'NOT_APPLICABLE_TO_ROLE' },
    'ancestor-butler': { outcome: 'allow', reason: 'DIRECT_CHILD_ONLY', qualifier: 'direct-child' },
  },
  'org.member.assign': {
    owner: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    admin: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    member: { outcome: 'deny', reason: 'ROLE_NOT_PERMITTED' },
    butler: { outcome: 'allow', reason: 'OWN_ORG_ALLOWED' },
    'ancestor-butler': { outcome: 'deny', reason: 'ANCESTOR_CANNOT_ASSIGN_DESCENDANT_MEMBERS' },
  },
  'org.member.peer_dm': {
    owner: { outcome: 'deny', reason: 'PEER_CHAT_OFF_PLATFORM', qualifier: 'off-platform' },
    admin: { outcome: 'deny', reason: 'PEER_CHAT_OFF_PLATFORM', qualifier: 'off-platform' },
    member: { outcome: 'deny', reason: 'PEER_CHAT_OFF_PLATFORM', qualifier: 'off-platform' },
    butler: { outcome: 'deny', reason: 'PEER_CHAT_OFF_PLATFORM', qualifier: 'off-platform' },
    'ancestor-butler': { outcome: 'deny', reason: 'PEER_CHAT_OFF_PLATFORM', qualifier: 'off-platform' },
  },
} as const satisfies Record<OrgRoleAction, Record<OrgRoleSubject, CapabilityDecision>>;

/** 契约章节与本表必须等长的行数（判据 5 的锚点，测试里比对）。 */
export const ORG_ROLE_CAPABILITY_ROW_COUNT = ORG_ROLE_ACTIONS.length;

/* ─────────────────────── 结构性禁止（表外的跨组织形态） ─────────────────────── */

/**
 * 表外动作的**结构性禁止**：任何主体一律 `deny`，且**没有配置项能打开**（铁律 1 / 2 / 5）。
 *
 * 为什么这些不占 §三 的 16 行：§三 说的是「**本组织内**这一格能不能做」，
 * 而这些描述的是「把同一动作伸到**祖先 → 子孙**这条轴上会怎样」——它是动作的**维度**，
 * 不是第 17 个动作。所以它们是表外的 deny 项，判定点在查 16 行表**之前**先查这张表。
 *
 * 两个最容易踩的：
 * - `org.member.cross_write`：祖先写子孙成员 —— **红线一**，`owner` 也不行（同一个组织里的
 *   owner 是「本组织 owner」，他伸到子孙组织的那条轴上就只是 `ancestor-butler`）。
 * - `org.member.cross_dm`：祖先跟子孙成员对话 —— **红线二**，同上。
 */
export const STRUCTURAL_DENY = {
  'org.member.cross_write': 'ANCESTOR_CANNOT_MAINTAIN_DESCENDANT_MEMBERS',
  'org.member.cross_dm': 'ANCESTOR_CANNOT_DM_DESCENDANT_MEMBERS',
  'org.member.cross_assign': 'ANCESTOR_CANNOT_ASSIGN_DESCENDANT_MEMBERS',
  // 改 parent_org_id / 组织层级：B38 整批不给（设计 §五-3「层级变更留 B37 / 更高角色」）。
  'org.hierarchy.write': 'LAYER_CHANGE_OUT_OF_B38',
  // 任何跨组织写：B38 整批不给（设计 §五-3「不给跨组织动作」）。
  'org.cross.write': 'CROSS_ORG_WRITE_FORBIDDEN',
} as const satisfies Record<string, CapabilityReason>;
export type StructuralDenyAction = keyof typeof STRUCTURAL_DENY;

/**
 * 判据 2 点名的**两条红线**（结构性禁止，不是配置项）。
 * 测试对这两个动作 × 全部 5 个主体逐格断言 `deny`。
 */
export const REDLINE_ACTIONS = ['org.member.cross_write', 'org.member.cross_dm'] as const;

/* ───────────────────────────── 判定函数 ───────────────────────────── */

function ownPropertyReasons(map: Record<string, CapabilityReason>, action: string): CapabilityReason | null {
  if (!Object.prototype.hasOwnProperty.call(map, action)) return null;
  return map[action] ?? null;
}

function matrixRowOf(action: string): Record<OrgRoleSubject, CapabilityDecision> | null {
  if (!Object.prototype.hasOwnProperty.call(ORG_ROLE_CAPABILITIES, action)) return null;
  return ORG_ROLE_CAPABILITIES[action as OrgRoleAction];
}

/**
 * **纯判定**：给 `(主体, 动作)` 回一格判定。无 IO、无副作用、不读任何环境。
 *
 * 查找顺序（顺序本身就是口径）：
 *   1. `STRUCTURAL_DENY`（红线 / 层级 / 跨组织写）→ `deny`，任何主体都一样；
 *   2. 16 行能力矩阵 → 该主体那一格；
 *   3. 都没有 → `deny / ACTION_NOT_IN_MATRIX`（**fail-closed**：不认识的动作一律拒，
 *      不抛错、不返回 undefined，让调用方没有「忘了判」的机会）。
 *
 * `action` 刻意收成 `string` 而不是 `OrgRoleAction`：判定点是唯一入口，上游传来的动作名
 * 可能是拼错的、也可能是 I03b 之后新增的，收窄成字面量联合只会把未知动作变成编译错误
 * 逼调用方 `as` 强转——那等于把 fail-closed 换成 fail-open。宽入参 + 运行时兜底才是对的。
 */
export function capabilitiesFor(subject: OrgRoleSubject, action: string): CapabilityDecision {
  const structural = ownPropertyReasons(STRUCTURAL_DENY, action);
  if (structural !== null) {
    return { outcome: 'deny', reason: structural };
  }

  const row = matrixRowOf(action);
  if (row === null) {
    return { outcome: 'deny', reason: 'ACTION_NOT_IN_MATRIX' };
  }

  return row[subject];
}

/** 便捷包装：只关心「放不放行」的调用方用这个（等价于 `capabilitiesFor(...).outcome === 'allow'`）。 */
export function isAllowed(subject: OrgRoleSubject, action: string): boolean {
  return capabilitiesFor(subject, action).outcome === 'allow';
}
