# Phase 2 阻断修复报告

- 仓库：`D:\DoubaoRepo\DSH产品化重构`（分支 `main`）
- 评审原文：`CodeReview-Phase2.md`（评审基线 `cacd6a0`，当前修复基线 HEAD `aaa031d`）
- 修复日期：2026-11-23
- 运行时：Node `v24.11.0`（`D:\DoubaoRepo\tools\node-v24.11.0-win-x64\node.exe`），未用系统 Node22 出结论
- 状态口径：**代码侧已转绿，待原评审团队用同一批反例独立复评；本报告不自称最终验收通过。**

---

## 0. 结论摘要

1. **10 条阻断全部完成“原反例 → 修复 → 同反例转绿”**，其中 IMP-24（RestoreLatch 纯内存）按评审“条件性阻断”一并闭环。逐条红/绿证据见第 2 节。
2. **“数字真但含金量不足”已实质改造**：四库不再以内存 Map 作为隔离结论，落真 PostgreSQL provider、SQL 谓词与归属表；网关真实装配进 `AppModule`，并用真实 PG 起真实 Nest 容器验证；真 MinIO 做删除失败注入与墓碑 GC；真 PG 集成 6/6、真 MinIO E2E 1/1。
3. **离线门禁**：5 包 **327 passed / 7 skipped / 0 failed**；7 skipped 是 6 例真 PG + 1 例真 MinIO 的环境门控，已在真实依赖路径单独跑通（6/6、1/1）。5 包 lint 与 `tsc -p tsconfig.build.json` 全部 exit 0。
4. **明确未做的事**：③ 四库真联调（WeKnora / 准绳 / dsh-mnemon 凭据与选型缺失）、⑤ 门户端到端接线与镜像离线供应链、⑥ arm64 真机验证。未把这三块写进“已修复”。
5. **31 条重要项逐条落账**：已修 19 条、部分落地 4 条、未处置 8 条，见第 3 节；未处置项没有被“消失”。

---

## 1. 范围与边界

### 1.1 本轮做

- 修 `CodeReview-Phase2.md` 的 10 条阻断（BLK-1…BLK-10），含条件性 IMP-24。
- 四库：真 PG provider、迁移 runner、归属表与 SQL 断言、网关真实装配。
- 存档：恢复回滚、MinIO prune 墓碑 / GC、门闩持久化。
- MCP：片段 nonce / 时效 / 主体绑定、令牌联动。
- 合流复跑、报告、`docs/phase2-backlog.md` 回填、内网交付包重出、git 提交。

### 1.2 本轮不做（用户明确排除）

| 编号 | 内容 | 状态 |
|---|---|---|
| ③ | 四库真联调（WeKnora / 准绳 / dsh-mnemon 凭据与选型） | **未做**，不以 mock 冒充 |
| ⑤ | 门户端到端接线、镜像离线供应链 | **未做**，`packages/portal/librechat` 未动 |
| ⑥ | arm64 真机验证 | **未做** |

另外，`packages/dsh-plugin-agent-memory` 禁改、不计入本轮结论；全仓 `pnpm test` 仍会被该包缺 `yaml` 依赖拖失败，本报告只用 5 包逐包直跑结论。

---

## 2. 十条阻断：红 → 修 → 绿

> 红证据一律取评审基线实测或本轮可复现的基线反例；绿证据为修复后同一反例复跑。
> 详细回执：`_probe/phase2/blockers/{security-bridge,fourlib,archive,mcp}/receipt.md`。

### BLK-1 internal 三端点零鉴权

| 项 | 内容 |
|---|---|
| **原反例（红）** | 评审基线：`POST /v1/internal/sessions` 不带任何鉴权头 → **201**，返回会话句柄；同进程 `/internal/audit/events` 无 token → 401，形成“安全已落地”的错觉。证据 `CodeReview-Phase2.md:31-36`、`.tmp/review-a/logs/probe-2-routes.json`。 |
| **根因** | `session.controller.ts` 的 open / close / turns 三端点直接收 body 调服务，入站零校验；facade Bearer 只覆盖 `/models`、`/chat/completions`，internal 是第二道未设防的门。 |
| **修复（file:line）** | `packages/platform-core/src/session/session.controller.ts:18-25` 常量时间 `safeTokenEqual`（空值 fail-closed、多段/空白直接拒）；`:42-46` `assertInternalToken`；`:49-50` open、`:57-61` close、`:67-72` turns 逐一先鉴权。令牌只读 `archive.internalToken`，**不复用 `facade.apiKey`**。 |
| **绿证据** | `_probe/phase2/blockers/security-bridge/BLK-1/green.log`：缺头 / 空串 / 错值 / 多段 / facade key 冒充，open、close、turns 三端点均 **401**；正确内部 token open **201**；内部 token 当 facade Bearer 仍 **401**（内外凭据不互通）。`allPass=true`。 |
| **残余风险** | 部署层仍建议 NetworkPolicy 只放行适配器/调度器网段；`archive.internalToken` 为空时 fail-closed（全 401），上线前必须确认非空。 |

### BLK-2 主体身份可伪造

| 项 | 内容 |
|---|---|
| **原反例（红）** | 正确 Bearer + body `user:'forged-u-123'` → 201，审计 actor 落库 `forged-u-123`；MCP 侧直传 `{user_id:"attacker",token_id:"dt-fake"}` 原样落审计。证据 `CodeReview-Phase2.md:38-43`、`.tmp/review-a/logs/probe-1-platform.json:47-60,105-116`、`.tmp/review-d/probe-mcp.log:24`。 |
| **根因** | `facade.controller.ts` 取 `body.user ?? 'anonymous'`；`mcp/audit.ts` 的 `record(principal,…)` 浅拷贝直传主体，服务层无“从 verify 令牌记录回填”的路径。 |
| **修复（file:line）** | `facade.controller.ts:84-93` `derivePrincipal()` 由已认证 API key 派生 `key:<SHA-256 前 12 位>`；`:127` 会话 userId 只取派生值，`body.user` 完全忽略。`mcp/audit.ts:52-66` 新增 `recordVerified(identity,…)`，只从 verify 记录派生 `{user_id,plugin_id,token_id}`，缺 userId 直接抛错；**旧 `record()` 直传入口已删除**，`demo-flow.test.ts` / `mcp-audit.test.ts` 全部迁到 `recordVerified`。 |
| **绿证据** | `BLK-2/green.log`：`session.open` actor = `key:5c6b13f5fc3e`，适配器句柄 userId 同值，全链路不含 `forged-u-123`；`recordVerified` 落库 `{u-1,p-dsh,dt-abc123}`，与令牌记录一致。全仓 grep 无直传 principal 的审计入口。 |
| **残余风险** | 派生标识不可逆，审计回溯真人主体需另经 API key 登记簿；`local` 空 key 场景 actor 为 `anonymous`，仅限本地联调。 |

### BLK-3 断连取消端到端不成立

| 项 | 内容 |
|---|---|
| **原反例（红）** | 真实 Nest HTTP 客户端断连后：`signalAborted=[false]`、断连后仍有 `deltasAfterDisc=7`、审计 close reason 仍 `request-completed`。证据 `CodeReview-Phase2.md:45-50`、`.tmp/review-a/logs/probe-3-events.json:17-26,36-42`。 |
| **根因** | `req.on('close'/'aborted')` 在 Nest/Express 5 下不可靠；facade 直连适配器绕过 `SessionService.stream` 的 turn 审计；close reason 硬编码完成态。 |
| **修复（file:line）** | `facade.controller.ts:115-122` 改 `res.on('close')` + `writableEnded` 判定，`req.on('aborted')` 仅冗余兜底；`:136-145` `auditedAdapter` 统一走 `sessions.stream(…, signal)`；`:155-156` close reason 按 `signal.aborted` 归 `client-aborted` / `request-completed`。`session.service.ts:104,116-133` 透传 signal、识别流内 error、落 failure。`engine-bridge/src/http-server.ts:153-158` 桥侧同口径，未正常写完才 `abortSession`。 |
| **绿证据** | `BLK-3/green.log`：真实 Nest 客户端 destroy 后 `signal.aborted=true`，turn 审计 `failure`/`CLIENT_ABORTED`，close reason=`client-aborted`；断连前在途 pid=`7812`，断连后活动 turn 清空且 pid 已退出。 |
| **残余风险** | 只在本地真实 Node/Nest HTTP + 真实桥/子进程验证；未连生产 `192.168.11.x`，真机反代下的断连传播留内网 E2E。极端代理若 `res` close 也不触发，仍需补 `socket.close` 通道。 |

### BLK-4 四库 assistant/project 无归属校验

| 项 | 内容 |
|---|---|
| **原反例（红）** | u2 携带他人 `projectId=p1` / `assistantId=a1` 可直接读到 `["kb-p1"]` / `["rule-a1"]`。证据 `CodeReview-Phase2.md:52-57`、`.tmp/review-b/probe-cjs.log`。 |
| **根因** | `scope-context.ts` 把 ctx 的 assistant/project ID 直接映射为作用域层，`merge.ts`/`params.ts` 信任 ID 逐层 `provider.list`，无“assistant∈user、project∈user/assistant”的归属校验；旧 provider 只有内存 Map。 |
| **修复（file:line）** | `fourlib/ownership.ts:72-139` 组装侧 `assertContextOwnership`、`:141-...` 写入侧 `assertWriteOwnership`；`fourlib/fourlib.service.ts:39-43` `upsertFor` 先断言后落库、`:69-73` merge/resolve/render 前断言。`fourlib/pg-provider.ts:35-128` 全部参数化 SQL 恒带 `resource_type + scope + scope_id`（get/delete 再带 key），无全表扫描后内存过滤。`fourlib/pg-ownership.ts:16` PG 实现 `strict=true`：**未登记主体也拒绝**，不能以“未登记”绕过隔离；`MemoryOwnershipRegistry.strict=false` 仅本地/mock 放行。`migrations/002_fourlib_ownership.*` 建两张归属表（主键 / CHECK / 外键 / 索引）。 |
| **绿证据** | ① 真 PG 集成 `fourlib.pg.integration.test.ts` **6/6 passed**：u2+p1/a1 组装被拒 `FOURLIB_NOT_OWNED`；u1 可见自己的层；未登记 p9/a9 组装与写入均拒；project 挂未登记 assistant 被 SQL 外键拒绝。② 真实 Nest + 真 PG：`AppModule` 起容器、`app.get(FOURLIB_GATEWAY)` 解析成功，`u1+p1` 可见 `["kb-pg-p1"]`，三条越界反例全拒（`pg-gateway-final.log`）。 |
| **残余风险** | `PgOwnershipRegistry` 的注册入口目前只在内部服务/迁移侧，尚无对外管理 API；多副本并发 upsert 的“先 UPDATE 再 INSERT”未做唯一冲突重试；`strict` 生产路径必须配 PG，prod 缺 URL 会拒启。 |

### BLK-5 记忆召回不按 ctx 复核 scope

| 项 | 内容 |
|---|---|
| **原反例（红）** | 后端 stub 返回 `scopeId:'u1'`，`ctx={userId:'u2'}` 时命中**原样透出**。证据 `CodeReview-Phase2.md:59-64`、`.tmp/review-b/probe-cjs.log` P4。 |
| **根因** | `mnemon-client.ts` 直接返回 transport hits；`mnemon-memory-port.ts` 只补 `source='mnemon'`，不复核 `scope/scopeId`。 |
| **修复（file:line）** | `gateway/memory/mnemon-memory-port.ts:15-...` `isHitInScope` 白名单，recall 逐条复核 `platform/user/assistant/project` 与 ctx；越界丢弃并写审计 `fourlib.memory.recall.rejected`。`gateway/ports.ts:22-27` 契约明确“后端 scope 标签是不可信输入”。 |
| **绿证据** | `mnemon-scope-guard.test.ts` 4 例：u1 私有命中在 u2 ctx 为空 + 审计一条；同主体 user/assistant/project 正常透出；错标 platform scopeId 丢弃；未知 scope 一律拒绝。四库绿探针 `BLK-5/P4`：`hits=[]`，审计 `rejected` 记录带 `scope/resourceId/payload`。 |
| **残余风险** | 真 dsh-mnemon 未接（属用户排除的 ③，无凭据/选型），本项证明的是端口边界，不是真实 mnemon 端到端；后端返回的 `scope` 字段若被伪造，端口层已兜底但仍建议后端签名。 |

### BLK-6 恢复中途失败半写残留

| 项 | 内容 |
|---|---|
| **原反例（红）** | 最新代解压抛错后只置 `fallbackUsed`，本代已写文件不回删；回退后 `leak.txt` 仍为第 2 代内容 `g2-leftover`，工作区被“上一代 + 本代垃圾”污染。证据 `CodeReview-Phase2.md:66-71`、`.tmp/review-c/logs/probe-c-run3.txt [C-4a/C-4b]`。 |
| **根因** | catch 只置标志，无 pre-clean、无已写清单；`writeFileSync` 逐条落正式目录。 |
| **修复（file:line）** | `workspace-archive.service.ts:397-406` 解压先写 staging，清单/条目双向核对 + `files[].size` 校验，完整后 `renameSync(stageDir,targetDir)` 原子替换；失败只清 staging，并用上一完整代备份回退。 |
| **绿证据** | `_probe/phase2/blockers/archive/green/green-output.txt` 的 G-BLK-6：真实 LocalArchiveStore 中途失败后 `restored=true, generation=1, fallbackUsed=true`，目标工作区无 `leak/越界` 残留，上一代内容完整。4/4 green probes passed。 |
| **残余风险** | 回退需要磁盘上保留上一代完整备份，空间占用上升；工作区若被外部进程同时写，原子 rename 不能替代 per-session 锁（已由 IMP-11 补锁）。 |

### BLK-7 MinIO prune 删除失败静默吞错

| 项 | 内容 |
|---|---|
| **原反例（红）** | DELETE 恒 500、retain=1 后 `listGenerations = [1,2,3]`，6 个对象全残留、0 墓碑；删除失败完全不可观测。证据 `CodeReview-Phase2.md:73-78`、`.tmp/review-c/logs/vm-probe-minio2.txt [M-5]`。 |
| **根因** | 两处 `deleteObject` 都是 `void … .catch(() => undefined)`；`pruneGenerations` 不 await 即返回；MinIO 无本地 `.pruned` 墓碑等价物，也无 GC。 |
| **修复（file:line）** | `minio-archive-store.ts:172` prune 全链路 await；`:221-263` `pruneOne()` 对清单/载荷 DELETE 校验，404 成功，5xx/网络失败写 `<manifest>.manifest.json.pruned` 墓碑，失败入 `report.failures`；`:97-127` list 跳过墓碑；`:182-...` `gcGenerations` 回收墓碑与孤儿载荷。`workspace-archive.service.ts` 失败置 `archiveStatus=failing` 并上报。 |
| **绿证据** | 真实 MinIO 失败注入 `green-output.txt` G-BLK-7：`prune report = {"deleted":0,"tombstoned":2,"failures":[gen1/gen2 500]}`；list 只留 gen3；恢复后 GC `{"deleted":2}`；探针对象清理 4 个。真 MinIO E2E `minio-archive-store.e2e.test.ts` **1/1 passed**。 |
| **残余风险** | 长时间网络抖动/5xx 的周期重试与 GC 间隔尚未上线参数化；墓碑对象本身占空间，需 GC 调度兜底。 |

### BLK-8 MCP 片段签名不覆盖 nonce/expiry/principal

| 项 | 内容 |
|---|---|
| **原反例（红）** | 同一 `SignedFragment` 连续两次 `verify` 均 **true**；对象上不存在 nonce/expiry/principal 字段。证据 `CodeReview-Phase2.md:80-85`、`.tmp/review-d/probe-mcp.log:14-15`。 |
| **根因** | canonical 只有 pluginId/endpoint/tokenRef/allowedTools/lazy/timeout，无一次性、无时效、无主体绑定。 |
| **修复（file:line）** | `mcp/fragment.ts:25-37` 模型补 `nonce/expiresAt/principal`；`:60-72` 三者进 canonical；`:131-189` 校验链：旧格式拒绝不降级 → 验签 → 时效 → 主体绑定 → endpoint → tokenRef 段边界 → allowedTools → nonce 一次性消费。`mcp/nonce-store.ts:38-107` `FileNonceStore` JSON 文件持久化（原子写、过期惰性清理），重启后已消费 nonce 仍拒。`tokens.ts` 派生 issue/verify 联动主令牌状态；`fragment.ts:96-111` tokenRef 按 `:` 段边界校验。 |
| **绿证据** | mcp 套件 **6 文件 / 42 例全绿**（`mcp-tests-node24.log`）：二次 validate 拒、跨 principal 拒、跨重启拒、过期拒、篡改三字段验签失败、派生令牌空主体/空工具/不存在主令牌拒绝、主令牌吊销联动、tokenRef 穿越拒绝。 |
| **残余风险** | nonce 是文件持久化，不是 PG；多副本/集群共享未验证（评审已记遗留）；JSON 损坏按空库存加载，物理隔离内网建议后续迁 PG。 |

### BLK-9 同会话并发 turn 互踩

| 项 | 内容 |
|---|---|
| **原反例（红）** | 同 sessionId 背靠背两次 POST → 两个子进程 `pidsAfterTurn2=[9492,27372]`、`distinctChildProcesses:2`，两进程都产出 session/final 事件。证据 `CodeReview-Phase2.md:87-92`、`.tmp/review-e/harness-probe.log` i3 段。 |
| **根因** | `runner.startTurn` 不查 active 只 `turns.push`；`http-server` 无 409/排队分支；`BridgeConfig` 无并发上限。 |
| **修复（file:line）** | `engine-bridge/src/runner.ts:277` `hasActiveTurn`；`:311-314` `startTurn` 防御性抛 409 `SESSION_BUSY`；`http-server.ts:120-123` 写 200 响应头前检查在途 turn，直接 409，不起第二个子进程。 |
| **绿证据** | `BLK-9/green.log`：第一轮 200、pid=`20272`；第二轮 **409** `SESSION_BUSY`；活动进程数 1、pid 唯一。单测 `bridge.test.ts` 并发拦截 1 例。 |
| **残余风险** | 只有进程内单飞；**全局并发 turn / 会话数 / 在途时长上限与有界排队未实现**，跨实例并发仍依赖调度器粘滞与会话归属。 |

### BLK-10 open 失败不回滚 release

| 项 | 内容 |
|---|---|
| **原反例（红）** | `resolveCallCount:1`、`openError.code=ENGINE_UNAVAILABLE(500)`、`releaseCallCount:0`、`registrySize:0`——池会话泄漏。证据 `CodeReview-Phase2.md:94-99`、`.tmp/review-e/i10-probe.log`。 |
| **根因** | `openSession` 先 `resolver.resolve()` 再 POST open，整个 open 无 try/catch；release 只在 close 路径。 |
| **修复（file:line）** | `platform-core/src/engine/dsh-bridge.adapter.ts:130-137` open 失败 catch：best-effort `resolver.release(sessionId)` **恰好一次**，release 失败 `.catch(() => undefined)` 降级，不覆盖原始 `openError`；`:140` 仅成功后 registry 登记。 |
| **绿证据** | `BLK-10/green.log`：真实本地 HTTP 桥恒 500 + 真实 resolver 计数，`resolve=1`、**`releaseCallCount=1`**、回滚本次 `s-8pm58dtb`、registry 回基线 0；原始 `ENGINE_UNAVAILABLE` 未被 release 失败覆盖；open 失败落 `session.open` failure 审计（IMP-2 同链路）。 |
| **残余风险** | release 为 best-effort；release 端点长期不可用时仍只能等空闲 TTL；未接调度器真实池实例，计数来自桩 resolver + 本地 HTTP 桥。 |

### IMP-24 RestoreLatch 纯内存（条件性阻断）

| 项 | 内容 |
|---|---|
| **原反例（红）** | 门闩状态只在内存 Map，进程重启/rollout/驱逐后 pending 阻塞消失，恢复未完成会话可被绑到空工作区。证据 `CodeReview-Phase2.md:130`、`archive/restore-latch.ts`、`store/state-store.ts` 无 latch 段。 |
| **修复（file:line）** | `scheduler/src/archive/restore-latch.ts:30-46` 支持 `persistence` + `onPersist`；`store/state-store.ts` 增加 `latch` 段；`main.ts:36` 用同一 StateStore 构造；`mark*` 立即落盘。 |
| **绿证据** | `_probe/.../archive/green` G-IMP-24：真实子进程 seed 落盘 → 退出 → 新子进程 check，`pending=true` 跨重启仍在。单测 `state-store-latch.test.ts` 覆盖 pending 重载阻塞、ready/failed 重建、旧格式兼容、mark* 立即落盘。 |
| **残余风险** | 选 StateStore JSON 持久化，不是 PG；多副本调度器共享未验证；门闩无 pending 超时死线（SUG-21 未做）。 |

---

## 3. 31 条重要项处置

状态定义：**已修** = 本轮有代码 + 回归证据；**部分** = 主路径已收口但仍有明确缺口；**未处置** = 本轮未改，不得计入已修。
“线”列：A 安全/桥，B1 四库/网关，B2 存档/MCP，C 合流。

| 编号 | 状态 | 处置 / 证据 | 缺口 |
|---|---|---|---|
| IMP-1 审计 PG 降级静默丢事件 | **未处置** | 仍 `accepted` 无条件返回，无 failed 计数/死信/幂等 | 合规链断裂，需单独立项 |
| IMP-2 open 失败不记 failure / 流内 error 记 success | **已修** | `session.service.ts` open catch + stream 识别 error；`BLK-10/green.log`、`session.service.test.ts` | — |
| IMP-3 SSE 重复 stop / error 后 finish / 心跳无 catch | **已修** | `shared/facade/openai.ts` `doneEmitted/errored`、`writeSafely`；`IMP-3/green.log`、`openai.test.ts` | 抛出异常路径仍发一次 `[DONE]`（既有契约）；无背压水位 |
| IMP-4 调度器占位密钥 `REPLACE_AT_DEPLOY_TIME` | **未处置** | 守卫仍只判空/空格 | 忘替换即用已知口令 |
| IMP-5 四库无 SQL provider | **已修** | `PgFourLibProvider` + 迁移 runner + 真 PG 6/6 | — |
| IMP-6 缺 user↔assistant↔project 归属模型 | **已修** | 两张归属表 + 组装/写入断言 + strict PG + 外键 | 无对外注册 API |
| IMP-7 写/删显式 scope 可绕过端口 | **部分** | 新增 `upsertFor(ctx,input)` 并用于网关；provider 原始 `upsert` 仍公开 | 需后续把 raw upsert 收为 seed/migration 专用 |
| IMP-8 mem0 适配器缺陷 | **部分** | `project_id` 入 search、recall 聚合后端 search | `apiKeyRef` 仍未解析、命中标签仍需后端配合 |
| IMP-9 清单无独立完整性保护 | **已修** | 清单 HMAC + 恢复先验清单摘要 + files/tar 双向核对；`archive.module.guard.test.ts`、green probes | — |
| IMP-10 secretRef-only 守卫通过、运行裸奔 | **已修** | `archive.module.ts:24-32` 非 local secretRef-only 拒启；`config.loader` 守卫 | local 仍 WARN 占位 |
| IMP-11 archive/restore 无 per-session 互斥 | **已修** | `workspace-archive.service.ts` per-session Promise 串行；同 sid 并发 restore 拒 | — |
| IMP-12 本地墓碑无 GC | **已修** | `local-archive-store.ts:181-...` GC 回收 `.pruned`/`.orphan`；单测 | — |
| IMP-13 桥内部端点无鉴权 | **已修** | `engine-bridge/http-server.ts:9-19` `assertInternalToken`；`:187,204` 校验；`IMP-13/green.log` | 桥/平台两套 token 需部署对齐 |
| IMP-14 派生令牌签发不校验 | **已修** | `tokens.ts` issue 校验空 userId/空 allowedTools/mainTokenId 存在未吊销/主体一致；mcp 42 例 | — |
| IMP-15 主令牌吊销不联动派生 | **已修** | `tokens.ts` verify 联动 mainTokenId 状态；42 例 | 会话销毁批量吊销仍遗留 |
| IMP-16 tokenRef 前缀匹配可穿越 | **已修** | `fragment.ts:96-111` 段边界 + 白名单 | — |
| IMP-17 子进程 env 全量合并 | **已修** | `runner.ts` `SENSITIVE_ENV_RE`/`PARENT_ENV_ALLOWLIST`/`FORBIDDEN_ENV`；`IMP-17/green.log`、`bridge.test.ts` | 父进程白名单偏窄；厂商私有前缀未全覆盖 |
| IMP-18 MCP 骨架未接运行模块 | **部分** | `McpModule` 已注册进 `AppModule`，与 `GatewayModule` 并列，启动可解析 | 仍无 MCP 控制器/工具调用运行入口；“可用”不能夸大 |
| IMP-19 配置裸 `Number()` 可过 NaN/负数 | **未处置** | `config.loader.ts` warmPool/idleTtl/engine timeout 仍 `Number()` | 非法配置仍可进运行时 |
| IMP-20 `patch.yml` 固化 provider baseURL/model | **未处置** | 未改 `deploy/engine/patch.yml` | 物理隔离生产地址不可达 |
| IMP-21 `config/local.env` 被跟踪/无 dotenv | **未处置** | 未动 git 索引/加载器 | 凭据入库风险 + 死配置 |
| IMP-22 文档与实现口径不一致 | **部分** | `docs/engine-adapter-contract-v0.md` §9 已同步 nonce/expiry/principal/令牌联动；本报告回填 | 其他旧文档（purge/envAllowlist/离线脚本）未全部重写 |
| IMP-23 探活重建不豁免忙会话 | **已修** | `pool-service.ts:566-588` busy 实例只标 unhealthy/审计，不删 Pod；`pool-service.test.ts` | — |
| IMP-24 RestoreLatch 纯内存 | **已修** | StateStore `latch` 段 + 重启重建 + 子进程绿证 | 非 PG、多副本未验证、无 pending 死线 |
| IMP-25 调度器镜像 node22 + `ENV DSH_ENV=test` | **已修** | `deploy/scheduler/Dockerfile` 默认 `node:24-alpine`，移除 `ENV DSH_ENV=test` | 线上镜像仍是旧 `node24-v2`，本轮未重建部署 |
| IMP-26 limits 漂移不收敛 | **已修** | `pool-service.ts:489-492` diff 纳入 cpu/memoryLimit | apply 后回读仍可加强 |
| IMP-27 暖池 10/10 复测为单方证据 | **未处置** | 按用户要求未动真机 | 需隔离命名空间第二方复跑 |
| IMP-28 脚本 askpass/HostKey/参数注入 | **未处置** | 未改 `scripts/k8s/*`、`scripts/engine/*` | 同机可读口令、MITM、断词注入 |
| IMP-29 bridge-events 三处有损 | **已修** | `shared/engine/bridge-events.ts` reason/cacheRead/空增量；`IMP-29/green.log`、3 例 | 未知 reason 回落 stop |
| IMP-30 429 归因失真 / release 非 2xx 无用例 | **已修** | `platform-core/engine/resolver.ts:135-163,205-219`；`IMP-30/green.log`、`resolver.test.ts` | 坏 body 按未知码归 `ENGINE_UNAVAILABLE` |
| IMP-31 门闩/代次 string vs number 不一致 | **未处置** | 未统一类型 | scheduler 路径代次仍丢值 |

**合计：已修 19，部分 4，未处置 8。** 未处置/部分项全部保留在 `docs/phase2-backlog.md`，不并入“已修复”。

---

## 4. “数字真但含金量不足”改造

### 4.1 改造前（评审认定）

- 247 pass 主要跑在 mock / 内存 Map：四库隔离只在 service 层，数据层零约束；`app.module.ts` 未装配网关；MinIO prune 失败被 `catch(()=>undefined)` 吞掉；断连 `signal.aborted` 全程 false；同会话可起两个子进程；open 失败 release=0。
- 因此“247 全绿”数字可复现，但不能作为数据层/断连/删除失败/签名时效的证据。

### 4.2 改造后（本轮）

| 维度 | 改造前 | 改造后 | 证据 |
|---|---|---|---|
| 四库存储 | 内存 Map | `PgFourLibProvider`，全部 SQL 参数化且带 `resource_type+scope+scope_id` 谓词 | 真 PG `fourlib.pg.integration.test.ts` **6/6** |
| 归属 | 无关系表、无断言 | 两张归属表（PK/CHECK/FK/索引）+ 组装/写入双侧断言 + PG `strict` 未登记拒 | 真 PG 6/6；`ownership.test.ts` 5 例 |
| 网关装配 | 类存在但未进 `AppModule` | `GatewayModule` + `McpModule` 注册；真实 PG 起 Nest 容器，`FOURLIB_GATEWAY` 解析并响应 | `pg-gateway-final.log`；`/healthz` 200 |
| 生产回落 | 无守卫 | `prod.yaml` `fourlib.pg.enabled=true` + URL 空；缺 `DSH__FOURLIB__PG__URL` 启动失败 | `platform-prod-nopg.out.txt` exit=1，错误明确 |
| MinIO 删除 | 吞错、无墓碑、无 GC | await、404 成功、5xx 墓碑、list 跳过、GC 回收、failing 上报 | 真 MinIO 注入 500：`tombstoned=2, failures=2, gc deleted=2`；E2E **1/1** |
| 存档回滚 | 半写残留 | staging + 双向核对 + size 校验 + 原子 rename + 上一代回退 | `archive green` **4/4** |
| 断连 | signal 不置位、记成功 | 真实 Nest destroy 后 signal=true、failure/CLIENT_ABORTED、pid 退出 | `BLK-3/green.log` |
| 并发 turn | 两子进程 | 同会话 409 SESSION_BUSY、单 pid | `BLK-9/green.log` |
| open 失败 | release=0 | release=1、registry 回 0、原始错误保留 | `BLK-10/green.log` |
| MCP 片段 | 可无限重放 | nonce/expiry/principal 入签、FileNonceStore 重启仍拒 | mcp 42 例 |
| 门闩 | 纯内存 | StateStore 持久化、真实子进程重启仍 pending | G-IMP-24 |

### 4.3 未夸大的部分

- BLK-5 真 mnemon 未接，只证明端口边界；真 mnemon/mem0 属 ③，缺凭据与选型。
- BLK-8 nonce 是本地文件，不是 PG；多副本共享未验证。
- BLK-9 只有进程内单飞；全局并发/排队未做。
- BLK-10 未接真实调度器池，release 计数来自桩 resolver + 本地 HTTP 桥。
- BLK-3 未连生产反代。
- IMP-24 是 StateStore JSON，不是 PG。

---

## 5. 最终门禁与复现

### 5.1 测试计数（Node v24.11.0）

| 包 | Test Files | Tests |
|---|---|---|
| `shared` | 3 | **29 passed** |
| `engine-bridge` | 2 | **20 passed** |
| `scheduler` | 7 | **45 passed** |
| `desktop` | 1 | **2 passed** |
| `platform-core` | 32 passed + 2 skipped | **231 passed / 7 skipped** |
| **合计** | — | **327 passed / 7 skipped / 0 failed** |

日志：`.tmp/final-gate/logs/{shared,engine-bridge,scheduler,desktop,platform-core}-test-final2.txt`、`platform-core-final3.txt`。

7 skipped 的构成与外部补跑：

| 跳过原因 | 数量 | 真实依赖补跑 |
|---|---|---|
| `fourlib.pg.integration.test.ts` 缺 `DSH_E2E_PG_URL` | 6 | 真 PG **6/6**（`pg-e2e-final2.log`） |
| `minio-archive-store.e2e.test.ts` 缺 `DSH_E2E_MINIO`/凭据 | 1 | 真 MinIO **1/1**（`minio-e2e-final.txt`） |

### 5.2 Lint / Build

5 包 `eslint src/**/*.ts` 全部 exit 0；5 包 `tsc -p tsconfig.build.json` 全部 exit 0。
日志：`.tmp/final-gate/logs/<pkg>-lint-final2.txt`、`<pkg>-build-final2.txt`。

### 5.3 关键复现命令

```powershell
# 5 包测试（逐包，避免并行 WIP 包拖全仓）
$node='D:\DoubaoRepo\tools\node-v24.11.0-win-x64\node.exe'
$vitest='D:\DoubaoRepo\DSH产品化重构\node_modules\vitest\vitest.mjs'
cd packages\platform-core; & $node $vitest run

# 安全/桥红绿
pwsh -NoProfile -File _probe\phase2\blockers\security-bridge\run-probes.ps1 -Phase green

# 存档/MinIO 红绿（真实 MinIO 删除失败注入）
pwsh -NoProfile -File _probe\phase2\blockers\archive\green\run-green.ps1

# 真 PG 集成（VM 临时容器，跑完删）
python scripts\fourlib\pg-e2e-vm.py

# 真实 Nest + 真 PG 网关装配
python scripts\fourlib\pg-gateway-vm.py

# 真 MinIO E2E
pwsh -NoProfile -File _probe\phase2\blockers\archive\run-minio-e2e.ps1
```

### 5.4 平台启动

- `DSH_ENV=local`、`127.0.0.1:3199` → `/healthz` **200** `{"ok":true,"service":"dsh-platform","env":"local","adapter":"mock"...}`，Nest 启动成功，路由含 internal sessions/audit/archive。
- `DSH_ENV=prod` 且未注入 `DSH__FOURLIB__PG__URL` → 启动 **exit=1**，错误为“生产禁止回落内存 provider（fail-closed）”。

---

## 6. 交付物

| 交付物 | 路径 | 说明 |
|---|---|---|
| 本报告 | `Phase2-阻断修复报告.md` | 10 阻断 + 31 重要 + 含金量改造 |
| 段 2 执行报告 | `Phase2-段2-执行报告.md` | 已更新至本轮阻断修复 |
| 未闭环台账 | `docs/phase2-backlog.md` | 本轮已修/部分/未处置逐条落账 |
| 四线回执 | `_probe/phase2/blockers/*/receipt.md` | 红绿证据、改动行号、残余风险 |
| 探针与红绿日志 | `_probe/phase2/blockers/**/{red.log,green.log,...}` | 探针源码留在仓库不塞包；回执与日志另归档到交付包 `docs/phase2-evidence/` |
| 最终门禁日志 | `.tmp/final-gate/logs/*` | 5 包 test/lint/build、PG、MinIO、启动 |
| 内网交付包 | `delivery/DSH-内网交付包-20261123-p2fix/` | 含本轮源码、报告、docs、配置、部署、脚本、MANIFEST |
| 旧交付包 | `delivery/DSH-内网交付包-20261123/` | **已过期**，保留不删，仅供比对 |

---

## 7. 残余风险与未闭环

1. **BLK-9**：只有进程内单飞；全局 `maxTurns/maxSessions/在途时长`、有界排队未实现。
2. **BLK-3**：本地真实 Nest/桥验证；未连生产 `192.168.11.x` 反代，真机断连传播待内网 E2E。
3. **BLK-8**：nonce 文件存储，非 PG；多副本/集群共享未验证。
4. **BLK-10**：release 仅覆盖 open 失败；其他异常/TTL 兜底未补；未接真实调度器池。
5. **BLK-7**：真实网络抖动/长时 5xx 重试与周期 GC 参数未上线。
6. **IMP-24**：StateStore JSON，不是 PG；多副本调度器未验证；门闩无 pending 死线。
7. **IMP-5/6**：归属注册无对外管理 API；`upsert()` 原始入口仍对内部代码开放（IMP-7 部分）。
8. **IMP-1/4/19/20/21/27/28/31** 未处置；**IMP-8/18/22** 部分；均见第 3 节与 backlog。
9. **线上 VM 调度器仍 `node24-v2`**，未部署本轮 scheduler 新代码；暖池仍 2/2，未重新缩放。
10. **arm64 / 门户 / 真四库联调** 按用户要求未碰。

---

## 8. 复评状态

- 本报告只声明“代码侧转绿 + 证据可复现”，**不声明评审通过**。
- 原评审团队将用同一批反例独立复评；复评结论以对方回执为准。
- 复评如发现反例不成立、证据不足或修复引入回归，按“重新打开 → 补红 → 补修 → 补绿”流程处理，不回退本轮已闭环证据。
