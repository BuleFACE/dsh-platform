# DSH-agent v2 Phase 2 独立评审报告

- 评审性质：**全新独立评审团队，只读评审**。未改业务代码、未改配置、未改仓库既有文档；仅在各评审线独立临时目录 `D:\DoubaoRepo\DSH产品化重构\.tmp\review-{a,b,c,d,e}\` 下留探测脚本与日志。
- 基线：Gitee main `cacd6a043a6f3401c2f30ffe623f3f953e146dd5`。评审期间 HEAD 因门户/LibreChat 单独建库线前进到 `a2fb15cad39b1bf6387612181b6e6e08b150ce8f`；已核 `git diff cacd6a0..a2fb15c` 仅改 `.gitignore`、`docs/portal-fork-baseline.md`、移除 `packages/portal/librechat` gitlink，**5 个评审包的 src 零变化**，本报告结论对两基线等价。
- 评审对象：`Phase2-段2-执行报告.md`、`Phase1-执行报告.md`、`docs/phase2-backlog.md`、`docs/engine-adapter-contract-v0.md`、`docs/phase1-interfaces.md`、`docs/engine-image-v1.md` 的实现面。
- 口径：执行方自述一律不作证据；结论只认本团队自跑的 `file:line` + 可复现命令/日志/真机返回。**"测试通过但契约不成立"按阻断处理**；无法验证写"未验证+原因"。
- 边界：`packages/dsh-plugin-agent-memory`（并行线 WIP）不计入结论；`packages/portal/librechat`（独立嵌套仓、主智能体单独建库）未读未改未跑；未访问生产网 `192.168.11.x`；真机只做只读 kubectl + 自建桶。
- 分工：A 鉴权与断连｜B 四库作用域与网关｜C 工作区存档与恢复｜D MCP 令牌/合成契约/参数外置/文档｜E 调度器与真机（另附 E2 harness 四条）｜F 基线复跑（主评审人自跑）。

---

## 1. 结论摘要

| 级别 | 数量 | 分布 |
|---|---|---|
| **阻断** | **10** | 安全与身份 3 / 四库 2 / 存档 2 / MCP 1 / 桥与调度 2 |
| **重要** | **31** | 安全与审计 4 / 四库 4 / 存档 5 / 令牌·契约·配置 9 / 调度器与桥 9 |
| **建议** | **25** | — |
| 条件性阻断 | 1 | 门闩纯内存、重启即失效（IMP-24，若承诺跨重启有效则升阻断） |

**go / no-go：NO-GO。** 不得对外演示、不得局域网暴露、不得按"Phase 2 段 1/段 2 已交付"进入生产或联调收口；只允许在本地单机自用与内网隔离调试基线内继续迭代。三条安全阻断（internal 端点零鉴权、身份自报伪造、断连取消端到端未成立）必须先修。

**根因一句话**：本轮 247 例测试全绿、暖池 8/8 稳态也真实，但绿色来自 **mock/内存实现与桩件单测**；契约层——数据层作用域约束、断连→上游取消的传导、删除失败的墓碑语义、签名片段的时效与主体绑定——没有被真实请求、真实数据或真机行为验证过。评审在每一处"测试绿"的背面都找到了可直接复现的反例。

**已经真实成立的（可计 PASS）**：5 包 247 pass / 1 skip（双运行时）；facade Bearer 鉴权矩阵；调度器空 token fail-closed 与定时比较；MinIO 存档 E2E（自建桶）与篡改拦截；暖池 8/8 + 调度器 1/1 + Node v24.22.3 + `/healthz` + `/v1/status` 稳态；emptyDir 卷与 `/workspace` 挂载；arm64 仅构建未运行的口径；对账的"自有名前缀 + Running"双守卫未误杀别线 Pod。

---

## 2. 阻断项（10）

### BLK-1（I-11 残留）internal 会话三端点零鉴权，与 facade 同进程同端口

- **现象**：`session.controller.ts:17` `@Controller('internal/sessions')`，`:21-24` open、`:26-30` close、`:32-47` turns 三端点无任何 token 校验，直接收 body 调 `SessionService`；同进程 `audit.controller.ts:39-41`（`X-Audit-Token`）、`:71-73`（`X-Admin-Token`）都有入站校验，形成"安全已落地"的错觉。
- **证据**：`packages/platform-core/src/session/session.controller.ts:21-47`；真实 HTTP 探针 `D:\DoubaoRepo\DSH产品化重构\.tmp\review-a\logs\probe-2-routes.json`：`POST /v1/internal/sessions` 不带 Authorization → **201**，返回 `{"sessionId":"mock-1","engineRef":"mock://engine/mock-1","userId":"u","status":"ready"}`（:10-14）；同探针 `POST /v1/internal/audit/events` 无 token → 401（:24-29）。复现：`node .tmp\review-a\probe\probe-2-routes.js`。
- **影响**：任何能访问平台端口的调用方可无令牌开/关会话、拉取 turn 流——占暖池实例、释放他人会话、读会话内容。facade Bearer 只罩住 `/models`、`/chat/completions`，internal 是第二道未设防的门。
- **修法建议**：internal 端点补 `X-Internal-Token`（与 facade/audit 同套 `safeEqual` 常量时间比较），或在部署层用 NetworkPolicy 只放行适配器/调度器网段；模板与实现对齐。

### BLK-2（I-11 残留 + MCP 审计）主体身份可伪造：`body.user` 与 `mcpPrincipal` 都不来自已认证主体

- **现象**：①`facade.controller.ts:107` `userId: body.user ?? 'anonymous'`，客户端自报身份直接成为会话登记与审计 actor（`session.service.ts:25-35` `actor: request.userId`）；②`mcp/audit.ts:26-38` 的 `record(principal,…)` 把调用方传入的 principal 浅拷贝后原样落库，服务层**没有任何**从 `verify()` 返回记录回填 `user_id/token_id` 的路径。
- **证据**：`probe-1-platform.json`（`.tmp\review-a\logs\`）：A10 正确 Bearer + body `user:'forged-u-123'` → 201（:47-60），审计记录 `actor="forged-u-123"`（:105-116）；MCP 侧 `.tmp\review-d\probe-mcp.log:24` 传 `{user_id:"attacker",token_id:"dt-fake"}` 原样落审计；生产链路主体来源 `facade.controller.ts:107`。
- **影响**：审计可被伪造成他人主体（追责归谬）；会话归属、四库 user 层作用域、配额与忙锁全部按伪造 `userId` 归集；MCP 接线后若沿用 `body.user` 模式即构成越权。
- **修法建议**：`userId` 只从已认证 principal/会话句柄派生，禁止请求体直填；MCP principal 由 `verify()` 返回的令牌记录构造；补"principal 与令牌记录一致性"用例。

### BLK-3（I-12）断连取消：骨架在，端到端不成立，断连仍被记成功

- **现象**：订阅与透传代码链完整——`facade.controller.ts:100-103` 建 `AbortController` 并订阅 `req.on('close'/'aborted')`，`:113-117` 传 `signal`，`:118-122` finally 摘监听且 close reason 硬编码 `'request-completed'`；`dsh-bridge.adapter.ts:201-213,236-240,293` 外部 signal→内部 abort→`reader.cancel()`；`engine-bridge/src/http-server.ts:134-139` `req.on('close')`→`runner.abortSession(sid)`（SIGKILL 子进程）。但真实 Nest HTTP 断连探针中适配器读到 `signal.aborted` 全程 **false**。
- **证据**：`probe-3-events.json`（`.tmp\review-a\logs\`）：`signalAborted=[false]`、`deltasAfterDisc=7`、`signalSnaps=[{entryAborted:false,after250:false}]`（:17-26），审计尾条 close reason 仍 `request-completed`（:36-42）；事件时间线 `req:end/req:close` 在 0ms，`sock:close/res:close` 在 25-26ms，且**无 `req:aborted`/`req:error`**（:7-10）。对照：裸 Node 断连时五通道全触发（`probe-6.json`）；EventEmitter 直驱真实 dist 控制器时 abort 正常传导（`probe-5-manual.js`）。根因落在 Nest/Express 5 的 req 事件通道未完全定位，报告如实标注。
- **影响**：若上游 turn 不随断连终止，忙锁不释放、实例占坑至 `idleTimeoutMs`（默认 120s），断连风暴可逐步占满暖池；断连被审计记为成功收尾，排障与合规统计失真。
- **修法建议**：取消信号改用可靠通道（`stream.finished(res)` + `socket 'close'`，或 Nest 官方建议路径），不依赖 `req.on('close'/'aborted')`；断连归因 `CLIENT_ABORTED` 并落 failure；补真机 E2E：断连后断言 adapter signal 置位、reader 取消、桥内 `abortSession` 收到且进程退出。

### BLK-4（新）四库 assistant/project 层无归属校验，携带他人 ID 即可跨作用域读

- **现象**：`scope-context.ts:14-27` 把 `ctx.assistantId/projectId` 直接映射成作用域层，`merge.ts:30-31`、`params.ts:21-22` 信任这两个 ID 逐层 `provider.list(...)`，全程没有"该 assistant 是否属于该 userId""该 project 是否属于该 user/assistant"的校验。
- **证据**：`packages/platform-core/src/fourlib/scope-context.ts:14-27`、`merge.ts:30-31`、`params.ts:21-22`、`gateway/fourlib-ports.ts:15-35`；探针 `probe.cjs` 日志 `.tmp\review-b\probe-cjs.log`：P1 `ctx={userId:'u2',projectId:'p1'}` 可见 `["kb-p1"]`；P2 `ctx={userId:'u2',assistantId:'a1'}` 可见 `["rule-a1"]`。
- **影响**：四库上下文一旦由会话装配到"可信身份"之上，调用方塞他人 `assistantId/projectId` 即读到对应助手私有规则/知识与项目资源；merge 与 params 两条链路都可走。
- **修法建议**：服务端派生并校验归属（assistant∈user、project∈user/assistant），端口或 service 增加归属断言，ctx 内 actor 不同属一个 principal 即拒绝组装该层；补反向用例（u2 携带 p1/a1 必须被拒）。

### BLK-5（新）记忆召回不按调用方 ctx 复核 scope，他人命中原样进上下文

- **现象**：`mnemon-client.ts:71-74` 直接返回 transport 的 `hits`；`mnemon-memory-port.ts:16-19` 只补 `source='mnemon'`，不复核命中条目 `scope/scopeId` 是否属于 `ctx`。
- **证据**：上述 file:line；探针 P4 日志 `.tmp\review-b\probe-cjs.log`：后端 stub 返回 `scopeId:'u1'`，`ctx={userId:'u2'}` 时命中**原样透出**。
- **影响**：mnemon/mem0 后端错标、串库或被伪造响应时，他人记忆直接进入模型上下文；网关侧缺第二道裁剪。
- **修法建议**：端口层对召回命中做作用域白名单复核（越界丢弃并记审计），并在 `ports.ts` 契约里写明"后端 scope 标签是不可信输入"。

### BLK-6（新）恢复中途失败不回滚，半写入工作区残留

- **现象**：最新代解压抛错后 catch 回退上一代，但**本代已写文件不回删**，且恢复前不清空工作区，最终是"上一代叠加本代垃圾"。
- **证据**：`workspace-archive.service.ts:163-180`（catch 只置 `fallbackUsed`）、`:277-289`（逐条 `writeFileSync`，无 pre-clean、无已写清单）；探测 `[C-4a]`/`[C-4b]`（`.tmp\review-c\logs\probe-c-run3.txt`）：回退后 `leak.txt` 仍为第 2 代内容 `g2-leftover`。
- **影响**：工作区被半成品污染，后续 turn 在残留文件上继续执行；"回退到上一完整代"语义不成立。
- **修法建议**：extract 先写会话临时目录，全条目校验完成后原子替换；或失败时按已写清单回删；最小做法是回退前清空会话工作区。补"最新代解压中途失败后无残留"回归用例。

### BLK-7（新）MinIO 代次 prune 删除失败静默吞错：无墓碑、无重试、无告警，清单+空间双泄漏

- **现象**：`minio-archive-store.ts:182-186` 两个 `deleteObject` 都是 `void … .catch(() => undefined)`；`pruneGenerations:164-172` 不 await 即返回。本地后端有 `.pruned`/`.orphan` 墓碑口径（`local-archive-store.ts:181-209`），MinIO 无等价物，全仓也无 GC 扫描。
- **证据**：上述 file:line；失败注入实证 `[M-5]`（`.tmp\review-c\logs\vm-probe-minio2.txt`）：DELETE 恒 500、三代 retain=1 后 `list = [1,2,3]`、6 个对象全残留；真机成功路径正常（自建桶 `[M-1b]`）。
- **影响**：被淘汰代次仍出现在 `listGenerations` 成为 restore 候选（retention 口径被绕过）；离线内网磁盘单调上涨无回收入口；删除故障完全不可观测。
- **修法建议**：prune 改 await 并校验返回（404 视为成功）；失败写墓碑对象并让列表跳过；置 `archiveStatus=failing` 并告警；补周期 GC；补 DELETE 5xx 用例（现有用例只覆盖恒 204 成功路径）。

### BLK-8（新）MCP 片段签名不覆盖 nonce/expiry/principal，可跨会话无限重放

- **现象**：签名规范化串只有 `{pluginId, endpoint, tokenRef, sorted(allowedTools), lazy, timeout}`（`fragment.ts:48-57`），片段模型本身无 nonce、无 `expiresAt`、无主体字段，验签不校验时效与一次性。
- **证据**：`fragment.ts:22-28,48-57`；探针 `probe-mcp.log:14-15`：同一 `SignedFragment` 连续两次 `verify` 均 **true**，对象上不存在 nonce/expiry/principal 任何字段。
- **影响**：片段泄漏后在 secret 轮换前长期有效，A 会话合法片段可在 B 会话/主体重放；审计无法把片段绑定到真实主体。契约 §9.3 字段表同缺，属设计缺口。
- **修法建议**：MAC 载荷纳入 nonce + expiresAt + principal；验签校验过期、nonce 一次性、主体一致；会话/令牌销毁联动片段失效；同步修订契约 §9.3。

### BLK-9（I-3 升级）同会话在途 turn 未结束再次 POST：无单飞、无 409、无全局上限，两子进程互踩

- **现象**：`runner.ts:296` 起 `startTurn` 不检查 `active`，`:337-339` 只做 `turns.push(turn)` 追加不判重；`http-server.ts:95-132` 无 409/排队分支；`BridgeConfig` 无 maxTurns/maxSessions。
- **证据**：`packages/engine-bridge/src/runner.ts:296,337-339`、`http-server.ts:95-132`、`types.ts:49-66`；探测日志 `.tmp\review-e\harness-probe.log` 的 `i3_concurrent_turn` 段：同 sessionId 背靠背两次 POST → `pidsAfterTurn2=[9492,27372]`、`distinctChildProcesses:2`，两进程都产出 session/final 事件。
- **影响**：两 dsh 进程并发写同一 `session.v4.jsonl.zstd` 与 projcache，会话状态/上下文损坏；`record.dshSid` 竞争回填可能串会话；重复提交/网关重发即可触发；叠 BLK-3 会进一步放大占用。
- **修法建议**：每会话单飞，第二次 POST 返回 409 `SESSION_BUSY` 或走有界排队；补全局并发 turn/会话/在途时长上限；补并发回归用例。

### BLK-10（I-10 升级）`resolve()` 分配成功、桥 `POST /v1/sessions` 失败后不回滚 `release()`，池会话泄漏

- **现象**：`dsh-bridge.adapter.ts:111-113` 先 `resolver.resolve()`，`:118-127` 再 `POST openSession`；`requestJson` 非 2xx 抛 `EngineError`（:88-91），而整个 `openSession`（:102-140）无 try/catch，registry 只在成功后登记（:130），`release` 只出现在 `closeSession`（:152-155）。open 失败路径不经过 close，无补偿释放。
- **证据**：实测 `resolveCallCount:1`、`openError.code=ENGINE_UNAVAILABLE(500)`、`releaseCallCount:0`、`registrySize:0`（`.tmp\review-e\i10-probe.log`）；用例 `dsh-bridge.adapter.test.ts:291-332` 覆盖 500/400/不可达上抛但不断言 release（桩 `:40` 是空实现）。
- **影响**：桥抖动期每次开会话失败在池内留一个占坑会话，失败风暴可占满暖池致正常会话 429；泄漏会话无忙锁，只能等空闲 TTL；open 失败也未落审计（见 IMP-2），泄漏不可观测。
- **修法建议**：`try/catch` 包住 resolve→POST，失败 best-effort `release(sessionId)`（release 失败降级记日志不覆盖原始错误）；补"resolve 成功 + open 500 → release 恰好一次"用例；open 失败落 `session.open` failure 审计。

---

## 3. 重要项（31）

| 编号 | 现象 | 证据 | 影响 | 修法建议 |
|---|---|---|---|---|
| IMP-1（I-13 未修） | 审计 PG 降级静默丢事件，`ingest` 无条件返回 `{accepted:n}`；无 failed 计数/死信/重试/eventId 幂等 | `audit.service.ts:41-66`（catch 仅 warn `:63-65`）、`:68-73`；探测 PG 池全 reject 仍 **201 `{"accepted":2}`**（`.tmp\review-a\logs\probe-4-platform.json:2-5`） | 降级期事件全丢但报已接收；合规链断裂 | 批量单事务或返回 accepted/failed 分项；死信+重试；eventId 唯一约束；文档明示 `accepted≠persisted` |
| IMP-2（I-17 未修） | `session.service.ts:21-37` open 无 try/catch，抛错不记 `session.open` failure；stream 只对迭代抛错记 failure，不识别流内 `type:'error'` | 探测 open 恒抛 `ENGINE_UNAVAILABLE` → 201 空体且无任何 failure 记录（`probe-4-platform.json:7-22`） | 建会话失败与流内错误在审计中不可见 | open 包 try/catch 记 failure(code/message)；迭代识别 `type:'error'` |
| IMP-3（I-18 部分修） | SSE 收尾：循环后无条件 `emit({},'stop')`、心跳 `sink.write` 无 catch、aborted 直接 return 不补 `[DONE]`、in-band error 后仍发 stop | `shared/src/facade/openai.ts:175,158,180,238-240`；实测 `finishReasons=[null,…,‌"stop","stop"]` 重复帧（`probe-1-platform.json:50-72`） | 消费方误判成功、finish_reason 偏离 OpenAI 规范、断连 EPIPE | 加 errored/finished 标志；error 后不再发 finish；正常结束不重复 stop；write 包 try/catch 与背压 |
| IMP-4（I-4 部署残留） | 调度器占位密钥 `REPLACE_AT_DEPLOY_TIME` 非空即可过守卫（守卫只判空/空格） | `deploy/scheduler/03-secret.yaml:13`；`scheduler/src/config/loader.ts:191-194`；矩阵实测见 `probe-4-scheduler.json:3-63` | 忘替换即用已知默认口令启动 | 守卫加占位串黑名单（非 local 命中 fail-fast）；token 轮换文档；env 键统一 `DSH__TOKEN`（单下划线不生效需写明） |
| IMP-5（M2.1 核心缺口） | 四库无 SQL provider：`FourLibProvider` 唯一实现是内存 `Map`，DDL 从未执行、无迁移入口、无读侧 `WHERE scope/scope_id`，网关未装配进 `app.module.ts` | `fourlib/provider.ts:16-26`、`memory-provider.ts:22`、`migrations/001_fourlib_resources.up.sql:7-26`（列/CHECK/UNIQUE 只在字符串对齐测试中被引用）、`app.module.ts:10-14` | **隔离只在 service 层+内存成立**，数据层零约束；不能按"数据层隔离已落地"记账 | 排期 PG provider（全部谓词带 scope+scope_id）；补迁移 runner；补真实库跨作用域与唯一键用例 |
| IMP-6 | 缺 user↔assistant↔project 归属模型：`scopeId` 只是不透明字符串，无关系表/校验层 | `fourlib.types.ts:108-131`（只校验空值/枚举）、`scope-context.ts:14-27` | BLK-4 的根因；多租户撤权/回收无锚点 | 设计归属模型并在上下文组装与写入两侧校验，归属落库后纳入 PG 设计 |
| IMP-7 | service/provider 公开方法保留显式 `scope/scopeId` 入径，可绕过端口直读 store | `fourlib.service.ts:23-25`、`provider.ts:16-26`（当前非测试调用方仅 `LocalFourLibMemoryPort`） | 接线后端口收口形同虚设 | 写/删收敛为"按 ctx 派生作用域"；DI 只暴露端口接口 |
| IMP-8 | mem0 适配器多处缺陷：search 不在召回链路（死路径）、search 漏 `project_id`、`apiKeyRef` 从未解析、命中硬标 user 层 | `gateway/memory/mnemon-client.ts:71-74`、`mem0-provider.ts:41,50,56-57`、`gateway-factory.ts:42-49`、`config.loader.ts:285` | 即使部署 mem0 也召不到；搜索维度无项目隔离；请求无凭据；命中标签不可信 | 明确 mem0 定位；recall 聚合后端 search；补 project_id；接入凭据引用；命中 scope 由后端返回并经端口复核 |
| IMP-9 | 存档清单无独立完整性保护：checksum 取自清单自报字段，清单+载荷同改即放行 | `workspace-archive.service.ts:159`；探测 C-1：只改载荷→拦截，再改清单 checksum→restore 放行（`probe-c-run3.txt [C-1a]/[C-1b]`） | 能写清单对象者可伪造"完整代"，不能对外称"端到端校验" | 清单单独摘要/HMAC；恢复先验清单摘要再验载荷；清单 files 与 tar 条目双向核对 |
| IMP-10 | `secretRef` 守卫认可但运行期不解析：secretRef-only 配置过守卫，工厂直注空 AK/SK，首次 S3 调用才炸 | `config.loader.ts:366-369`、`archive.module.ts:28-36`、`minio-archive-store.ts:36`（自注"本期以 AK/SK 直注为准"） | 启动不报错、故障定位绕 | 部署层解析 secretRef 注入 env，或守卫期直接拒绝 secretRef-only |
| IMP-11 | archive/restore 无 per-session 互斥，并发可交错写工作区、归档打包到中间态 | `workspace-archive.service.ts:78,133` 无锁；`archive.controller.ts:43-72` 直调 | 暖池续接/重试/手触发出文件交错 | per-session Promise 串行化；restore 中拒绝同 sid 并发 restore |
| IMP-12 | 本地 `.orphan`/`.pruned` 无 GC 扫描，失败残留永久占盘 | `local-archive-store.ts:201-208`；探测 C-3 残留 4 个墓碑文件（`[C-3b]`） | 磁盘单调膨胀，内网盘满风险 | 周期 GC 重试删除并告警；孤儿清单进审计 |
| IMP-13 | 桥 `/internal/sessions/<sid>/restore`、`/archive-status` 无应用层鉴权，仅靠网络策略；平台侧同功能端点有 `X-Internal-Token` | `engine-bridge/src/http-server.ts:163-189` vs `archive.controller.ts:31-41` | 同 Pod/同 ns 任意进程可无鉴权覆写工作区 | 桥内部端点接同一 internal token 校验 |
| IMP-14 | 派生令牌签发不校验：空 `userId`、空 `allowedTools`、任意 `mainTokenId` 照签 | `mcp/tokens.ts:140-144,152`；探测 D1 `probe-mcp.log:22`；契约 §9.1/§9.2（343/352/364 行）要求拒绝 | 空主体/空工具集令牌可签发，交集与审计主体为空 | 补 `userId.trim()`、allowedTools 非空、mainTokenId 反查存在且未吊销 |
| IMP-15 | 主令牌吊销不联动派生令牌，派生仍 `verify` 通过 | `tokens.ts:168-176`；探测 D2 `probe-mcp.log:23`；契约 §9.7 仅列"会话销毁批量清理"为遗留 | 吊销后受限令牌继续有效，爆炸半径未收束 | verify 联动校验 mainTokenId 状态；会话销毁批量吊销 |
| IMP-16 | tokenRef 命名空间仅 `startsWith` 前缀匹配：空前缀全放行（代码层）、`../../` 穿越无边界 | `mcp/fragment.ts:92`；探测 C3 `probe-mcp.log:17-18`；空串被 loader 挡但仍属纵深缺失 | 未来按 tokenRef 直取句柄时可越出命名空间 | 按命名空间段解析校验边界、拒绝空前缀、引用名格式白名单 |
| IMP-17（I-1 未修/复发） | 桥 `childEnv={...process.env, ...record.env}` 全量合并、无白名单，请求 env 可覆盖 `DOUBAO_API_KEY`/`PATH`/`HOME`/`DSH_PATCH_PATH`；契约 `engine.envAllowlist` 全仓 0 命中 | `runner.ts:108,314`、`dsh-bridge.adapter.ts:125`；实测 `childApiKeyOverriddenByRequest:true`、`requestPathOverridden:true`（`.tmp\review-e\harness-probe.log` i1 段） | 调用方可替换引擎凭据/劫持二进制解析路径；父进程内部凭据对子进程可见 | env 白名单 + 敏感模式拒绝（`*_KEY/*_TOKEN/PATH/HOME/DSH_*/NODE_*/LD_*`）；父进程侧剔除内部变量；补拒绝用例 |
| IMP-18 | MCP 骨架未接入运行模块：工厂/服务仅被自身与单测引用，`app.module.ts` 无提供者 | grep `createMcpTokenServices|createFragmentService` 仅命中 `mcp/mcp-factory.ts` 与 `*.test.ts`；`docs/engine-image-v1.md:405,407,409` 仍标"未实现" | "段 1 已落地"被误读为链路可用；文档误导排期 | 接线后回写文档；当前标注"内存骨架已落地、段 2 未接线" |
| IMP-19（I-15 部分未修） | `scheduler.warmPool.*`、`sessionPod.idleTtlSeconds`、`audit.pg.poolMax`、`engine.timeoutMs/heartbeatMs/idleTimeoutMs` 走裸 `Number()`，NaN/负数/非整数可过校验 | `config.loader.ts:420-423,441-444,490` vs 校验 helper `:94-108` | 非法配置绕过启动守卫进运行时 | 统一 `positiveInt/nonNegativeInt` |
| IMP-20（P-建议7 复发） | `deploy/engine/patch.yml:14,16` 固化外部 provider baseURL 与模型 id | `deploy/engine/patch.yml:14,16` | 物理隔离生产该地址不可达；换 provider 需改镜像 | baseURL/model 走 patch overlay 或部署注入；prod patch 由部署层提供 |
| IMP-21（I-16 未修） | `config/local.env` 被 git 跟踪（`git ls-files` 命中），`.gitignore:15` 的 `*.local.env` 不匹配；且无 dotenv 加载器，文件是死配置 | `config.module.ts:17-23` 只读 `process.env`；grep `dotenv` 0 命中 | 本地凭据/私钥入库风险 + 配置误解 | ignore 补 `config/local.env` 并移出索引；接 dotenv 或删文件改文档 |
| IMP-22 | 文档与实现口径不一致（多处）：①purge 失败口径（旧文档仍写"失败只记日志/204"，代码已 500 `PURGE_FAILED`）②MCP"未实现"与骨架已落地打架 ③`envAllowlist` 契约要求 vs 代码缺 ④离线导入只有文档命令、`scripts/engine/` 无 save/load 脚本 | `docs/phase1-interfaces.md:15`、`docs/engine-adapter-phase1.md:96` vs `runner.ts:225-247`、`http-server.ts:150-156`；`engine-image-v1.md:350`；契约 `engine-adapter-contract-v0.md:175,196` | 联调方按旧文档实现会把 500 当未知错误；交付口径不可审计 | 三处文档同步回写；离线导入补脚本并与 doc 对齐 |
| IMP-23（I-6 未修） | 探活重建路径不豁免忙会话：连续 2 次探针失败即删 Pod，全程不查 busy；draining 路径有豁免、探活路径没有 | `scheduler/src/pool/pool-service.ts:532-553`（删 `:549`）vs `:421-432`（`:423-424` 豁免）；用例 `pool-service.test.ts:83-104` 仅空实例 | 节点抖动/NetworkPolicy/回环不可达时在途 turn 被强杀 | 删 Pod 前查实例上会话 busy；忙实例只标 unhealthy/提高阈值/改直探；补用例 |
| IMP-24 | RestoreLatch 纯内存态：状态不进 StateStore，进程重启即清空，pending 阻塞消失 | `archive/restore-latch.ts:23`（内存 Map）、`:7-9` 注释、`store/state-store.ts:57-62`（无 latch 段）、`main.ts:35,63` | rollout/崩溃/驱逐窗口内，恢复未完成的会话重启后可被直接绑到空工作区（**条件性阻断**） | latch 并入 StateStore，重启重建 pending/ready/failed；超死线告警 |
| IMP-25（I-7 未修） | 仓库基线 `deploy/scheduler/Dockerfile:3` 仍 `node:22-alpine`、`:17` 固化 `ENV DSH_ENV=test`；真机 node24 是 build-arg 覆盖产物 | 同上；真机 container Node v24.22.3 见 `vm-probe.log §[4]`；ConfigMap `DSH_ENV=test` 在 `vm-probe2.log §[D]` | 离线交付/生产漏传参即 Node22+test 配置 | 默认改 `node:24-alpine`；移除镜像层 DSH_ENV；prod overlay 补 scheduler env 口径；锁 digest |
| IMP-26（I-5 未修） | specDiff 只比 image/revision/requests，limits 漂移不收敛；apply 用 `PUT` 全量替换、无回读 | `pool-service.ts:484-488`；`k8s/rest-client.ts:199-207`（`:205`） | 现场 limits/调度约束被抓账静默抹除，漂移不可观测 | diff 纳入 cpu/memoryLimit；改 PATCH 局部更新或 apply 后回读比对 |
| IMP-27 | 暖池"10/10 复测"为执行方单方证据，评审只能复核稳态 | `Phase2-段2-执行报告.md:19,66-77`；评审自跑仅 `/v1/status` 空会话空队列 + 8/8（`vm-probe.log §[3][6]`） | 分配/粘滞/强杀迁移/draining/TTL/证据 B 无第二方证据，线上排障易误判 | 在隔离命名空间按 `warmpool/s*.py` 复跑并保留独立快照 |
| IMP-28（I-8 部分修） | 口令已改必填 env，但 askpass `+x`（非 700）且用完不删、`AutoAddPolicy` 不验 HostKey、`' '.join(args)` 断词注入仍在 | `scripts/k8s/warmpool_scheduler_lib.py:31-33,38,58`；`scripts/engine/engine_lib.py:40,58` | 同机他人可读口令、MITM、参数注入 | askpass 0700 且即用即删；known_hosts 严格校验；exec 数组或 `shlex.quote` |
| IMP-29（I-20 未修） | bridge-events 三处有损：final reason 丢弃（截断/取消/错误一律 stop）、`undefined→''` 仍出 delta、`cacheReadTokens` 丢弃 | `shared/src/engine/bridge-events.ts:161-171`、`:113-131`+`:53-58`、`:60-68`（类型 `:27` 声明未消费） | 前端/审计误判成功；空 delta 污染正文计数；成本核算缺缓存字段 | 映射原生 reason；空文本跳过；`mapUsage` 补 cacheRead；补三类用例 |
| IMP-30（I-19 部分修） | 非 pending 的 429（未知 code/坏 body）一律归 `POOL_QUEUE_FULL`；release 5xx/4xx 抛错路径无用例 | `platform-core/src/engine/resolver.ts:146-154,206-208`；用例 `resolver.test.ts:46-50` 桩恒 204 | 错误归因失真，重试策略选错 | 仅 `code=POOL_QUEUE_FULL` 才映射，其余归 `ENGINE_UNAVAILABLE`；补 release 非 2xx/404 用例 |
| IMP-31 | 门闩/代次类型契约不一致：调度器出 string/null 代次，resolver 只接受 number>0，string 被静默丢弃 | `pool-service.ts:185`、`restore-latch.ts:18` vs `resolver.ts:171-174` | 代次在 scheduler 路径丢值，恢复幂等失去依据 | 统一类型或 resolver 接受 string |

---

## 4. 建议项（25）

| 编号 | 现象 / 证据 | 建议 |
|---|---|---|
| SUG-1（I-14 残留） | 三处 `timingSafeEqual` 已落地；但 `audit.service.ts:80-84` 把 `''` 当 undefined 跳过，写入仍存原始 actor/status | 写入侧归一空串/null；查询侧统一缺失与空串口径；缺失/错误 token 统一 401 |
| SUG-2 | `LocalFourLibMemoryPort` 无 userId 时写 platform 层（`gateway/fourlib-ports.ts:43-47`），且该类未被工厂装配（死代码） | 无 principal 时拒绝或落匿名隔离区；类注释标"仅单测" |
| SUG-3 | `renderTemplate` 接受裸 `Record<string,string>`，可绕过 `resolveParams`（`render.ts:28-36`） | 公开入口只收 `Map<string,ResolvedParam>` |
| SUG-4 | `gatewayWarnings` 恒为空数组（`config.loader.ts:291,456`），未接后端启动无 WARN；`mem0.apiKeyRef` 未解析 | 未配置后端输出醒目 WARN；凭据引用纳入同批收口 |
| SUG-5 | 内存 provider `list()` 全表扫描后内存过滤（`memory-provider.ts:57-65`） | PG provider 必须带 `WHERE` 谓词，禁止照搬全表模式 |
| SUG-6 | 四库 35 例全绿但断言只在内存/桩上：隔离用例自写自读、DDL 仅 `toContain` 字符串、召回 stub 与 ctx 同主体（`isolation.test.ts:15-69`、`validation.test.ts:41-49`、`mnemon.test.ts:66-76`） | 补反向越权/SQL 约束/召回复核/远端契约四类用例 |
| SUG-7 | restore 是增量叠加：清单外文件不回删（`workspace-archive.service.ts:277-289`；探测 C-5 `stale.txt` 残留） | 文档写明"叠加写、不回删"；若要时点一致则先对齐清理 |
| SUG-8 | zstd 解压不校验帧尾完整性，载荷尾部追加 1 字节被忽略（`workspace-archive.service.ts:278`） | 解压后校验剩余字节 |
| SUG-9 | extract 不按清单 `files[].size` 校验条目长度（`:280-288`） | 写入后比对 size，不符按损坏代回退 |
| SUG-10 | `restoreMaxAttempts`/`restoreRetryIntervalMs` 已加载但存档服务未消费（`config.loader.ts:344-349`） | 删除悬空键或标注归属（应属 sessionPod/门闩） |
| SUG-11 | 200MB 阈值边界未文档化：严格大于才降级（等于阈值 → full）、partial 只剥非 out 文件、out 内无二级阈值（`:83`，探测 C-2a/b/c） | 文档写明三条口径 |
| SUG-12 | 符号链接打包行为未验证：本机 `symlinkSync` EPERM，未在真机复现（`:261` `isFile()` 跳过非普通文件） | Linux 环境补"链接指向工作区外不得入包"用例 |
| SUG-13 | E2E「清空工作区后恢复」表述夸大：用例只覆盖写单文件（`minio-archive-store.e2e.test.ts:71-76`） | 改描述；如要证明清空语义就补真清空用例 |
| SUG-14 | 桥 `main.ts:10` 仍注入 `NOOP_ARCHIVE_HOOK`，`port.ts:32-42` restore 返回"未接线" | 上线前补 HTTP 调平台核心端点的 Hook |
| SUG-15 | endpoint 白名单精确 `includes`、无大小写/尾斜杠/scheme 归一（`fragment.ts:88`） | 配置侧 URL 归一后再比对并写明口径 |
| SUG-16 | `REPLACE_WITH_*` 类占位符不被 loader 识别（`config/test.yaml:37,43,46`） | loader 增占位串拒绝（非 local） |
| SUG-17 | 桥退出/强杀等待、清理退避、stderr 上限、版本探测超时为代码常量（`runner.ts`、`config.ts:36-43` 未暴露） | 纳入配置 |
| SUG-18 | 镜像烘焙死 env `DSH_CWD=/root`，桥不读（`deploy/engine/Dockerfile:25`） | 删除或改为有效配置项 |
| SUG-19 | 探针脚本默认调度器 token（`warmpool_scheduler_probe.py:36`） | 改必填 env |
| SUG-20 | 离线镜像 save/load 无脚本，仅文档命令（`docs/engine-image-v1.md:350`） | 补脚本并入发布清单 |
| SUG-21 | 门闩无超时死线：pending 永久阻塞至外部回写（`restore-latch.ts:26-53`） | 加 pending 最大时长，超时转 failed/告警 |
| SUG-22 | `promoteQueue` 绑定排队会话前不复核门闩（`pool-service.ts:245-258`） | 出队前补一次 `isPending` 检查 |
| SUG-23 | 畸形忙锁 `busy=true && busyUntil=null` 永不解锁（`:562`） | 缺 `busyUntil` 按兜底过期处理并记审计 |
| SUG-24 | 503 `POOL_EXHAUSTED` 在当前流程不可达（`:19-23,173`），队列满走 429；FIFO 在用户超限时被跳过（`:234-240`） | 明确保留还是删除 503；文档写明非严格 FIFO |
| SUG-25 | 满队第 N 请求与 `Promise.all` 并发分配无测试（`pool-service.test.ts` 无对应用例） | 补边界与并发不变量用例 |

---

## 5. 对执行方自述结论的核对表

判定：**①真实通过**（本团队自跑证据一致）｜**②证据不足**（只有 mock/桩件或执行方单方日志，未独立复核）｜**③不成立／表述夸大**（有反证）。

| # | 自述（原句·行号） | 判定 | 实测依据 |
|---|---|---|---|
| 1 | "5 包 247 passed / 1 环境门控 skip / 0 失败"；platform-core 163+1；bridge 18/18（L229/L232/L233） | **①** | 自跑：shared 25 + platform-core 163(+1 skip) + scheduler 39 + engine-bridge 18 + desktop 2 = **247 pass/1 skip**（`.tmp\review-f\logs\*.txt`） |
| 2 | "Node 22 与 Node 24 双运行时均 163 pass + 1 skip"（L24/L232） | **①** | Node 24.11.0 与 Node 22.23.2 各跑一次，均 27 文件 163 pass/1 skip（`g1-platform-core-node22.txt`、`g1b-platform-core-nodep22real.txt`） |
| 3 | "lint `--max-warnings=0` exit 0；`tsc -p tsconfig.build.json` BUILD_EXIT=0"（L236） | **①** | 5 包节点逐一跑：lint 与 build 全部 exit 0（`g2-<pkg>-lint.txt`/`g2-<pkg>-build.txt`） |
| 4 | "facade Bearer 与调度器 token 已落地，非 local 空值拒绝启动"（L280） | **①部分** | 门面矩阵：缺头/空串/多空格/错 token/三段/Basic 全 401，正确与小写 bearer 200，local 空 apiKey 仍 401；调度器：非 local 空/纯空格拒启，无头/任意头/纯空格/错 token 全 401，正确 200。**但"平台鉴权闭环"不成立**（BLK-1 internal 零鉴权） |
| 5 | "`userId` 仍由客户端传入可伪造"（L280） | **①** | A10 伪造 `forged-u-123` → 201 且审计 actor 落库（`probe-1-platform.json:47-60,105-116`） |
| 6 | "适配器 `X-Adapter-Token` 当前未设"（L280） | **②** | 代码侧未见入站 token 校验，方向一致；未连真机复核，不判 PASS |
| 7 | "审计 PG 生产化未做"（L280） | **①** | 代码侧审计池可空、降级 no-op；且降级静默丢失已实证（IMP-1） |
| 8 | "SSO 未实接"（L280） | **②** | facade 直收 Bearer、无 SSO 会话绑定；门户嵌套仓未读，未端到端复核 |
| 9 | "四库只完成可达性核查，未完成任何真实联调，不计 PASS"（L13/L21） | **①** | 全仓 grep：fourlib/gateway 无 SQL/Mongo 访问、无远端适配器、`app.module.ts` 未装配网关 |
| 10 | "跨作用域 platform/assistant/user/project 合并——网关侧 fourlib 内存实现已具备"（L176） | **②** | 内存合并 35 例实测通过，但"已具备"仅指 service/内存层：数据层无约束（IMP-5）、归属校验缺失（BLK-4），不构成隔离 PASS |
| 11 | 提交 `628eb10` 落地"M2.3 MCP 令牌"（L245） | **③** | 骨架在但未接任何控制器/模块（IMP-18），且 BLK-8 与 IMP-14~16 缺口；只能称"骨架落地" |
| 12 | M2.4 prestep 注入与 patch 合成（契约 §7） | **①与文档一致** | 桥只有静态 `patchPath` 作为单个 `--patch`（`runner.ts:279-280`），无 base+片段+tokenRef 合成器——契约 §7 自标"未实现"，代码确实未实现；但 `envAllowlist` 缺失属契约偏离（IMP-17） |
| 13 | M2.5 参数外置 / 零硬编码 | **①部分** | 无真实内网地址/凭据入库（`192.168.11.x` 产品代码 0 命中）；但 env allowlist、`patch.yml` 外部地址、裸 `Number()` 校验、`local.env` 入库四项未闭环 |
| 14 | "MinIO 自建后端 + 零依赖 SigV4 + archive/restore/artifact E2E 已验证"；Node22 1 passed(146ms)、Node24 1 passed(62ms)（L20/L123-126） | **①** | 自建桶 `review-c-archive` 复跑 Node24 e2e **1 passed 63ms**；真机链路 归档→列代→恢复→篡改拦截→404 null 全通过（`vm-e2e-review-c.txt`、`vm-probe-minio2.txt`） |
| 15 | "清空工作区后恢复，文件字节与归档前一致"（L126） | **③** | 用例只把已知文件覆盖写为 `stale-content`，未清空目录；清单外 `stale.txt` 恢复后残留（`probe-c-run3.txt [C-5b]`） |
| 16 | "唯一 skip：`minio-archive-store.e2e.test.ts`"（L235） | **①** | 全仓 grep `skipIf/describe.skip/it.skip` 仅此一处（`:16`），无门控环境时实跑 1 skipped |
| 17 | 证据 B"标记随 Pod 销毁丢失，重建后不存在、无自动 restore"（L76/L92） | **②** | 只读复核一致：emptyDir 卷双份在位、暖池 Pod `/workspace` 为空、8 Pod 扫描无 FOUND；删 Pod 重建原始动作未重跑（写边界） |
| 18 | "段 2 暖池复测 10/10 项已验证 PASS"（L13/L19） | **②** | 仅稳态可复核（8/8、空队列、healthz ready8/max8、MinIO 200、DiskPressure False）；分配/粘滞/强杀迁移/draining/TTL/证据 B 需变更性动作，未复跑，集群留存记录亦无独立佐证 |
| 19 | 稳态快照（暖池 8/8、调度器 1/1、容器 Node v24.22.3、`/healthz` 200、`/v1/status` 空、25G/82%、DiskPressure False、MinIO 9000 健康）（L15） | **①** | 真机只读探测逐项一致（`vm-probe.log §[1]-[6][8]`、`vm-probe2.log §[A][F]`） |
| 20 | "调度器 Node24 amd64 构建 → 导入 containerd → 上线 → allocate/release 回归，全部通过"（L22） | **①部分** | 稳态部分真实：containerd 有 `node24-v1`、Pod 1/1、Node v24.22.3、审计见 `node24-rollout-check` allocate/release 各一条；构建/导入过程与回归明细未独立复核 |
| 21 | arm64"仅完成构建与 manifest 架构证明，未导入 containerd、未在 x86 运行"（L23/L189） | **①** | docker daemon `node24-arm64-v1` inspect `arch=arm64`；containerd 无 arm64 记录；构建日志无 `docker run`/`uname`（`vm-probe.log §[9][10]`） |
| 22 | "线上引擎镜像未含本段新桥/存档/MinIO 适配代码；emptyDir 为集群侧增量；清单仍占位、未 apply"（L278） | **①** | 暖池镜像 `dsh-engine:phase1-v1`；`warmpool-deployment.yaml:37` 仍 `warmpool-placeholder:phase1-v1` |
| 23 | "未做容器内调度器全量启动冒烟"（L218） | **①** | 自述未做，评审亦未补；与 loader 守卫行为一致，口径诚实 |
| 24 | "`secretRef` 未接密钥管理，工厂仍直注 AK/SK"（L146/L275） | **①但暴露缺口** | 属实；但守卫把 secretRef-only 视为凭据齐备（IMP-10），"守卫通过、运行裸奔" |
| 25 | "离线打包：`dsh/minio:local`；生产物理隔离环境需另行导出镜像与二进制归档"（L150/L262） | **①** | 仓库无 save/load 脚本（IMP-22），报告未声称已固化 |
| 26 | "客户端 6 例、Store 8 例、配置 4 例"（L116） | **③口径不明** | 客户端 6、Store 8 属实；`config.loader.test.ts` 中 archive 相关 it 块约 9 个，"4 例"计数口径不明 |

**汇总**：26 条里 **①真实通过/部分通过 18 条、②证据不足 5 条、③不成立或口径不实 3 条**（②的是第 6、8、10、17、18 条；③的是第 11、15、26 条）。**"247 例全绿 + 双运行时 + lint/build"四项数字全部可复现（我给到 ①），问题不在测试数量，而在这些测试覆盖的是 mock 与内存实现**——被判②③的 8 条里，没有一条曾被真实数据层、真实断连或真实删除失败验证过。

---

## 6. 与 `CodeReview-Phase1.md` 的对照（20 项"重要"）

| Phase1 | 摘要 | Phase 2 状态 | 本轮证据 |
|---|---|---|---|
| I-1 | 会话 env 可覆盖凭据/路径 | **未修/复发 → 重要** | `runner.ts:108,314` 全量合并；实测覆盖 `DOUBAO_API_KEY`/`PATH`（IMP-17） |
| I-2 | cwd 越界白名单 | **已关闭，无回归** | `runner.ts:250-258` 前缀校验 + 4 组越界用例（`bridge.test.ts:206-217`） |
| I-3 | 同会话并发 turn 互踩 | **未修 → 升级阻断** | 实测两个子进程 pid 9492/27372（BLK-9） |
| I-4 | 空 token 放行/占位值/非定时比较 | **部分修 → 重要** | 空 fail-closed + `timingSafeEqual` + `secretKeyRef optional:false` 实测通过；占位密钥不识别（IMP-4） |
| I-5 | limits 漂移不收敛、PUT 全量替换 | **未修 → 重要** | `pool-service.ts:484-488`、`rest-client.ts:205`（IMP-26） |
| I-6 | 探活重建强杀忙会话 | **未修 → 重要** | `pool-service.ts:532-553` 无 busy 检查（IMP-23）；归属双守卫在位（别线 Pod 实测未被纳入） |
| I-7 | 镜像 node:22 + `ENV DSH_ENV=test` | **未修 → 重要** | `deploy/scheduler/Dockerfile:3,17`；真机 node24 靠 build-arg（IMP-25） |
| I-8 | 脚本默认口令/askpass/HostKey/参数注入 | **部分修 → 重要** | 口令已必填 env；askpass 权限、`AutoAddPolicy`、空格拼接仍在（IMP-28） |
| I-9 | 暖池无卷、重建即丢 | **代码已修；真机证据未独立复核** | emptyDir 双份在位 + 真机挂载为空 |
| I-10 | open 失败不回滚 release | **未修 → 升级阻断** | 实测 release 0 次（BLK-10） |
| I-11 | facade/internal 零鉴权、userId 可伪造 | **部分修，未闭环 → 阻断** | facade Bearer 实测通过；internal 三端点 201 无令牌、`body.user` 伪造落库（BLK-1/BLK-2） |
| I-12 | 未订阅 close/aborted | **部分修 → 阻断** | 订阅骨架在，端到端 signal 未置位、审计记成功（BLK-3） |
| I-13 | 审计降级事件全丢仍报 accepted | **未修 → 重要** | 实测 201 `{"accepted":2}`（IMP-1） |
| I-14 | 时序侧信道、空值语义 | **已修（侧信道）；空值归一残留 → 建议** | 三处 `timingSafeEqual`；`audit.service.ts:80-84` 空串当 undefined（SUG-1） |
| I-15 | 配置 NaN/负数 | **部分未修 → 重要** | 裸 `Number()` 四处（IMP-19） |
| I-16 | `local.env` 未加载 | **未修 → 重要** | 无 dotenv；且该文件被 git 跟踪（IMP-21） |
| I-17 | open 无 catch、in-band error 记 success | **未修 → 重要** | 实测无 `session.open` failure（IMP-2） |
| I-18 | SSE 重复 stop/error 后 finish/无背压 | **部分修 → 重要** | 重复 stop 实测（IMP-3） |
| I-19 | 429 未校验 code、release 非 2xx | **部分修 → 重要** | code 校验与抛出已加；未知 code 仍归 QUEUE_FULL、无用例（IMP-30） |
| I-20 | bridge-events 三处有损 | **未修 → 重要** | `bridge-events.ts:161-171,113-131,60-68`（IMP-29） |

**统计**：20 项中**完全闭环 2 项**（I-2、I-14 的侧信道部分）、**部分修 7 项**（I-4、I-8、I-9、I-11、I-12、I-18、I-19）、**未修 11 项**（I-1、I-3、I-5、I-6、I-7、I-10、I-13、I-15、I-16、I-17、I-20）。其中 I-3、I-10、I-11、I-12 **四条在 Phase 2 被实证升级为阻断**（Phase 1 判"重要"是因为当时没有可复现反例，本轮补了探针）。

**新增面（Phase 1 未覆盖）**：BLK-4/5（四库跨作用域读）、BLK-6/7（存档回滚与 prune 墓碑）、BLK-8（片段重放）、IMP-5/6/7/8（数据层隔离与归属模型）、IMP-14/15/16（令牌签发与吊销联动）、IMP-18（MCP 未接线）、IMP-22（文档口径）。这些是段 1/段 2 新代码带进来的，不属复发。

---

## 7. 基线复跑结果（自跑，不引用执行方数字）

### 7.1 环境

| 项 | 值 |
|---|---|
| 提交 | `cacd6a043a6f…`（评审期 HEAD 前进到 `a2fb15cad39b…`，5 包 src 零差异，已核 `git diff --stat`） |
| 便携 Node 24 | `D:\DoubaoRepo\tools\node-v24.11.0-win-x64\node.exe` → **v24.11.0** |
| 系统 Node 22 | 沙箱运行时内置（`…\sandbox_runtime\bases\fa694f…\node\node.exe`）→ **v22.23.2** |
| pnpm | 9.15.9 |
| 临时目录 | `D:\DoubaoRepo\DSH产品化重构\.tmp\review-f\{tmp,tmp22,tmp22b}`（避免受限环境 `EPERM mkdir`） |

### 7.2 逐包结果（Node 24.11.0）

| 包 | Test Files | Tests | 用时 |
|---|---|---|---|
| `@dsh/shared` | 3 passed | **25 passed** | 3.3s |
| `@dsh/platform-core` | 27 passed / 1 skipped | **163 passed + 1 skipped（164）** | 14.0s |
| `@dsh/scheduler` | 6 passed | **39 passed** | 3.9s |
| `@dsh/engine-bridge` | 2 passed | **18 passed** | 5.9s |
| `@dsh/desktop` | 1 passed | **2 passed** | 4.0s |
| **合计** | **39 passed / 1 skipped** | **247 passed / 1 skipped / 0 failed** | — |

- 唯一 skip 定位：`packages/platform-core/src/archive/minio-archive-store.e2e.test.ts:16`（`skipIf` 无 MinIO 环境时跳过）；门控环境下实跑 1 skipped（`.tmp\review-c\logs\e2e-gate-skip.txt`）。
- engine-bridge 日志里出现的 `FAIL:` 行是测试名文本中的 `PURGE_FAILED` 命中 stderr 输出，不是失败；该包 18/18 passed。
- `engine-bridge` 的 purge 用例在本机便携 Node 下出现「目录删除后仍存在」：属 Windows 受限环境的删除类 syscall 被拦，用例本身对 204/500 双口径兼容，**不计代码缺陷**。

### 7.3 质量门与双运行时（本轮补跑，覆盖此前所有评审记的"证据不足"）

| 项 | 命令 | 结果 |
|---|---|---|
| Node 22 双运行时 | `& <node22> node_modules\vitest\vitest.mjs run`（cwd=`packages\platform-core`） | **163 passed / 1 skipped**，exit 0 |
| lint（5 包） | 各包 `pnpm lint`（`eslint src --max-warnings=0`） | 5/5 **exit 0** |
| build（5 包） | 各包 `pnpm build`（`tsc -p tsconfig.build.json`） | 5/5 **exit 0** |

### 7.4 命令与日志（可复现）

```powershell
# 5 包基线（Node 24）
$env:PATH = 'D:\DoubaoRepo\tools\node-v24.11.0-win-x64;' + $env:PATH
$env:TMP   = 'D:\DoubaoRepo\DSH产品化重构\.tmp\review-f\tmp'; $env:TEMP = $env:TMP
& pwsh -NoProfile -ExecutionPolicy Bypass -File 'D:\DoubaoRepo\DSH产品化重构\.tmp\review-f\run-baseline.ps1'

# Node 22 + lint + build
& pwsh -NoProfile -ExecutionPolicy Bypass -File 'D:\DoubaoRepo\DSH产品化重构\.tmp\review-f\run-gates.ps1'
```

- 逐包日志：`D:\DoubaoRepo\DSH产品化重构\.tmp\review-f\logs\{shared,platform-core,scheduler,engine-bridge,desktop}.txt`
- 环境快照：`…\.tmp\review-f\logs\00-env.txt`
- Node22：`…\g1-platform-core-node22.txt`（首次误用便携 Node，作废）、`…\g1b-platform-core-nodep22real.txt`（真实 Node 22.23.2）
- lint/build：`…\.tmp\review-f\logs\g2-<pkg>-{lint,build}.txt`
- 各评审线自跑子集：B 四库+网关 10 文件 35 例；C 存档 5 文件 27 例 + 桥 hook 5 例 + 真机 e2e 1 例；D MCP 5 文件 18 例；A 真实 HTTP/裸 Node 探针 7 组。日志分别在 `.tmp\review-{b,c,d,a}\logs\`。

### 7.5 未验证项（含原因）

| 项 | 原因 |
|---|---|
| 暖池 10/10 变更性场景（分配/粘滞/强杀迁移/draining/TTL/证据 B 删除重建） | 只读边界不删改集群资源；集群留存记录无第二方佐证 |
| 真实引擎桥断连下的进程取消 | 未连真机起会话；本地信号链根因未在 Nest/Express 5 层定位（BLK-3 已如实标注） |
| 适配器 `X-Adapter-Token`、SSO 对接 | 涉及 `packages/portal/librechat` 与集群，按边界未做 |
| 四库真实 PG 隔离（跨作用域 SQL 约束） | 仓库无 PG provider/迁移入口；VM 宿主无 postgres，集群内 zs-db 属别项目未触碰 |
| MinIO DELETE 5xx 真机复现 | 真机 MinIO 未造出 5xx，改用内存假传输注入（BLK-7 已实证逻辑） |
| 并发 restore/archive 竞态、符号链接打包 | 未压测；本机 `symlinkSync` EPERM |
| 审计 DDL（eventId 唯一约束/幂等） | 未复核迁移与库表 |

---

## 附：评审段原始报告（可直接查阅）

| 段 | 文件 |
|---|---|
| A 鉴权与断连 | `C:\Users\MR\AppData\Local\Doubao\User Data\Profile 3\.doubao\agent_mode\workspace\.sessions\38455585087502082\agents\o_000VjYXjgna\phase2-review\sections\A-sec-auth.md` |
| B 四库作用域 | `…\sections\B-fourlib.md` |
| C 存档与恢复 | `…\sections\C-archive.md` |
| D 令牌与契约 | `…\sections\D-mcp-contract.md` |
| E 调度器与真机 | `…\sections\E-scheduler-vm.md` |
| E2 harness 四条 | `…\sections\E2-harness.md` |
