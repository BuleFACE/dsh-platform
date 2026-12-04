# B29-I-timefix 回执 · 仓储时间列丢毫秒收口（`toIso()` 统一出口）

- 分支：`issue/29-timefix`（从 `batch/29` = **`9ee8aa5`** 切）
- 工作树：`D:\DoubaoRepo\wt-b29-timefix`
- 归属：按用户裁定**不新开 issue**，挂 `I-timefix` 收口（与 I36「`toIso()` 归一」同根）
- 时间盒：0.2 人日（实际略超：见 §五-1 的扩面）
- **契约核对**：`docs/contracts/b29-api-v1.md` §7.1「时间一律 ISO 毫秒 `Z`」——本批把**契约要求**落到仓储出口，不再由各 controller 各自 `toIso` 补一道（controller 那道保留，双保险）。无字段增删，不改任何端口语义。

## 一、实查基线（真机三次抓到的同一个 bug）

`pg` 把 `TIMESTAMPTZ` 解成 JS `Date`；各仓储写 `String(row.created_at)` → `Date.prototype.toString()` 形态 `Thu Dec 04 2026 07:26:42 GMT+0000 (...)`，**无毫秒、非 ISO**。

| 抓到的地方 | 现象 |
|---|---|
| I21 `org_config.updated_at` | `put.ok` 与 `put.createStar` 同一 `…:54.000Z`，`If-Match` 分不出同秒两次写 |
| I25 `task.due_at` | 发 `…44.369Z`，读回 `…44.000Z`，ticker 到期比较退化到秒粒度 |
| I16 `agent_identity.created_at` | 库内 `…42.033Z`，出参 `…42.000Z`；同秒多条 agent 只能靠 `agent_id` 兜底排序 |
| I-timefix 本条真机复验 | 修复后三列**全部保留毫秒**（见 §三-3） |

## 二、改动

新增 `src/common/time.ts`（唯一时间出口）：

```ts
export function toIso(value: unknown, field: string): string        // Date|string → 'YYYY-MM-DDTHH:mm:ss.sssZ'；空/非法抛错（带字段名）
export function toIsoOrNull(value: unknown, field: string): string | null   // null/undefined → null
```

替换 `String(row.<时间列>)` 共 **8 个文件 10 处**：

| 文件 | 列 | 备注 |
|---|---|---|
| `identity/identity.repository.ts` | `agent_identity.created_at`、`agent_credential.created_at/expires_at` | 用户点名的 `mapAgent` |
| `org/org-config.repository.ts` | `org_config.created_at/updated_at` | 用户点名的 `updatedAt` |
| `org/task.repository.ts` | `task.due_at/created_at` | 用户点名的 `dueAt` |
| `org/preset.repository.ts` | `preset.created_at/updated_at` | **扩面**：I23 出参同样丢毫秒 |
| `org/schedule.repository.ts` | `schedule.created_at` | **扩面**：同根 |
| `session/session-binding.ts` | `session_binding.created_at/updated_at` | **扩面**：同根 |
| `identity/revocation.service.ts` | `revocation_epoch.updated_at` | **扩面**：同根 |
| `fourlib/pg-provider.ts` | `created_at/updated_at` | **扩面**：同根 |

口径三条：

1. **只在仓储出口归一**：controller 里的 `toIso` 保留（对外形状仍是它），但仓储不再交半成品；谁装配都不会漏。
2. **非法值抛错，不回落"现在"**：时间读错会让版本号与到期判断**静默**错，宁可 5xx 也别悄悄放过。
3. **可空列语义不变**：`task.due_at`、`agent_credential.expires_at` 的 `null` 仍是 `null`（不是空串、不是 1970）。

## 三、验收（真实输出）

### 1) 新增/修改的用例

```
 ✓ src/common/time.test.ts (7 tests)
 ✓ src/org/org-config.repository.test.ts (31 tests)   ← 29 + 2 守卫
 ✓ src/org/task.repository.test.ts (27 tests)         ← 25 + 2 守卫
 ✓ src/identity/identity.repository.test.ts (36 tests) ← 34 + 2 守卫
```

守卫内容：`Date` 入参毫秒原样保留、**输出里不许出现 `GMT`/空格**、带偏移字符串归一到 UTC、空值/非法值抛错带字段名、`toIsoOrNull(null)` 仍 `null`；三处被点名的列各一条"毫秒不丢"，另加"同秒不同毫秒可区分（`If-Match` 靠它）"。

两条既有断言按新形态更新（`'…09:00:00Z'` → `'…09:00:00.000Z'`）：它们原本断言的就是旧的半成品形态，属**修正期望**而非放宽。

### 2) platform-core 全量

```
 Test Files  79 passed | 2 skipped (81)
      Tests  1154 passed | 7 skipped (1161)
```

1154 − 13（7 + 2 + 2 + 2 新增）= **1141** 基线，零回归。`tsc -p tsconfig.build.json --noEmit` 与 `eslint src --max-warnings=0` 均 exit 0。

### 3) 真机（`dsh23` 真 PG16，Pod 内 node 跑 esbuild 产物）

```
PASS agent.createdAt 保留毫秒 :: 2026-12-04T07:26:42.033Z
PASS agent.createdAt 无 GMT
PASS org.updatedAt 保留毫秒 :: 2026-12-04T07:26:42.900Z
PASS org.createdAt 保留毫秒 :: 2026-12-04T07:26:42.100Z
PASS 同秒不同毫秒可区分
PASS task.dueAt 保留毫秒 :: 2026-12-04T13:12:44.369Z
PASS task.createdAt 保留毫秒 :: 2026-12-04T07:12:44.403Z
PASS 库内原始毫秒 .033 :: 2026-12-04T07:26:42.033Z
PASS due_at=null 仍回 null
=== I-timefix SMOKE GREEN / 9 checks ===
```

判读：库内本来就是 `.033Z`，修复前后差别只在映射层——现在**发什么读回什么**，同秒两次写不再撞版本号。

冒烟脚本：`...\i63\smoke-timefix.sh`、入口 `wt-b29-timefix\packages\platform-core\.smoke-timefix.ts`（未入库，产物已删）。

## 四、回滚

`git revert` 本条即可（纯库内映射，无 DDL、无装配、无配置）。回滚后 I21/I25/I16 立刻回到"秒精度"。

## 五、待批事项

1. **扩面 5 个文件（共 8 文件 10 处）超出用户点名的三处**：理由是同一个 bug、同一个改法、同一份契约要求，留着 `preset`/`schedule`/`session-binding`/`revocation_epoch`/`pg-provider` 不修就是等下一次真机再抓一遍（I23 的 `createdAt` 现在已经会丢毫秒）。如不同意扩面，可把非点名三处单独 revert，剩余改动仍自洽。
2. **`updatedAt` 的真值问题没解决**：`task` 表仍没有 `updated_at` 列（I25 回的是响应时刻），本条只解决"有列但读丢精度"，不解决"没列"。要真值仍须 B30 加列。
3. **`wake_log` / `processed_event` 等旁路表**未扫：本批只动了「对外端点会回显的时间列」。若有端点开始回显这些表的时间，同样要过 `toIso()`。
