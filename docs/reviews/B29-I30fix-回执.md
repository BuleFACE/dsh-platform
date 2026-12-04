# B29-I30 修正回执 · `ensureOrgEventsStream` 取 `.streams` 子面（挂 I30 名下，不新编号）

- 归属：**I30 的修正**（对已合入代码的 bugfix，按顶层口径不新开 issue）
- 分支：`issue/29-I30fix`（基于 `batch/29` = `5b8ca56`）
- 工作树：`D:\DoubaoRepo\wt-b29-I30fix`
- 时间盒：0.1 人日

## 一、实查基线

| 项 | 实查结果 |
|---|---|
| `batch/29` HEAD | `5b8ca56`（累计 28 条：第 1–6 批 24 + 第 7 波 4） |
| 白名单 | `packages/platform-core/src/org/events/stream.ts`（I30 交付物；`stream.test.ts` 归同条） |
| 缺陷位置 | `stream.ts:153`（修正前）：`((await connection.jetstreamManager()) as unknown as StreamsManagerLike)` —— 把 manager **顶层**当流管理面 |
| 真客户端形状 | nats 2.29.3：`nc.jetstreamManager()` → `JetStreamManager`，流管理在 **`.streams`**（`info/add/update/…`）；`consumers`、`kv`、`os` 同理各自成子面。manager 顶层**没有** `info/add/update` |
| 缺陷暴露方式 | 第 7 波真机冒烟（`dsh23`，真 NATS）直传 connection 时：`ORG_EVENTS 建流失败（尝试 3 次）：manager.info is not a function`；单测因注入 seam（`options.manager`）恰好长成顶层形状而全绿 |
| 测试基线 | 同树同轮：全量 **921 通过 / 7 跳过（69 文件）**；本条 +2 = 923 |

## 二、改动

| 文件 | 说明 |
|---|---|
| `packages/platform-core/src/org/events/stream.ts` | 生产分支补 `.streams`：`((await connection.jetstreamManager()) as unknown as { streams: StreamsManagerLike }).streams`；`StreamsManagerLike` 的文档改成「流管理**子面**」，并写明「真客户端在 `.streams`，不在 manager 顶层」 |
| `packages/platform-core/src/org/events/stream.test.ts` | 补 2 个**抓真形状**的守卫用例（见下），既有 11 例一字未改 |

### 守卫用例（这是本条的重点，不是顺带）

1. **真客户端形状**：假 connection 的 `jetstreamManager()` 返回 `{ streams: { info, add, update } }`——`manager` 顶层**故意不放**任何方法。断言：`action='created'`、调用序 `['info:ORG_EVENTS','add']`、`add` 收到的配置里 `name/subjects` 正确。
2. **旧错形状必须炸**：假 connection 的 manager 顶层放 `info/add/update`（即修正前的错误形状）。断言：`ensureOrgEventsStream` 以「ORG_EVENTS 建流失败（尝试 1 次）」失败，且**顶层方法一次都没被调到**（`inner.calls` 为空）——防的是「碰巧还能用」把缺陷重新藏起来。

> 为什么不是「改个 import 就行」：单测的 `options.manager` 注入是用来**跳过**取 manager 那一步的，它天然看不到 `.streams` 这一环。守卫用例必须**经过 `jetstreamManager()` 那道门**，才能把「生产分支的形状」也纳入断言。

## 三、验收（真实输出）

### 1) 本条单测

```
 ✓ src/org/events/stream.test.ts (13 tests) 14ms
 Test Files  1 passed (1)
      Tests  13 passed (13)
```

既有 11 例（三态 / 漂移 8 字段 / 404 四重兼容 / 退避 / 非法 attempts / 非 404 上抛）+ 新增 2 例守卫，全绿。

### 2) platform-core 全量

```
 Test Files  67 passed | 2 skipped (69)
      Tests  923 passed | 7 skipped (930)
```

同轮 923 − 本条 2 = **921** = `5b8ca56` 本树基线（66 → 69 个文件是第 7 波四条带进来的），**零回归**。

### 3) 构建与 lint

```
> tsc -p tsconfig.build.json     → exit 0
> eslint src --max-warnings=0    → exit 0
```

### 4) 真机验证（`dsh23` / 真 NATS 2.29.3，**不打注入 seam**，走生产分支）

esbuild 打包 `stream.ts` + `nats`，`kubectl cp` 进 platform-core Pod 用 Pod 的 node 跑：

```
默认路径#1 | {"action":"unchanged","drifted":[],"name":"ORG_EVENTS","subjects":["dsh.org.>"]}
默认路径#2 | {"action":"unchanged","drifted":[]}
流实测   | {"name":"ORG_EVENTS","subjects":["dsh.org.>"],"max_age":604800000000000,"duplicate_window":120000000000,"replicas":1}
I30FIX OK
```

判读：① 直传 connection 的**默认路径**已经能跑（修正前同一行必报 `manager.info is not a function`）；② 连调两次都是 `unchanged/drifted=[]`（幂等，且流已是 I30 目标配置：`dsh.org.>` / 7 天 / 2 分钟窗 / 1 副本）；③ `streams.info` 走的是真 API，返回的 `max_age`=604800000000000ns=7d、`duplicate_window`=120000000000ns=2min，与常量逐项对上。Pod 内文件与 VM `/tmp` 均已清理。

## 四、回滚

`git revert` 本条即可（一行生产代码 + 两个用例）。回滚后启动期建流会重新失败——**不建议**单独回滚本条而不回滚 I43/I44 的接线。

## 五、待批事项

1. **I35/I46 装配时必须在 NATS 连上之后、开始服务之前 `await ensureOrgEventsStream(nc)`**：本条只修函数，不改接线；b28 的 init 容器 `ensure-nats-stream` 不建 `ORG_EVENTS`（实测 `nats stream ls` 只有 `DSH_SESSIONS` / `KV_dsh_session_headers`，`ORG_EVENTS` 是本批冒烟建的）。
2. **`StreamsManagerLike` 的 seam 形状是对的，但 `consumers` 侧要照着核一遍**：I34 的 `ensureOrgEventConsumer` 取的是 `.consumers`（形状正确、真机已验），I40 之后如果再加 `kv`/`objectstore` 子面，同样注意「manager 顶层什么都没有」。
3. **建议给 CI 加一条「真 nats 客户端形状」的类型闸**（可选）：`StreamsManagerLike` 可以用 `JetStreamManager['streams']` 做结构化约束（`satisfies` / 条件类型），从类型层面禁止再接回顶层形状。本条的运行时守卫已经够用，类型闸是锦上添花，不占本批。
