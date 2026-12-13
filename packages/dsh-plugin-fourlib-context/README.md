# @dsh/dsh-plugin-fourlib-context（B37-I03b）

平台自带插件：把「【平台四库上下文】+【规则】」注入引擎**真正的 system 段**
（`ctx.systemPrompt.context`），**每轮求值**。

- 装配口径（profile patch 的 `- insert:` 插件行）由 `packages/engine-bridge/src/profile-render.ts`
  的 `PLATFORM_PLUGIN_PACKAGES` 登记表给出（B37-I03a，本包不改）。
- 本插件**不检索、不合并、不查库**：只把平台侧算好的「已合并四库视图」投影成 system 段文本。

## 1. 形态（由 `text` 不可异步决定，不可改成 async）

依据（B37-I03a，dsh 发行物源码）：`systemPrompt.context` 的 `text` 类型为
`string | ((ctx) => string)`；实现 `resolveContext()` 直接调用、无 `await`；`assemble()` 同步
`.map()`。返回 Promise 会被当字符串处理并**静默丢弃**（既不注入也不报错）。

所以分工固定为三段：

| 段 | 位置 | 同步性 |
|---|---|---|
| 取数 | `agent/pre-step`（waterfall，可 async） | async，每轮一次 |
| 落快照 | `SnapshotStore.set()`（写入时即渲染成字符串，整份替换） | 同步 |
| 注入 | `text: (assembleCtx) => store.text(sessionKeyOf(assembleCtx))` | **同步，恒返回 `string`** |

`text` 永不 `async`、永不返回 Promise —— `tests/sync-text.test.ts` 有运行期断言
（`[object Function]` 而非 `[object AsyncFunction]`）+ 代码级扫描（`src/**` 不许出现 `text: async`）。

**每轮语义**：`agent/pre-step` 每轮把本轮视图**整份覆盖**写进快照（不是增量拼接），
同轮内多次组装读到同一份；两轮之间数据变化，第二轮组装即读到新数据
（`tests/rounds.test.ts`）。headless 形态每轮新进程，天然满足；SDK 长驻形态靠
pre-step 每轮覆盖。

## 2. 取数契约（平台侧待补，见 §5）

```
GET <viewUrl>                       # 缺省 ${baseUrl}/v1/fourlib/context
Authorization: Bearer <platform token>   # token 从 env 名（缺省 DSH__FOURLIB_CONTEXT_TOKEN）读
Accept: application/json
```

响应（字段均可缺省；`{}` = 本轮无上下文）：

```json
{
  "memory":    [{ "key": "m-1", "value": "…" }],
  "knowledge": [{ "key": "kb-1", "value": "…", "status": "unique|conflict", "scopes": ["user","platform"] }],
  "rules":     [{ "key": "r-1", "value": "…", "status": "unique", "scopes": ["platform"] }],
  "params":    [{ "key": "p-1", "value": "…" }],
  "conflicts": [{ "key": "kb-1", "scopes": ["user","platform"] }]
}
```

也兼容平台原形（`{ key, active: { value }, layers: [{ scope }] }`），见 `src/source.ts`。

**为什么是"已合并视图"**：合并（user → assistant → project → platform、冲突标记）与租户谓词属于
platform-core 职责；引擎进程里既没有 `orgId` 也没有 `userId`（H1：身份不进 env / 命令行），
逐层读 `GET /v1/orgs/:orgId/fourlib/resource?scope=user…` 在插件里拼不出 `scopeId`。
故端点必须**按令牌主体自解析 scope**，插件只消费结果。

## 3. 配置（profile patch 行 `config`）

| 键 | 缺省 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `order` | `200` | `systemPrompt.context({ order })`（记忆插件是 100，本插件排其后） |
| `baseUrl` | — | 平台服务基址；与 `viewUrl` 二选一 |
| `viewUrl` | — | 视图端点完整 URL（优先） |
| `tokenEnv` | `DSH__FOURLIB_CONTEXT_TOKEN` | **令牌走 env**，不写进 config 明文、不进命令行 |
| `token` | — | 预置/单测用；生产口径用 `tokenEnv` |
| `timeoutMs` | `800` | 超时即本轮不刷新，沿用上一份快照 |

两个 URL 都不配 ⇒ 仍注册 system 段条目（保留接缝），只记一次
`fourlib-context.degrade reason=not_configured`，不每轮刷日志。

**H1**：本包**没有** `orgId` 配置项，也不从 env 读任何身份；`orgId` 不出现在本包任何字段与日志里
（`src/log.ts` 对 `org_*` / `Bearer …` / `ghp_…` 形状统一打码）。

## 4. 失败语义（判据 3）

超时 / 传输错 / 非 2xx / 形状非法 / 来源抛错 / 宿主缺服务 ⇒

1. **不抛**，`agent/pre-step` 始终 `return next()`（turn 照常）；
2. **保留上一份快照**（进程首轮失败则为空串，等价"本轮不注入"）；
3. 落一行 ndjson 降级记录到 stderr：`{ event, reason, detail?, counts? }`，脱敏、无身份。

判据"本轮成功但视图为空"与"本轮失败"语义不同：前者**覆盖成空串**（内容确实没了），后者
**保留上一份**（临时抖动不把上下文抽走）。

## 5. 明确未做（别误以为合入即生效）

- **投放不在本条**，形态判断见 §7（结论：**真机加载被阻塞**）。
- **平台侧视图端点未实现**：`GET /v1/fourlib/context`（或等价端点）需要 platform-core 新增路由，
  **不在本条白名单**（本条只准改 `packages/dsh-plugin-fourlib-context/**`）。需另立单。
- **旧注入下线未做**：`packages/platform-core/src/session/session.service.ts` 的
  `withContext()` 仍把四库拼进 turn 的 system message，归 I03c。
- **真机未验**：需项目负责人批准动现网；本包只在单测与本地 node 冒烟层面验证。
  原话：**本条未真机验证：渲染/加载/生效只验了插件本体单测与注入文本，上线不因此自动生效**。

## 6. 测试（`pnpm --filter @dsh/dsh-plugin-fourlib-context test`）

| 文件 | 对应判据 |
|---|---|
| `tests/render.test.ts` | 判据 1：固定视图 → 含【平台四库上下文】/【规则】，块顺序与 key 序稳定、可重复、空视图空串 |
| `tests/rounds.test.ts` | 判据 2：两轮之间快照必然更新；轮内重复组装同一份；空视图覆盖；多会话隔离 |
| `tests/degrade.test.ts` | 判据 3：timeout/transport/http/shape/未配置/缺宿主 ⇒ 不抛、留记录、保留上一份；假 timer 验 abort |
| `tests/sync-text.test.ts` | 判据 4：`text` 是普通函数、同步返回 string、代码里无 `text: async` |
| `tests/source.test.ts` | 视图宽松解析、配置归一、预算截断 |

不连真库、不连真端点：所有 I/O 从 `apply(ctx, config, deps)` 的第三参数注入。

## 7. 投放形态判断（本条不实现投放，只给结论与依据）

| 形态 | `name` 落值 | 要求 | 依据 |
|---|---|---|---|
| **包名（缺省，本条按此记录）** | `@dsh/dsh-plugin-fourlib-context` | **必须**部署期投进 `<DSH_HOME>/profiles/<p>/node_modules/` | 投 `/app/runtime/dsh/node_modules/` 仍 `ModuleNotFoundError`（`docs/reviews/B32-G1-回执.md:37-52`）；改投 profile 侧后引擎实载、`apply` 被调用（同文件 §八 C-1 复跑） |
| 绝对路径 | `<dir>/plugins/dsh-plugin-fourlib-context/dist/index.js` | 免 profile 投放，但包文件须已在运行时卷 `plugins/` 下 | `dsh-app-boot` 0.2.3-alpha.4 `src/index.ts:773` `isAbsolute(name) ? pathToFileURL(name).href : name`；相对路径按 patch 目录解析会 `ModuleNotFoundError`（`docs/reviews/B30-I27-回执.md:54`） |

条款选择依据：`packages/engine-bridge/src/profile-render.ts:440-450`（I03a 定案）——不给
`platformPluginRuntimeDir` 时落包名（**I03a 缺省**），给值时落绝对路径。本包两种形态**行为一致**
（同一 `dist/index.js`、ESM、零运行时依赖、无 native 模块），差别只在"引擎能不能 require 到"。

**引擎读投放目录的时机**：**引擎进程启动期**（cordis plugin loader 解析插件行的时刻），
不是每次 turn、也不是每次平台侧 profile 渲染。证据：`B32-G1-回执.md` §三 stderr 里的
`ModuleNotFoundError` 来自 `node /app-runtime/dsh/lib/bin.js --profile sdk` **启动阶段**
（`cordis-plugin-loader/lib/index.js:599 → dsh-app-boot importFailure`）；§八第 4/5 步在同一
home 上启动即生效（`--dump-config` 退出码 0、实跑 `apply` 被调用）。headless 形态每轮新进程
⇒ 每轮启动都重新解析目录；同一进程内不再重解析。

**结论：真机加载被阻塞**（不是"应该能 require"）。仓库内**没有**本包的 profile 侧投放实现，
`platformPluginRuntimeDir` 的消费点在 `packages/engine-bridge`、镜像 / init seed profile 的
`node_modules` 也不在本条白名单（`packages/dsh-plugin-fourlib-context/**`），故按缺省包名形态
在引擎启动期会 `ModuleNotFoundError`。落地需要部署侧二选一：投 profile `node_modules`，或
给 `platformPluginRuntimeDir` 并把 `dist/` 投进 `<dir>/plugins/`。本条**未**改动 `profile-render.ts`
或任何投放配置（不扩白名单）。
