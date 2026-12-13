# DSH B38 平台侧契约（v1）：组织角色能力矩阵

| 项 | 值 |
| --- | --- |
| 文档版本 | v1（B38 · I01 首次登记；**纯判定口径，尚未接线**） |
| 基线 | `batch/37` @ `375d0a1` |
| 基线契约 | `docs/contracts/b29-api-v1.md`（角色 / scope）、`docs/contracts/b36-api-v1.md`（契约体例与错误码表） |
| 权威来源 | `packages/platform-core/src/org/org-role-capabilities.ts`（常量）＋ `docs/design/B38-组织与管家权限模型.md` §三（矩阵唯一来源） |
| 枚举口径 | 本文件 §2 / §3 的每一格都从上述常量逐格抄写，**用同一套词**；代码里没有的格子本文件不写 |
| 不在本条范围 | 判定点实现（`assertOrgAccess`，I03b/I03c）、祖先链查询、任何 HTTP 端点、任何守卫接线、`USER_SCOPE_BY_ROLE` 与 `toPlatformRole`（**一个字不动**）、`deploy/**`、任何迁移 |

## 0. 规矩

- 本文件是**能力**口径，不是 **scope** 口径。两者不许混：`scope` 是令牌级粗粒度（`org:read` / `org:write` …11 词，见 `b29-api-v1.md` §2.2），能力是「这个角色能不能做这个动作」。`ORG_ROLE_CAPABILITIES` 里**一个 scope 词都不许出现**，有单测机械扫描源码守着。
- 动作名一律 `.` 分段（`org.member.write`），刻意不用 `:`，避免与 scope 词形混淆。
- §2 的表格行数与常量条目数**必须相等**，且 80 格逐格同词；`org-role-capabilities.test.ts` 有一条断言同时钉这两件事，两边各改一边会红。
- 只增不改：新增动作往表尾追加并同号升版本；改已登记格子等于改行为，须另起 issue。
- **v1 尚未接线**：本文件登记的是「将成为判定依据的常量」，不是「当前线上行为」。当前线上行为仍由 `identity/auth.controller.ts:USER_SCOPE_BY_ROLE` 的 scope 决定（§7）。

## 1. 主体与动作的词表

### 1.1 主体（5 值）

| 主体 | 含义 | 取值来源 |
| --- | --- | --- |
| `owner` | 人类成员 · 组织负责人 | `org_membership.role = 'owner'` |
| `admin` | 人类成员 · 管理员 | `org_membership.role = 'admin'` |
| `member` | 人类成员 · 普通成员 | `org_membership.role = 'member'` |
| `butler` | **本组织**管家 | 管家主体化（I02）后签发的 `act=agent` 令牌；`agent_kind = 'butler'` |
| `ancestor-butler` | **祖先组织**管家（`subject.orgId` 是目标组织的某级祖先） | 同上；是否祖先由祖先链查询（I03b）判定 |

> `org_membership.role` 的权威值域是三值 `owner|admin|member`（`session/migrations/002_org_membership.up.sql:10` 的 `CHECK`）。`butler` / `ancestor-butler` **不是** role 取值，是**主体类型**。
>
> 调用方**不许**把 `toPlatformRole()` 的返回值当主体传进来：那是两值口径（`admin`→`owner`），传进来等于把 admin 升格成 owner。

### 1.2 动作（16 个，顺序＝§三 表格自上而下）

| # | 动作 id | §三 原文 |
| --- | --- | --- |
| 1 | `org.basic_info.read` | 看组织基本信息（名称 / 状态 / 父组织） |
| 2 | `org.owner.read` | 看负责人是谁 |
| 3 | `org.member.list` | 看成员列表 |
| 4 | `org.task.list` | 看任务列表 / 进度 |
| 5 | `org.butler.read` | 看该组织管家是谁 |
| 6 | `org.library.read` | 读四库（knowledge / rule / param） |
| 7 | `org.member.write` | 维护成员（加 / 移 / 改角色） |
| 8 | `org.agent_account.write` | 维护智能体账户（`agent_identity` + 凭据） |
| 9 | `org.human_account.write` | 维护人类账号 |
| 10 | `org.config.write` | 改组织配置（preset / subscriptions / schedules） |
| 11 | `org.plugin_mcp.manage` | 管理组织范围内插件 / MCP 连接 |
| 12 | `org.butler.dm` | 跟本组织管家对话 |
| 13 | `org.member.dm` | 跟本组织成员对话 |
| 14 | `org.butler.assign` | 派活 → 本组织管家 |
| 15 | `org.member.assign` | 派活 → 本组织成员 |
| 16 | `org.member.peer_dm` | 成员 ↔ 成员对话 |

> **行数不一致的说明（必须留在这里）**：设计文档头写「13 个动作」，`docs/design/B38-组织与管家权限模型.md` §三 的实际表格是 **16 行**。差的三行是「看该组织管家是谁」「跟本组织成员对话」「派活 → 本组织成员」——都被合并叙述过。**以表格为准，登记 16 行。**

## 2. 能力矩阵（16 行 × 5 主体 ＝ 80 格）

格子的写法就是常量里的 `outcome` + `reason`（+ `qualifier`，用 `@` 接）：

- `allow:<REASON>` / `allow:<REASON>@<qualifier>` / `deny:<REASON>`
- `allow` **不等于无条件放行**：带 `@qualifier` 的格子，判定点必须把限定条件也判一遍。

<!-- matrix-table:start -->
| 动作 | owner | admin | member | butler（本组织） | ancestor-butler（祖先） |
| --- | --- | --- | --- | --- | --- |
| `org.basic_info.read` | allow:OWN_ORG_ALLOWED | allow:OWN_ORG_ALLOWED | allow:OWN_ORG_ALLOWED | allow:OWN_ORG_ALLOWED | allow:ANCESTOR_READ_ONLY@read-only |
| `org.owner.read` | allow:OWN_ORG_ALLOWED | allow:OWN_ORG_ALLOWED | allow:OWN_ORG_ALLOWED | allow:OWN_ORG_ALLOWED | allow:ANCESTOR_READ_ONLY@read-only |
| `org.member.list` | allow:OWN_ORG_ALLOWED | allow:OWN_ORG_ALLOWED | allow:OWN_ORG_ALLOWED | allow:OWN_ORG_ALLOWED | allow:ANCESTOR_READ_ONLY@read-only |
| `org.task.list` | allow:OWN_ORG_ALLOWED | allow:OWN_ORG_ALLOWED | allow:SELF_TASKS_ONLY@self-only | allow:OWN_ORG_ALLOWED | allow:ANCESTOR_READ_ONLY@read-only |
| `org.butler.read` | allow:OWN_ORG_ALLOWED | allow:OWN_ORG_ALLOWED | allow:OWN_ORG_ALLOWED | allow:OWN_ORG_ALLOWED | allow:ANCESTOR_READ_ONLY@read-only |
| `org.library.read` | allow:LAYERED_READ@layered | allow:LAYERED_READ@layered | allow:LAYERED_READ@layered | allow:LAYERED_READ@layered | deny:ANCESTOR_CANNOT_READ_TENANT_LIBRARY |
| `org.member.write` | allow:OWN_ORG_ALLOWED | allow:OWN_ORG_ALLOWED | deny:ROLE_NOT_PERMITTED | deny:ROLE_NOT_PERMITTED | deny:ANCESTOR_CANNOT_MAINTAIN_DESCENDANT_MEMBERS |
| `org.agent_account.write` | allow:OWN_ORG_ALLOWED | allow:OWN_ORG_ALLOWED | deny:ROLE_NOT_PERMITTED | deny:ROLE_NOT_PERMITTED | deny:ANCESTOR_WRITE_FORBIDDEN |
| `org.human_account.write` | allow:MANAGEMENT_RELATION_ONLY@management-relation-only | allow:MANAGEMENT_RELATION_ONLY@management-relation-only | deny:ROLE_NOT_PERMITTED | deny:ROLE_NOT_PERMITTED | deny:ANCESTOR_WRITE_FORBIDDEN |
| `org.config.write` | allow:OWN_ORG_ALLOWED | allow:OWN_ORG_ALLOWED | deny:ROLE_NOT_PERMITTED | deny:ROLE_NOT_PERMITTED | deny:ANCESTOR_WRITE_FORBIDDEN |
| `org.plugin_mcp.manage` | allow:OWN_ORG_ALLOWED | allow:OWN_ORG_ALLOWED | deny:ROLE_NOT_PERMITTED | deny:ROLE_NOT_PERMITTED | deny:ANCESTOR_WRITE_FORBIDDEN |
| `org.butler.dm` | allow:OWN_ORG_ALLOWED@bidirectional | allow:OWN_ORG_ALLOWED@bidirectional | allow:OWN_ORG_ALLOWED@bidirectional | allow:OWN_ORG_ALLOWED@bidirectional | allow:DIRECT_CHILD_ONLY@direct-child |
| `org.member.dm` | deny:NOT_APPLICABLE_TO_ROLE | deny:NOT_APPLICABLE_TO_ROLE | deny:NOT_APPLICABLE_TO_ROLE | allow:BUTLER_BIDIRECTIONAL@bidirectional | deny:ANCESTOR_CANNOT_DM_DESCENDANT_MEMBERS |
| `org.butler.assign` | allow:OWN_ORG_ALLOWED | allow:OWN_ORG_ALLOWED | deny:ROLE_NOT_PERMITTED | deny:NOT_APPLICABLE_TO_ROLE | allow:DIRECT_CHILD_ONLY@direct-child |
| `org.member.assign` | allow:OWN_ORG_ALLOWED | allow:OWN_ORG_ALLOWED | deny:ROLE_NOT_PERMITTED | allow:OWN_ORG_ALLOWED | deny:ANCESTOR_CANNOT_ASSIGN_DESCENDANT_MEMBERS |
| `org.member.peer_dm` | deny:PEER_CHAT_OFF_PLATFORM@off-platform | deny:PEER_CHAT_OFF_PLATFORM@off-platform | deny:PEER_CHAT_OFF_PLATFORM@off-platform | deny:PEER_CHAT_OFF_PLATFORM@off-platform | deny:PEER_CHAT_OFF_PLATFORM@off-platform |
<!-- matrix-table:end -->

三条读表口径：

1. **「祖先＝只读」不是「祖先＝owner」**：同一列 5 个读格子是 `ANCESTOR_READ_ONLY@read-only`，即「能读到全部子孙，但只能读」；一旦是写动作，整列变 `deny`。
2. **`org.member.dm` 的 `deny:NOT_APPLICABLE_TO_ROLE`** 对应 §三 的「—」：人类成员与成员之间的对话不走平台，所以「owner 去 DM 本组织成员」这条路径在平台侧不成立（等价于拒绝，fail-closed）。真正合法的那一格是 `butler`。
3. **`org.member.peer_dm` 全列 `deny`** 对应 §三 的「平台不涉及」：令通（Matrix）原生能力，平台不实现、不拦截、不审计。写成 `deny` 是为了让判定点对这条路径**也**给出拒绝，而不是「没判过」。`@off-platform` 让审计能区分「平台拒绝」与「根本不归平台」。

## 3. 结构性禁止（表外的 5 个跨组织动作）

§三 说的是「**本组织内**这一格能不能做」。把同一动作伸到**祖先 → 子孙**这条轴上，另有 5 条**结构性禁止**——任何主体一律 `deny`，**没有配置项能打开**（铁律 1 / 2 / 5）。它们在表外，是因为它们是动作的**维度**，不是第 17 个动作。

<!-- structural-deny-table:start -->
| 动作 | 任何主体 | reason |
| --- | --- | --- |
| `org.member.cross_write` | deny | ANCESTOR_CANNOT_MAINTAIN_DESCENDANT_MEMBERS |
| `org.member.cross_dm` | deny | ANCESTOR_CANNOT_DM_DESCENDANT_MEMBERS |
| `org.member.cross_assign` | deny | ANCESTOR_CANNOT_ASSIGN_DESCENDANT_MEMBERS |
| `org.hierarchy.write` | deny | LAYER_CHANGE_OUT_OF_B38 |
| `org.cross.write` | deny | CROSS_ORG_WRITE_FORBIDDEN |
<!-- structural-deny-table:end -->

**两条红线（判据 2）**：`org.member.cross_write`（祖先写子孙成员）、`org.member.cross_dm`（祖先跟子孙成员对话）。

- 对**全部 5 个主体**都是 `deny`，**`owner` 也不行**。理由：`owner` 是「本组织 owner」；当他伸到子孙组织的那条轴上，他就是 `ancestor-butler`，而这条轴是结构性禁止，不是角色授予。
- 表里 `org.member.write` 的 `ancestor-butler` 格、`org.member.dm` 的 `ancestor-butler` 格，用的正是这两条 reason——**表内格子与表外禁止项同词**，所以「本组织内」与「跨组织」不会各自漂移成两套说法。

`org.hierarchy.write`（改 `parent_org_id` / 组织层级）与 `org.cross.write`（任何跨组织写）也是全主体 `deny`：设计 §五-3 明确「本批不给改组织层级、不给跨组织动作，层级变更留 B37 / 更高角色」。**注意 `org.config.write` 不包含 `parent_org_id`**——它只覆盖 preset / subscriptions / schedules。

## 4. 判定函数契约

```ts
capabilitiesFor(subject: OrgRoleSubject, action: string): CapabilityDecision
isAllowed(subject: OrgRoleSubject, action: string): boolean  // capabilitiesFor(...).outcome === 'allow'
```

返回形状：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `outcome` | `'allow' \| 'deny'` | 只有两值。没有 `unknown` / `inherit` / `not-applicable`——多一个值就多一条 fail-open 分支 |
| `reason` | `CapabilityReason` | 稳定串（§5），只增不改 |
| `qualifier?` | `CapabilityQualifier` | 省略＝无条件放行；有值＝判定点必须再判限定条件 |

查找顺序（**顺序本身就是口径**）：

1. `STRUCTURAL_DENY` 命中 → `deny` + 该 reason（任何主体一致）；
2. 16 行矩阵命中 → 取该主体那一格；
3. 都没有 → `deny` + `ACTION_NOT_IN_MATRIX`（**fail-closed**，不抛错、不返回 `undefined`）。

`action` 收 `string` 而非字面量联合：上游传来的动作名可能拼错、也可能是 I03b 之后新增的；收窄只会逼调用方 `as` 强转，把 fail-closed 换成 fail-open。

**纯判定**：无 IO、无副作用、不读环境变量、不抛错。判定点的鉴权副作用（审计、403 映射）由 I03c 负责，不在本函数里。

## 5. reason 码表

| reason | outcome | 语义 |
| --- | --- | --- |
| `OWN_ORG_ALLOWED` | allow | 本组织内按角色放行 |
| `SELF_TASKS_ONLY` | allow | 仅自己的任务（`@self-only`） |
| `LAYERED_READ` | allow | 按层读四库（`@layered`） |
| `ANCESTOR_READ_ONLY` | allow | 祖先只读，可递归见全部子孙（`@read-only`） |
| `DIRECT_CHILD_ONLY` | allow | 祖先仅对**直接下级**可动作，一跳（`@direct-child`） |
| `MANAGEMENT_RELATION_ONLY` | allow | 只到「成员关系」为止，账号本体在门户（`@management-relation-only`） |
| `BUTLER_BIDIRECTIONAL` | allow | 管家 ↔ 本组织成员，双向都能发起（`@bidirectional`） |
| `ROLE_NOT_PERMITTED` | deny | 本组织内角色能力不足 |
| `NOT_APPLICABLE_TO_ROLE` | deny | 该动作对本主体不成立（§三 写作「—」） |
| `PEER_CHAT_OFF_PLATFORM` | deny | 成员 ↔ 成员对话由令通 / Matrix 提供，平台不判（`@off-platform`） |
| `ANCESTOR_CANNOT_READ_TENANT_LIBRARY` | deny | 祖先读子孙四库＝跨租户穿透，禁 |
| `ANCESTOR_WRITE_FORBIDDEN` | deny | 祖先对子孙的写动作一律禁 |
| `ANCESTOR_CANNOT_MAINTAIN_DESCENDANT_MEMBERS` | deny | **红线一**：祖先维护子孙成员，结构性永久禁止 |
| `ANCESTOR_CANNOT_DM_DESCENDANT_MEMBERS` | deny | **红线二**：祖先与子孙成员对话，结构性永久禁止 |
| `ANCESTOR_CANNOT_ASSIGN_DESCENDANT_MEMBERS` | deny | 祖先给子孙成员派活，结构性禁止（铁律 1「只给管家派活」） |
| `LAYER_CHANGE_OUT_OF_B38` | deny | 改 `parent_org_id` / 组织层级，B38 整批不给 |
| `CROSS_ORG_WRITE_FORBIDDEN` | deny | 任何跨组织写，B38 整批不给 |
| `ACTION_NOT_IN_MATRIX` | deny | 表外动作，fail-closed |

`qualifier` 词表：`read-only` / `self-only` / `layered` / `bidirectional` / `direct-child` / `management-relation-only` / `off-platform`。

## 6. 能力 ≠ scope（为什么必须分家）

| | scope（`USER_SCOPE_BY_ROLE`） | 能力（本文件） |
| --- | --- | --- |
| 粒度 | 令牌级，11 个词 | 主体 × 动作，16 × 5 |
| 回答什么 | 「这个令牌能不能碰这个面」 | 「这个角色能不能做这个动作」 |
| 落点 | `identity/auth.controller.ts:56-60`（签发策略） | `org/org-role-capabilities.ts`（判定常量） |
| 本条是否改动 | **否** | 新增 |

反例（就是本条存在的理由）：`org:write` 对 `owner` 与 `admin` 是**同一个词**，于是「admin 能不能改 `parent_org_id`」在 scope 层永远问不出答案。若拿 scope 反推能力，`admin` 会因为持有 `org:write` 被误判为能改层级——而矩阵要求 `deny:LAYER_CHANGE_OUT_OF_B38`。

混用的另一个后果：「scope 够但角色不够」会被漏判（例如 member 拿到一个被误签发的大 scope）。

## 7. `admin` 拆分的影响（**必读**）

现状（`batch/37` @ `375d0a1`）：

- `auth.controller.ts:70-74` `toPlatformRole()` 把 `admin` **折成** `owner`；
- `auth.controller.ts:286-287` `const role = toPlatformRole(picked.role)` → `USER_SCOPE_BY_ROLE[role]`；
- 因此 DB 里 `role='admin'` 的成员拿到的是 `USER_SCOPE_BY_ROLE.owner`（全 11 词 scope），且令牌/响应里 `roles: ['owner']`。

**判据 0 结论：这个折叠有活的依赖路径**，共 3 处（`auth.controller.ts:286-287`、`:298` 的 `roles: [role]`、以及 `identity/auth.controller.test.ts:172-173` 把 `toPlatformRole('admin') === 'owner'` 钉成了断言）。所以**本条不拆**：拆开会让 admin 的实际 scope 从 11 词变成 6 词（`USER_SCOPE_BY_ROLE.member` 那档）或需要新增第三档，属行为变更，必须另起 issue（I03c 或其后继）并显式公告。

**拆开后 admin 的能力是变多还是变少？→ 变少（收紧）。** 逐项对照：

| 动作 | 今天（折成 owner）实际能力 | 拆开后（本表 `admin` 列） | 变化 |
| --- | --- | --- | --- |
| 维护成员 `org.member.write` | allow（owner 档） | allow | 不变 |
| 维护智能体账户 `org.agent_account.write` | allow | allow | 不变 |
| 管组织范围内插件 / MCP `org.plugin_mcp.manage` | allow | allow | 不变 |
| 改组织配置 `org.config.write` | allow | allow | 不变 |
| 改 `parent_org_id` `org.hierarchy.write` | **allow**（持 `org:write`） | **deny:LAYER_CHANGE_OUT_OF_B38** | **收紧** |
| 任何跨组织写 `org.cross.write` | 取决于守卫，scope 层不拦 | **deny:CROSS_ORG_WRITE_FORBIDDEN** | **收紧** |
| 令牌 `roles` 声明 | `['owner']` | `['admin']` | 展示值变化（`roles` 不参与鉴权，见 `b29-api-v1.md` §2.2） |

结论：**拆开是行为收紧，不是放宽**。今天 `admin` 因为被折成 owner 而**继承**了 owner 的全部能力（含改层级、跨组织写的门缝）；本表把 `admin` 收窄到设计 §五-3 的三类能力（维护成员 / 维护智能体账户 / 管组织范围内插件 MCP）＋ 读与对话，并显式 `deny` 改 `parent_org_id` 和跨组织写。**任何把 `admin` 拆开的改动都必须在对应 issue 里显式写明「这是收紧」，不许静默改。**

## 8. 状态与后续

| 项 | 状态 |
| --- | --- |
| 常量 `ORG_ROLE_CAPABILITIES`（16 × 5） | 已落（本文件 §2） |
| 结构性禁止（5 条） | 已落（本文件 §3） |
| 判定点 `assertOrgAccess` 接线 | **未做**（I03b / I03c） |
| `USER_SCOPE_BY_ROLE` / `toPlatformRole` | **未改**（设计如此；§7） |
| 祖先链查询 | **未做**（I03b） |
| 运行时读者 | **零**——本文件登记的是「将成为判定依据的常量」，当前没有线上行为引用它 |

变更记录：

- v1（B38-I01）：首版。16 行 × 5 主体 ＝ 80 格；5 条结构性禁止；18 个 reason 串。设计文档头写「13 个动作」，以 §三 表格 16 行为准。
