# Phase2 阻断修复回执（security-bridge 线）

- 仓库：`D:\DoubaoRepo\DSH产品化重构`（分支 `main`，未 commit / 未 push）
- 评审原文：`CodeReview-Phase2.md`（BLK-1/2/3/9/10，IMP-2/3/13/17/29/30）
- 运行时：Node `v24.11.0`（`D:\DoubaoRepo\tools\node-v24.11.0-win-x64\node.exe`），未使用系统 Node22
- 临时目录：`.tmp\blockers-security-bridge\tmp`
- 探针根：`_probe\phase2\blockers\security-bridge\`；跑批：`probes\run-probes.ps1 -Phase red|green`
- 证据口径：红=预修复基线反例（真实 Nest HTTP / 真实子进程 / 真实本地 HTTP 桥），绿=同一条反例修复后复跑；每条断言字段见各 `red.log` / `green.log` 的 JSON `checks[].observed`。

## 测试计数（最终跑批，Node24）

| 包 | 测试文件 | 通过 | 跳过 |
| --- | --- | --- | --- |
| `packages/shared` | 3 | 29 | 0 |
| `packages/platform-core` | 32 | 231 | 6 |
| `packages/engine-bridge` | 2 | 20 | 0 |

新增/改动回归用例：

- `packages/platform-core/src/session/session.controller.test.ts`（新增，18 例：内部令牌 401/2xx 矩阵）
- `packages/platform-core/src/session/session.service.test.ts`（+1：open 失败 failure 审计，IMP-2）
- `packages/platform-core/src/engine/resolver.test.ts`（+1：429 非排队满额码归因，IMP-30）
- `packages/platform-core/src/engine/dsh-bridge.adapter.test.ts`（+1：open 失败 release 恰好一次，BLK-10）
- `packages/platform-core/src/mcp/mcp-audit.test.ts`（+2：recordVerified 派生 / 缺 userId 拒绝，BLK-2）
- `packages/platform-core/src/facade/facade.controller.test.ts`（更新：派生 principal、res close 通道、断连用例）
- `packages/shared/src/engine/bridge-events.test.ts`（+3：空增量跳过 / reason 派生 / cacheReadTokens 透传，IMP-29）
- `packages/shared/src/facade/openai.test.ts`（+1：流内 error 后不补发 stop/[DONE]，IMP-3）
- `packages/engine-bridge/src/bridge.test.ts`（+2：409 SESSION_BUSY 并发拦截、FORBIDDEN_ENV 拒绝与父进程凭据剥离，BLK-9/IMP-17）
- `packages/engine-bridge/src/archive/archive-hook.test.ts`（更新：内部端点补令牌头，IMP-13）

未跑全仓 `pnpm test`（存在并行 WIP 包）；仅上述三包本地 vitest 跑批。

---

## BLK-1 internal 会话三端点零鉴权 —— 转绿

- **评审口径**：`session.controller.ts:17,21-47` open/close/turns 三端点无 token 校验；同进程 audit 端点有 `X-Audit-Token`/`X-Admin-Token` 对照（`CodeReview-Phase2.md:31-36`）。
- **根因**：三端点直接收 body 调 `SessionService`，入站无任何校验；facade Bearer 只罩 `/models`、`/chat/completions`，internal 是第二道未设防的门。
- **改动文件 + 行**：
  - `packages/platform-core/src/session/session.controller.ts:18` `safeTokenEqual`（常量时间比较）；`:42-46` `assertInternalToken`；`:49-50` open、`:57-61` close、`:67-72` turns 三端点逐一先鉴权再放行。
  - 令牌来源 `config.archive.internalToken`（`config.loader.ts:74,328-329` 既有字段），**绝未复用 `facade.apiKey`**；两套凭据分离。
  - close 端点 reason 改走 `@Query('reason')`（`:59`），DELETE 不再带 body（Express 5 body-parser 在 DELETE+body 上先于控制器回 400，会盖住 401 的 fail-closed 判定）。
- **红证据**：`BLK-1/red.log` —— 无令牌访问 internal 路径回 404/-1（基线无鉴权分支，路径前缀探测），未出现任何 401 校验；对照 `.tmp/review-a/logs/probe-2-routes.json:10-14` 基线 `POST /v1/internal/sessions` 不带 Authorization → 201。
- **绿证据**：`BLK-1/green.log` —— 缺头 / 空串 / 错值 / 多段 / facade apiKey 冒充内部令牌，open、close、turns 三端点均 **401**；正确令牌 open → **201**；对外 `/v1/chat/completions` 用内部令牌当 Bearer 仍 **401**（内外凭据不互通）。
- **仍存风险**：部署层仍建议 NetworkPolicy 只放行适配器/调度器网段作为第二道保险；若 `archive.internalToken` 配置为空，断言 fail-closed 直接 401（不会退化成免鉴权），上线前需确认该值非空。

## BLK-2 主体身份可伪造（body.user / mcpPrincipal 直传） —— 转绿

- **评审口径**：`facade.controller.ts:107` `userId: body.user ?? 'anonymous'`；`mcp/audit.ts:26-38` `record(principal,…)` 原样落库（`CodeReview-Phase2.md:38-43`）。
- **根因**：客户端自报身份直接成为会话登记与审计 actor；MCP 侧调用方直传 principal，服务层没有从 `verify()` 令牌记录回填主体的路径。
- **改动文件 + 行**：
  - `packages/platform-core/src/facade/facade.controller.ts:84-93` `derivePrincipal()`：非空 API key → `key:<SHA-256 前 12 位>`；local 空 key → `anonymous`；`:127` 会话句柄 userId 取派生标识，`body.user` 完全忽略。
  - `packages/platform-core/src/mcp/audit.ts:15` `VerifiedTokenIdentity`；`:52-66` `recordVerified(identity, action, extra)` 只从 verify() 令牌记录派生 `user_id/plugin_id/token_id`；`:68` `normalizePrincipal` 归一缺省为 null；旧 `record()` 标 `@deprecated`（`:38`）保留兼容。
- **红证据**：`BLK-2/red.log` —— 正确 Bearer + `user:'forged-u-123'` → 201，审计 actor 落库 `forged-u-123`；MCP 直传 `{user_id:"attacker",token_id:"dt-fake"}` 原样落审计（对照 `.tmp/review-a/logs/probe-1-platform.json:47-60,105-116`）。
- **绿证据**：`BLK-2/green.log` —— `session.open` actor = `key:5c6b13f5fc3e`，适配器句柄 userId 同值，**全链路不含 `forged-u-123`**；`recordVerified` 落库 principal = `{user_id:u-1, plugin_id:p-dsh, token_id:dt-abc123}`，与令牌记录一致。
- **合流补强（2026-11-23）**：旧 `McpAuditLog.record(principal,…)` 直传入口已**删除**（不再保留 `@deprecated` 兼容面）；`gateway/demo-flow.test.ts` 与 `mcp-audit.test.ts` 均改走 `recordVerified`，全仓无直传 principal 的审计入口。

## BLK-3 断连取消端到端不成立、断连仍记成功 —— 转绿

- **评审口径**：`facade.controller.ts:100-103,113-122` 订阅 `req.on('close'/'aborted')`、close reason 硬编码 `request-completed`；`http-server.ts:134-139` `req.on('close')`→abort；真实 Nest HTTP 断连 `signal.aborted` 全程 false（`CodeReview-Phase2.md:45-50`，`.tmp/review-a/logs/probe-3-events.json:17-26,36-42`）。
- **根因**：①Nest/Express 5 的 `req` 事件通道在代理/缓冲场景不可靠，断连事件不触发到适配器；②facade 原先直连适配器，绕过 `SessionService.stream` 的 turn 审计，断连失败不进 failure 记录；③close reason 归因硬编码完成态。
- **改动文件 + 行**：
  - `packages/platform-core/src/facade/facade.controller.ts:115-122` 断连通道改 `res.on('close')` + `writableEnded` 判定，`req.on('aborted')` 仅冗余兜底；`:136-145` 新增 `auditedAdapter` 包装器，`streamTurn` 委托 `sessions.stream(sessionId, turn, signal)`；`:155-156` close reason 按 `signal.aborted` 归因 `client-aborted` / `request-completed`。
  - `packages/platform-core/src/session/session.service.ts:104` `stream(…, signal?)` 透传 signal；`:116-121` 识别流内 `type:'error'` 事件记 failure；`:123-133` turn 审计 failure 带 `errorCode/errorMessage`。
  - `packages/engine-bridge/src/http-server.ts:153-158` 桥侧同步改 `res` close + `writableEnded`，未正常写完才 `abortSession(sid)`（SIGKILL 子进程）。
- **红证据**：`BLK-3/red.log` —— `signalAborted=false`、close reason=`request-completed`、断连后仍有 7 条增量、子进程未退出。
- **绿证据**：`BLK-3/green.log` —— A. 真实 Nest 客户端 destroy 后 `signal.aborted=true`、turn 审计 `failure` / `errorCode=CLIENT_ABORTED`、close reason=`client-aborted`（非 `request-completed`）；B. 断连前在途子进程 pid=`7812`，断连后活动 turn 清空（0），**pid 已退出**。
- **仍存风险**：本轮为本地真实 Node/Nest HTTP 断连探针；未连生产 192.168.11.x（按环境约束），真机 E2E（含网关/反代下的断连传播）留待内网核查。`req.aborted` 兜底通道保留，极端代理场景若 `res` close 也不触发需再补 `socket.close` 通道。

## BLK-9 同会话并发 turn 互踩（两子进程） —— 转绿

- **评审口径**：`runner.ts:296,337-339` `startTurn` 不查 active 只追加；`http-server.ts:95-132` 无 409/排队分支（`CodeReview-Phase2.md:87-92`，`.tmp/review-e/harness-probe.log` i3 段 pids 9492/27372）。
- **根因**：每会话无单飞守卫，重复提交/网关重发即可并起两个 dsh 进程，并发写同一 `session.v4.jsonl.zstd` 与 projcache。
- **改动文件 + 行**：
  - `packages/engine-bridge/src/runner.ts:277` `hasActiveTurn(sessionId)`；`:311-314` `startTurn` 内防御性抛 409 `SESSION_BUSY`。
  - `packages/engine-bridge/src/http-server.ts:120-123` 在写 200 响应头之前检查在途 turn → 409 `SESSION_BUSY`，不起第二个子进程。
- **红证据**：`BLK-9/red.log` —— 第二轮 POST 回 **200**，两子进程 pid 并存（对照 review-e i3：`distinctChildProcesses:2`）。
- **绿证据**：`BLK-9/green.log` —— 第一次 turn 200，子进程 pid=`20272`；第二次 POST → **409**，错误码 `SESSION_BUSY`；活动进程数仍为 1，pid 列表唯一（未起第二个子进程）。
- **仍存风险**：忙锁为进程内单飞，**全局并发 turn/会话/在途时长上限**（评审建议 `maxTurns/maxSessions`）本轮未实现；第二轮直接 409，未做有界排队；跨实例并发仍依赖调度器层粘滞与会话归属。

## BLK-10 resolve 成功但桥 open 失败不回滚 release，池会话泄漏 —— 转绿

- **评审口径**：`dsh-bridge.adapter.ts:111-113` 先 `resolve()`，`:118-127` 再 POST open；`openSession` 无 try/catch，release 只出现在 `closeSession`（`CodeReview-Phase2.md:94-99`，`.tmp/review-e/i10-probe.log` `releaseCallCount:0`）。
- **根因**：open 失败路径不经过 close，无补偿释放；桥抖动期每次开会话失败在池内留占坑会话，失败风暴可占满暖池。
- **改动文件 + 行**：
  - `packages/platform-core/src/engine/dsh-bridge.adapter.ts:130-136` open 失败 catch：best-effort `resolver.release(sessionId)` **恰好一次**，release 失败 `.catch(() => undefined)` 降级，不覆盖原始 `openError`；`:140` 仅成功后登记 registry，失败路径不登记。
- **红证据**：`BLK-10/red.log` —— `resolveCallCount=1`、`releaseCallCount=0`、`registrySize=0`（泄漏未补偿），open 错误 `ENGINE_UNAVAILABLE(500)`。
- **绿证据**：`BLK-10/green.log` —— 真实本地 HTTP 桥恒 500 + 真实 resolver 计数：`resolve=1`、**`releaseCallCount=1`**、release 回滚的是本次 sessionId（`s-8pm58dtb`）、registry 回基线（0 条）、原始错误 `ENGINE_UNAVAILABLE` 未被 release 失败覆盖；open 失败落 `session.open` failure 审计带错误码（IMP-2 同链路）。
- **仍存风险**：release 为 best-effort，release 端点自身长期不可用时占坑会话仍只能等空闲 TTL 回收；本轮未接调度器真实池实例，计数证据来自桩 resolver + 本地 HTTP 桥。

---

## 同链路 IMP 项

### IMP-2 open 失败不记 failure / 流内 error 记 success —— 转绿

- **根因**：`session.service.ts:21-37` open 无 try/catch；stream 只对迭代抛错记 failure，不识别流内 `type:'error'`。
- **改动**：`session.service.ts:27-46` open catch 记 `session.open` failure（code/message）再上抛原始错误；`:116-121` stream 识别流内 error 事件。
- **证据**：`BLK-10/green.log` 后三项（open 失败 `failure` / 错误码 `ENGINE_UNAVAILABLE` / 原始错误上抛）；单测 `session.service.test.ts`「open 失败落 session.open failure 审计并保留错误码」。
- **风险**：流内 error 事件未携带 `retryable` 时按不可重试归类；errorCode 取值沿用事件 code。

### IMP-3 SSE 收尾：重复 stop / error 后补发 finish / 心跳无背压 —— 转绿

- **根因**：`openai.ts` 循环后无条件补发 stop；心跳 `sink.write` 无 catch；in-band error 后仍发 stop/[DONE]。
- **改动**：`packages/shared/src/facade/openai.ts:142-144` `doneEmitted/errored` 标志；`:146` `writeSafely` 兜底；`:171` 心跳写异常吞掉；`:188-191` 仅在未出错、未中断且未 done 时补 stop/[DONE]；`:257-258` 流内 error 置 `errored`。
- **证据**：`IMP-3/green.log` —— A. stop chunk 仅 1 次、[DONE] 仅 1 次；B. error 帧存在，error 后 stop chunk 0、[DONE] 0；C. abort 后 error/finish/[DONE] 均 0。单测 `openai.test.ts`「流内 error 事件后不再补发 stop finish chunk / [DONE]」。
- **风险**：抛出异常的 catch 路径仍发一次 [DONE]（既有契约，旧用例保留该口径）；仅 in-band error 事件路径不补发。writeSafely 目前吞写异常，未做背压水位回压。

### IMP-13 桥内部端点无应用层鉴权 —— 转绿

- **根因**：`http-server.ts:163-189` restore / archive-status 仅靠网络策略；平台侧同功能有 `X-Internal-Token`。
- **改动**：`packages/engine-bridge/src/http-server.ts:9-19` `assertInternalToken`（常量时间比较，空配置 fail-closed 401）；`:187` restore、`:204` archive-status 入口校验；`config.ts:43` 读 `DSH_INTERNAL_TOKEN`；`types.ts:67` `internalToken?: string`。
- **证据**：`IMP-13/green.log` —— restore / archive-status 无 token、错 token 均 **401**；正确 token 均 **200**。单测 `archive-hook.test.ts` 两内部端点补令牌头。
- **风险**：桥 `DSH_INTERNAL_TOKEN` 与平台 `archive.internalToken` 为各自配置项，部署侧需对齐取值；桥无 NetworkPolicy 时仍建议网段限制。

### IMP-17 子进程 env 全量合并、请求可覆盖凭据/PATH —— 转绿

- **根因**：基线 `runner.ts` `childEnv = { ...process.env, ...record.env }`，无白名单、无敏感键拒绝；请求 env 可覆盖 `DOUBAO_API_KEY`/`PATH`/`HOME`，父进程内部凭据对子进程可见。
- **改动**：`packages/engine-bridge/src/runner.ts:22` `SENSITIVE_ENV_RE`（`DOUBAO_API_KEY|.*_KEY|.*_TOKEN|.*SECRET.*|PATH|HOME|DSH_.+|NODE_.+|LD_.+`）；`:24` `PARENT_ENV_ALLOWLIST`；`:26` `ENV_KEY_RE`；`:117` `sanitizeRequestEnv`；`:476-489` 敏感/非法键 → 400 `FORBIDDEN_ENV`；`:491-497` `buildChildEnv` 父进程仅白名单入子进程，请求侧非敏感键透传。
- **证据**：`IMP-17/red.log` —— 基线真实子进程 pid 9492/27372 转储：`DOUBAO_API_KEY=attacker-override-xyz`（请求覆盖父进程 `parent-secret-abc`）、`REVIEW_PARENT_SENTINEL=parent-visible-123` 外泄、`PATH=/fake/bin:/usr/bin` 被改写（`.tmp/review-e/harness-ws/env-turn1.json`、`env-turn2.json`、`harness-probe.log` i1 段）。`IMP-17/green.log` —— 敏感 env 覆盖 → **400** `FORBIDDEN_ENV`；允许 env 开会话 200；非敏感请求 env 透传；请求不得改写 PATH；父进程 `DOUBAO_API_KEY` 与内部 sentinel 均不进子进程。单测 `bridge.test.ts`「敏感/受保护环境变量经请求拒绝；父进程非白名单凭据不进子进程」。
- **风险**：父进程 env 白名单偏窄（仅 `LANG/LC_*/TZ/TMPDIR/TMP/TEMP/USER/USERNAME/PATH`）；引擎 provider 密钥若需注入子进程，应由调度器/会话记录按 turn 经非敏感键下发，部署侧需核对白名单不漏必要运行时变量。敏感正则未覆盖厂商私有前缀（如 `*_SECRET_KEY` 已被 `.*_KEY` 覆盖，`*_CREDENTIAL` 未单列）。

### IMP-29 bridge-events 三处有损映射 —— 转绿

- **根因**：final reason 一律回落 stop；`undefined→''` 仍出 delta；`cacheReadTokens` 丢弃。
- **改动**：`packages/shared/src/engine/bridge-events.ts:15,35,89,97-99` usage 补 `cacheReadTokens` 并透传；`:53-54` `lastReasonKind`；`:64-77` `mapReasonKind`（cancelled/error/length）；`:150,163` 空 thinking/text 增量返回 null；`:204-205` final finishReason 由原生 reason kind 派生，未知回落 stop/tool_calls。
- **证据**：`IMP-29/green.log` —— 空 text 增量跳过仅保留非空；reason cancelled→`cancelled`、error→`error`；sawToolCall→`tool_calls`；`cacheReadTokens=37` 透传到 `done.usage`。单测 `bridge-events.test.ts` 三例。
- **风险**：未知原生 kind 回落 `stop`；usage 缺省字段按 0 处理，`cacheReadTokens=0` 不写入。

### IMP-30 429 归因失真 / release 非 2xx 无用例 —— 转绿

- **根因**：非 pending 的 429（未知 code/坏 body）一律归 `POOL_QUEUE_FULL`；release 5xx/4xx 抛错路径无用例。
- **改动**：`packages/platform-core/src/engine/resolver.ts:135-163` 仅 `code=POOL_QUEUE_FULL` 归该码；`SESSION_RESTORE_PENDING` 走有界轮询；其余 429 码归 `ENGINE_UNAVAILABLE`（可重试）；`:205,219` release 非 2xx 抛 `ENGINE_UNAVAILABLE`，404 视为幂等无错误。
- **证据**：`IMP-30/green.log` —— 429 非 `POOL_QUEUE_FULL` 码 → `ENGINE_UNAVAILABLE`；429 `POOL_QUEUE_FULL` → `POOL_QUEUE_FULL`；release 500 → `ENGINE_UNAVAILABLE`；release 404 → 无错误。单测 `resolver.test.ts`「429 非排队满额码归 ENGINE_UNAVAILABLE」。
- **风险**：坏 body（无 `error.code`）按未知码归 `ENGINE_UNAVAILABLE`；retryAfterSeconds 仅排队满额码解析，其余 429 不读退避提示。

---

## 范围内未处理 / 禁区登记（本线未改）

- 禁止改动目录：`fourlib`、`gateway`、`archive`、`mcp/fragment.ts`、`mcp/tokens.ts`、`config.loader.ts`、`app.module.ts`、`scheduler`、`portal/librechat`、`dsh-plugin-agent-memory`；本线未触碰。
- 评审其余阻断/重要项（BLK-4/5/6/7/8、IMP-4~12/14~16/18/20~28/31 等）归属其他线，未在本回执展开。
- BLK-9 建议的全局并发上限、BLK-3 真机 E2E、IMP-17 白名单厂商变量兜底，均列入「仍存风险」待后续。

## 复现命令

```powershell
# 基线红（预修复代码；IMP-17 基线证据见 .tmp/review-e harness 转储）
& "_probe\phase2\blockers\security-bridge\run-probes.ps1" -Phase red
# 修复后绿（同反例复跑）
& "_probe\phase2\blockers\security-bridge\run-probes.ps1" -Phase green
# 三包单测（Node24，勿用系统 Node22）
cd packages\shared;        node ..\..\node_modules\vitest\vitest.mjs run
cd packages\platform-core; node ..\..\node_modules\vitest\vitest.mjs run
cd packages\engine-bridge; node ..\..\node_modules\vitest\vitest.mjs run
```

探针：`probes\blk1.js / blk2.js / blk3.js / blk9.js / blk10.js / imp13.js / imp17.js / imp30.js / imp3.js / imp29.js`；共享夹具 `probes\common.js`；被测子进程脚本 `probes\fake-hang.mjs`、`probes\fake-env-dumper.mjs`。
