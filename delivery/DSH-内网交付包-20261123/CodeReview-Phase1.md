# DSH-agent v2 Phase 1 独立代码评审报告

- 评审日期：2026-11-23
- 评审性质：**独立只读评审**。两名评审员均未参与 Phase 1 实现，未改任何源码、配置、文档，未执行 `git init` / `commit` / `push`。
- 评审对象：Phase 1 已交付的代码与文档基线（仓库根 `D:\DoubaoRepo\DSH产品化重构`）。
- 独立性说明：评审线为新建的独立子智能体，与四条实现线（LibreChat 环境线、引擎适配器线、引擎镜像线、暖池调度线）无复用关系，用于避免自证。

---

## 一、评审范围与实跑结果

### 1.1 分工与范围

| 评审线 | 范围 | 明细落盘 |
|---|---|---|
| 评审 A：引擎桥与调度器 | `packages/engine-bridge`、`packages/scheduler`；对应 `scripts/k8s/warmpool_scheduler_*`、`deploy/scheduler/*`、`deploy/engine/Dockerfile` 一致性 | `_probe/phase1/review/engine-scheduler.md` |
| 评审 B：平台核心与契约 | `packages/platform-core`、`packages/shared`；`scripts/`、`deploy/`、`docs/` 与实现一致性；安全与凭据 | `_probe/phase1/review/platform-contract.md`（含只读探针 `probe-close.js`、`probe-config.js`） |

**不纳入范围**：`packages/dsh-plugin-agent-memory` 为另一条并行线 WIP（lint 20 错、test 7 失败/47 通过），按要求不纳入基线、未读未改、未运行其校验。因此**全仓递归校验（`pnpm -r lint/test/build`）被该 WIP 包阻断**，本轮只按边界 5 包分别校验，未做全仓递归。

### 1.2 实跑结果（边界 5 包，99 例基线）

均在各包目录执行 `pnpm -F <pkg> lint / test / build`：

| 包 | lint | test | build | 与基线 |
|---|---|---|---|---|
| `@dsh/platform-core` | 通过，0 warning | **46 passed**（config 14 + audit.controller 5 + adapter 12 + audit.service 4 + resolver 11） | tsc 通过 | 一致（46） |
| `@dsh/scheduler` | 通过，0 warning | **21 passed**（pool-service 16 + http 1 + loader 4） | tsc 通过 | 一致（21） |
| `@dsh/shared` | 通过，0 warning | **23 passed**（bridge-events 11 + openai 7 + mock-adapter 5） | tsc 通过 | 一致（23） |
| `@dsh/engine-bridge` | 通过，0 warning | **7 passed**（healthz 版本、完整流、`--session-id` 续接、crash、hang 超时、DELETE 204、400/404） | tsc 通过 | 一致（7） |
| `@dsh/desktop` | 通过，0 warning | **2 passed**（window-options） | tsc 通过 | 一致（2） |

**结论：5 包 99 例全部对齐基线，6 组质量门（lint/test/build）全绿，无 flaky、无 skip。**

环境说明（不计缺陷）：评审机本地 Node 为 v22.23.2，对根 `engines: ">=24 <25"` 报 `EBADENGINE` WARN，仅告警不阻塞；Node 24 为既定基线（`docs/node-baseline-decision.md`），本条按已知事实处理。但由此暴露的**调度器镜像仍用 Node 22**属实现偏差，见 I-7。

### 1.3 评审方法与局限

- 方法：逐包通读源码 + 契约文档交叉核对；只读探针复现两处关键缺陷（close 路径、env 覆盖）；实跑质量门。
- 局限：未连接测试 VM / 生产环境，未做在线并发压测与故障注入。并发/竞态类结论（I-3、S6、S8、S13）基于源码同步-异步交错分析，建议 Phase 2 补在线压测复核。

### 1.4 分级计数（合并去重后）

| 级别 | 数量 | 说明 |
|---|---|---|
| **阻断** | **2** | 均在 `platform-core` 主链路，功能/安全契约级缺陷 |
| **重要** | **20** | 桥 3、调度器 5（含 1 条已知事实）、平台 11、脚本 1 |
| **建议** | **33** | 桥 7、调度器 11、平台 12、shared/镜像/文档 3 |

> 计数口径：两条评审线的“脚本明文口令”重复项（S5 ≡ 重要-12）合并为 I-8；“镜像 Node 22”在 I-7 记重要，B 线建议-2 只保留 digest 锁定部分。原始计数 2/21/33 与 0/9/18 + 2/12/15 可逐项追溯。

---

## 二、三级问题清单

### 2.1 阻断（2）——Phase 2 开工前必须修

#### [阻断-1] `closeSession` 的 DELETE 路径未替换 `:id`，真实桥必然 404 → 桥侧会话与进程按次泄漏

- **位置**：`packages/platform-core/src/engine/dsh-bridge.adapter.ts:142`（对照 stream 正确注入 id 的写法 `:187`；URL 拼接 helper `:70-73`）。
- **触发条件**：dsh-bridge 模式下任意会话关闭——facade 每请求结束关闭（`facade.controller.ts:63`）、内部 `DELETE /internal/sessions/:id`（`session.controller.ts:26`）、重复 close 幂等路径。
- **后果**：
  1. 请求实际打到字面路径 `DELETE {engineUrl}/v1/sessions/:id`；真实桥路由正则 `^/v1/sessions/([A-Za-z0-9._-]+)$` 不接受冒号（`packages/engine-bridge/src/http-server.ts:143`），返回 404。
  2. 适配器 `:143-146` 把 404 归为 `ENGINE_UNAVAILABLE` 吞掉，`finally` 清本地登记；桥侧 `runner.closeSession()`（`runner.ts:125-133`）从未执行，`sessions` 登记与活动 turn 子进程不回收，按会话累积内存/进程泄漏。
  3. scheduler 模式下暖池实例虽 `:152-155` release，桥内进程/登记仍挂，契约 `docs/phase1-interfaces.md §1`「DELETE 回收桥内进程（磁盘会话保留）」未达成。
  4. 句柄中已存 `bridgeSessionId`（注册表 `:28-31`、`:123`），close 却既未替换占位符也未传它。
- **修法建议**：close 复用 stream 的 id 注入：`requestJson(entry.engineUrl, 'DELETE', paths.closeSession, undefined, entry.bridgeSessionId)`；`requestJson` / `url()` 补 id 形参；桥 404 按幂等放行，其余 4xx/5xx 上抛并记审计 failure。
- **证据/复现**：`probe-close.js` 对本地假桥起会话后 close，记录到 `DELETE /v1/sessions/:id`（字面占位符未替换）。
- **测试缺口**：单测 `dsh-bridge.adapter.test.ts:162-171` 只断言 DELETE 次数=1，未断言 path 与 id；fake-bridge 正则 `([^/]+)`（`test-helpers/fake-bridge.ts:50`）接受冒号，把 bug 掩盖成 204，与真实桥行为不一致。

#### [阻断-2] 生产 audit 鉴权可被静默关闭：camelCase 环境变量覆盖失效 + 空 token 短路放行

- **位置**：`packages/platform-core/src/config/config.loader.ts:81-96`（env 段名统一 `.toLowerCase()`）、`:215-216`；`config/base.yaml:97,99`（`ingestToken: ""` / `adminToken: ""`）；`config/prod.yaml` 未覆盖 audit 段；`packages/platform-core/src/audit/audit.controller.ts:25`、`:57`（空 token 短路跳过鉴权）。
- **触发条件**：生产不把凭据写进跟踪 yaml（规范如此），期望以 `DSH__AUDIT__INGESTTOKEN` / `DSH__AUDIT__ADMINTOKEN` 注入 Secret；env 段名被转小写得到 `ingesttoken` / `admintoken`，与 yaml 键 `ingestToken` / `adminToken` 不匹配，覆盖被静默丢弃；`validate` 读到空串，控制器 `this.audit.ingestToken &&` 短路 → ingest 与 admin 查询端点无鉴权。
- **后果**：生产审计写入可被任意伪造、审计记录可被任意读取，与 `docs/phase1-interfaces.md §5` / `docs/engine-adapter-phase1.md §5.4`「X-Audit-Token / X-Admin-Token 鉴权」不符。同款键还有 `schedulerToken`（`config.loader.ts:178`）、`facade.basePath`（`:192`），覆盖同样失效。
- **修法建议**：① 覆盖层按键名大小写不敏感匹配（camelCase ↔ env 段），或显式映射 `DSH__AUDIT__INGEST_TOKEN → ingestToken`；② prod 启动守卫：双 token 为空即拒绝启动（或显式 `allowNoAuth=true` + 醒目告警）；③ token 比较改常量时间（见 I-14）。
- **证据/复现**：`probe-config.js` 注入 `DSH__AUDIT__ADMINTOKEN=env-admin`、`DSH__AUDIT__INGESTTOKEN=env-ingest`，输出 `audit.adminToken === ""`、`audit.ingestToken === ""`，并派生无人读取的小写兄弟键。
- **测试缺口**：`audit.controller.test.ts:36,57` 只覆盖「错误 token → 401」，未覆盖「配置空 token 放行」与「env 注入生效」；缺 prod 空 token 启动守卫用例。

### 2.2 重要（20）

> 编号前缀：B=engine-bridge，S=scheduler，P=platform-core，X=跨包/脚本/清单。每条含位置、触发、后果、修法。

| ID | 位置 | 触发条件 | 后果 | 修法建议 |
|---|---|---|---|---|
| I-1 (B1) | `engine-bridge/src/runner.ts:180`（`{ ...process.env, ...record.env }`）；入口 `:85`；`http-server.ts:85` | 请求 `env` 携带任意键 | 会话 env 覆盖 `DOUBAO_API_KEY` / `PATH` / `HOME` / `DSH_PATCH_PATH`，隔离边界被打开 | env 改白名单合并；敏感键（`*_KEY`/`*_TOKEN`/`PATH`/`HOME`/`DSH_*`）拒绝覆盖并记审计 |
| I-2 (B2) | `engine-bridge/src/runner.ts:84`；`http-server.ts:84`；默认值 `config.ts:5,39` | 请求 cwd 指向任意绝对路径（`/etc`、`/root/.dsh`、他会话目录） | 子进程 cwd 可任意，tool-fs/bash 相对根漂移，越权读写面；无任何收口钩子 | 允许根白名单（当前 `/root`，Phase 2 切 `/workspace`）；`path.resolve` 后前缀校验；非法 400 `INVALID_CWD` |
| I-3 (B3) | `engine-bridge/src/runner.ts:36`（`active` Map）、`:164-205`（startTurn）、`:35`（sessions） | 同会话在途 turn 未结束再次 POST；或短时间大量建会话 | ①同会话多 dsh 进程并发写同一 `session.v4.jsonl.zstd` + projcache，会话损坏风险；②子进程/记录/定时器无上限，可耗尽 Pod 资源 | 每会话单飞（在途时 409/排队）；全局 turn/session 上限配置化；登记表容量与老化 |
| I-4 (S1) | `scheduler/src/http/server.ts:72-75`；`config/loader.ts:139,166-181`；`deploy/scheduler/05-scheduler.yaml:37-41`；`03-secret.yaml:12` | ①Secret 未注入 → token `''`，空头 `'' === ''` 通过；②占位值 `REPLACE_AT_DEPLOY_TIME` 未替换；③非常量时间比较 | 未授权即可 allocate/release/busy/status：占暖池、释放他人会话、读会话与审计 | 非 local 空 token 启动 fail-fast；`crypto.timingSafeEqual` + 空头一律 401；`secretKeyRef` 标 `optional:false`；token 轮换文档 |
| I-5 (S2) | `scheduler/src/pool/pool-service.ts:396-400`（specDiff）；`k8s/rest-client.ts:195-203`（PUT） | ①limits 变更或现场漂移；②线上存在 manifest 未声明字段 | limits 漂移不收敛，实例长期跑错限额；PUT 全量替换抹掉现场字段（注解、imagePullSecrets、SA、拓扑、tolerations），无回读校验 | specDiff 纳入 limits；改 patch 局部更新；apply 后回读校验 |
| I-6 (S3) | `scheduler/src/pool/pool-service.ts:419-448`（probeAll→deletePod）；对照忙锁豁免 `:457-462`（TTL）、`:336-337`（draining）、`:105`（粘滞） | 忙会话 Pod 经 `externalHost:nodePort` 回环探活连续 2 次失败（节点抖动/NetworkPolicy/回环不可达） | 探活重建直接删 Pod，强杀在途 turn；忙锁豁免未覆盖重建路径 | 重建前检查实例会话 `busy`，忙仅标 unhealthy；或忙实例提高阈值；或改 Pod IP 直探 |
| I-7 (S4) | `deploy/scheduler/Dockerfile:3`（`node:22-alpine`）、`:17`（`ENV DSH_ENV=test`）；`scripts/k8s/warmpool_scheduler_deploy.py:27` | 构建/离线交付调度器镜像 | ①运行时 Node 22 与统一 Node 24 基线不符，`@types/node ^22` 也未对齐；②镜像层固化 test overlay，生产漏注入 `DSH_ENV=prod` 即跑 test 配置 | `NODE_IMAGE` 默认 `node:24-alpine`；`DSH_ENV` 移到 Deployment 注入；prod 显式 overlay |
| I-8 (S5 ≡ 重要-12) | `scripts/k8s/warmpool_scheduler_lib.py:26`（`PWD=pp521`）、`:30-31`（askpass 755）、`:56`（`' '.join(args)`）；`scripts/engine/engine_lib.py:22-29,41,54-56`（`AutoAddPolicy`）；`warmpool_scheduler_deploy.py:25-27`；`warmpool_scheduler_probe.py:35-36` | 直接运行脚本（不设 env）；脚本带到非测试环境 | 测试 VM 口令/内网地址/镜像名随仓库分发；askpass 明文口令落 VM `$HOME` 且同机可读；HostKey 不校验有 MITM 风险；参数空格断词甚至注入额外 kubectl 参数 | 口令无默认值、缺省报错；known_hosts 严格校验；镜像/地址全 env 注入无仓库内默认生产值；askpass `chmod 700` 用完即清；exec 数组或 `shlex.quote` |
| I-9 (K1，已知事实) | `scheduler/src/k8s/manifests.ts`（Deployment 模板无 volumes/volumeMounts）；`deploy/scheduler/warmpool-deployment.yaml:30-49` | Pod 重建/驱逐/探活重建/滚动升级 | `/root/.dsh` 落容器可写层，磁盘会话随 Pod 丢失，续接依赖 Pod 存活；与 I-3 叠加进一步降低稳定性 | Phase 2 评估会话卷或会话状态外置（注意单实例单会话与卷粒度）。**按已知事实记重要，不算 Phase 1 阻断** |
| I-10 (重要-1) | `platform-core/src/engine/dsh-bridge.adapter.ts:108-122` | scheduler 模式 `resolve()` 成功分配后 `POST /v1/sessions` 失败（5xx/不可达/超时/4xx） | 异常上抛，本地未登记，也不回滚 `release()`，实例占坑到 TTL；文档 `engine-adapter-phase1.md §9.10` 已披露未修 | catch 中 best-effort `resolver.release(sessionId)`，记 `session.open` failure；release 失败降级日志 |
| I-11 (重要-2) | `platform-core/src/facade/facade.controller.ts:29,34`；`session/session.controller.ts:21,26,32`；对照 `portal/env.phase1.example:35-36`、`portal/librechat/librechat.yaml:25` | 任何能访问 3100 的调用方；门户带 apiKey 但平台不读 | facade 可被未授权起会话、消耗暖池；internal 与 facade 同进程同端口无第二道防护；模板制造“已有校验”错觉 | 增加 `facade.apiKey` 校验 `Authorization: Bearer`；internal 加内部 token 或 NetworkPolicy；模板与实现对齐 |
| I-12 (重要-3) | `platform-core/src/facade/facade.controller.ts:35-64`（未订阅 `close/aborted`）；`engine/dsh-bridge.adapter.ts:158-247`（无外部 cancel）；对照桥 `engine-bridge/src/http-server.ts:134-139` | 客户端 SSE 中途断连 | 引擎 turn 跑满 `idleTimeoutMs`（默认 120s），忙锁不释放、暖池占坑；高并发断连可逐步占满暖池 | 订阅 `req.on('close'/'aborted')` → `AbortController` 透传；finally `reader.cancel()`；断连作为 error 出站 |
| I-13 (重要-4) | `platform-core/src/audit/audit.service.ts:41-66`（record catch 仅 warn）、`:68-73`（逐条 await）；`audit/migrations/001_audit_events.sql:5-18`（无 eventId/唯一约束） | PG 不可用、单条违反约束、批量中途失败；上游重放 | PG 降级期事件全丢但响应仍 `{accepted:n}`；部分成功不可观测；重放产生重复行；无死信/重试 | 批量单事务或返回 `accepted/failed`；加 eventId 幂等；降级显式标注；文档写明 `accepted ≠ persisted` |
| I-14 (重要-5) | `platform-core/src/audit/audit.controller.ts:25,57` | 可观测耗时差异场景逐字节猜解 | 时序侧信道；空值/undefined 与空串语义未归一 | `crypto.timingSafeEqual`（长度对齐、Buffer 化）；缺失与错误统一 401 |
| I-15 (重要-6) | `platform-core/src/config/config.loader.ts:179-213` | `timeoutMs:"abc"`、`idleTimeoutMs:-1`、`poolMax:0`、`enabled:"false"`、dsh-bridge 缺 `baseUrl`、`contextLength` 非数字 | NaN 进 setTimeout 立即触发；负容量/超时静默生效；字符串 `"false"` 判真；缺地址到 fetch 才报错 | 数值 integer+范围校验；布尔仅 boolean 或 `true/false`；按 adapter 交叉校验必填 URL；`contextLength` 数字校验 |
| I-16 (重要-7) | `platform-core/src/config/config.loader.ts:113-131`（无 dotenv）；`config/local.env:1-9`；`config/config.module.ts:21` | 按注释期望 `local.env` 自动生效 | 文件是死文件；`DSH__SERVER__PORT` 需 shell 先 source；`basePath` 即便进进程环境也映射不到（同阻断-2） | 显式解析 `config/<env>.local.env`（不覆盖已有 env），或删文件并文档写明“env 只能进程注入” |
| I-17 (重要-8) | `platform-core/src/session/session.service.ts:44-54`（open 无 catch）；`:71-86`（仅迭代抛错记 failure） | open 抛错；turn 中出站 `error` 事件但流正常结束 | 失败会话审计不可见；in-band 错误记 `success`，排障与合规统计失真 | open catch 记 `session.open` failure；迭代识别 `type:'error'` 落 failure 并记 code/message |
| I-18 (重要-9) | `shared/src/facade/openai.ts:171`（无条件 `emit({},'stop')`）、`:173-189`、`:217-233`、`:156`（心跳 write 无 catch）、`:148`（write 返回值未检查） | ①in-band error 后流继续走完；②done 已带 `finish_reason=tool_calls`；③断连后仍 write | error 后仍出 stop finish（消费方误判成功）；finish_reason 重复，偏离 OpenAI 规范；断连 write 可能 EPIPE；无背压处理 | 加 `errored/finished` 标志，error 后不再发 finish/正文；正常结束不重复 stop；write 包 try/catch 并响应背压 |
| I-19 (重要-10) | `platform-core/src/engine/resolver.ts:93-104`（429 未校验 `error.code`）、`:126-138`（release 非 2xx 抛） | 调度器 429 但 code 非 `POOL_QUEUE_FULL`；release 5xx/网络错误 | 错误码归因失真（契约要求按 code 映射）；release 异常上抛无重试/明细 | 429 解析 body 仅 code 匹配时映射 `POOL_QUEUE_FULL`，否则 `ENGINE_UNAVAILABLE`；写明 release 不重试边界 |
| I-20 (重要-11) | `shared/src/engine/bridge-events.ts:69-71`（丢弃原生 final reason）、`:33-44`（`undefined→''` 仍出 delta）、`:54-61`（usage 未保留 cacheRead） | final 带 `length/error/cancelled`；thinking/text 缺 `text`；上报缓存 token | 截断/取消/错误被归一为 `stop`；空 delta 污染正文计数；usage 少字段 | 映射原生 reason；空文本跳过 delta；usage 补可选缓存字段 |

### 2.3 建议（33）

| ID | 位置 | 问题 → 修法 |
|---|---|---|
| B4 | `engine-bridge/src/http-server.ts:53-157` | 桥 8100 除 healthz 外零鉴权 → 文档写明“信任集群内网”，配 NetworkPolicy，预留可选 token 头 |
| B5 | `engine-bridge/src/runner.ts:125-133`、`http-server.ts:113-129` | DELETE 与在途 turn 并发时 sink 不收尾，连接挂到超时 → `ActiveTurn` 持 sink，close 时 `endWithError(SESSION_CLOSED)` |
| B6 | `runner.ts:254-255`；`http-server.ts:115-128`；`main.ts:5-25` | stdin/res 无 `'error'` 监听、无全局异常兜底，EPIPE 可打掉进程 → 挂 error 监听、写前查 `destroyed`、补 `uncaughtException` 日志 |
| B7 | `runner.ts:71-80` | `dsh --version` 超时只 resolve 不 kill，子进程残留 → 超时回调 `SIGKILL` |
| B8 | `runner.ts:35` | 会话登记表只增不减 → 空闲老化/容量上限回收最久未用 |
| B9 | `http-server.ts:85` | `body.env` 直接强转 string map，非字符串值行为不确定 → 遍历校验，非法 400 `INVALID_ENV` |
| B10 | `engine-bridge/src/config.ts:33,38` vs `docs/engine-image-v1.md:89` | 文档称 `DSH_BIN` 可含前缀参数，实现整体当可执行文件 → 按空白拆 argv 或改文档 |
| S6 | `scheduler/src/pool/pool-service.ts:98-160` | 单实例单会话靠“allocate 全同步、临界区无 await”隐式保证，无锁、无并发压测 → 临界区串行化（互斥/队列）或注释固化约束；补 `Promise.all` 并发分配用例 |
| S7 | `pool-service.ts:132-139`；`178-189`；`docs/scheduler-phase1.md:29` | 503 `POOL_EXHAUSTED` 不可达（enqueue 两分支都 429），与文档兜底语义不符 → 明确满队 429 / 无候选 503，或删分支改文档 |
| S8 | `pool-service.ts:192-224` | 队头用户超限被 `continue` 跳过后继续遍历，严格 FIFO 不成立 → 记录跳过轮次或用户分桶轮转，或文档声明非严格 FIFO |
| S9 | `scheduler/src/k8s/rest-client.ts:110,245-250,99-139` | CA 缺失即 `rejectUnauthorized:false`；Service 409 不容忍；无重试 → CA 缺失报错/开关；409 回读 nodePort；幂等请求有限退避重试 |
| S10 | `scheduler/src/store/state-store.ts:66-93,95-106` | 仅容错 JSON.parse，不校验结构；persist 无 fsync → 逐记录校验丢弃畸形并告警；写后 fsync 再 rename；补畸形恢复用例 |
| S11 | `scheduler/src/audit/audit-log.ts:38-41,23` | `appendFileSync` 在热路径同步落盘；文件无轮转无限增长 → 异步批量/日志库；按大小时间轮转；`/data` 纳入监控 |
| S12 | `pool-service.ts:98`（`_affinity`）；`http/server.ts:80-82` | `affinity` 静默忽略；sessionId/userId 无字符集长度校验 → 实现或 400 拒绝；正则+长度校验 |
| S13 | `pool-service.ts:289-302,419-448` | 对账/探活逐实例串行 await（探活 3s/个）→ 有界并发（限并发 `Promise.all`），失败快速短路 |
| S14 | `http/server.ts:96-106` | busy 缺省 true（语义宽松）；非法 ttl 静默回退；路径段 `decodeURIComponent` 异常落 500 → busy 缺省 400 或 false；ttl 非法 400；解码异常 400 |
| S15 | `pool-service.ts:305-315` | pod-gone 直接删会话记录，不迁移、不唤醒队列 → 标待迁移并 `promoteQueue`；审计区分 `pod-gone-detach` |
| S16 | `deploy/scheduler/warmpool-deployment.yaml:32` vs `02-config.yaml:25` | 快照镜像仍为占位，人工 apply 易回退 → 头部注明“由调度器 ensure，勿手工 apply”或同步引用 |
| P-建议1 | `scripts/engine/verify.py:165,217,263`；`deploy.py:200-201`；`build_image.py:89` | 错误吞噬与弱校验：`except JSONDecodeError: pass`、`kill -9 ... || true`、`curl rc==204` 恒假且未采状态码、f-string 漏 `f` → `curl -w '%{http_code}'` 断言、收窄 `|| true`、修 f-string |
| P-建议2 | `scripts/k8s/warmpool_scheduler_deploy.py:25-27`；`deploy/scheduler/02-config.yaml:25`；`config/base.yaml` 调度段 | 镜像全 tag 无 digest 锁定（Node22 见 I-7）→ 生产清单按 digest 锁定，tag/digest 一致性纳入发布校验 |
| P-建议3 | `shared/package.json:7-13`；`tsconfig.build.json` | `import` 条件挂 CJS 产物，未来 ESM 消费有解析陷阱 → 标 CJS-only 或出双产物，`exports` 与产物对齐 |
| P-建议4 | `shared/src/facade/openai.ts:220-227` vs `config.loader.ts:191-195`、`facade.controller.ts:58-61` | `annotateSuppressedTools` 文档称可选配置但平台未接线 → 补配置透传或删文档描述 |
| P-建议5 | `platform-core/src/health/health.controller.ts:18-22` | healthz 硬编码 `ok:true`，不聚合引擎健康 → 调适配器 `healthCheck()` 聚合 `ok/ready/detail` |
| P-建议6 | `audit/audit.service.ts:75-113` | admin 查询无租户/权限细分，分页无总页边界 → Phase 2 按作用域授权；补总页边界 |
| P-建议7 | `deploy/engine/patch.yml:14` | 外网 provider baseURL 硬编码进镜像，物理隔离生产需改镜像 → baseURL 外置 env/配置，patch 只留模型路由 |
| P-建议8 | `.gitignore:13-16` | 不匹配 `config/local.env`（无 `*` 前缀）→ 补 `config/*.env` |
| P-建议9 | `dsh-bridge.adapter.ts:106` | 会话 id 用 `Math.random()` → `crypto.randomUUID()` |
| P-建议10 | `dsh-bridge.adapter.ts:242-247` | 退出只 `releaseLock()` 不 `cancel()` body → finally 先 `await reader.cancel()` |
| P-建议11 | `dsh-bridge.adapter.ts:33-41`；`facade.controller.ts:36-55` | 非文本 part 静默丢弃；空 messages 到桥才 400，白起一次会话 → facade 入口 400 校验；part 保留或显式标注不支持 |
| P-建议12 | `audit/audit.controller.ts:31-45`；`001_audit_events.sql:9` | ingest 无 body/条数上限，scope 非法到 PG CHECK 才拒、record 又吞 → 限 body 与批量；控制器侧枚举校验 400/413 |
| P-建议13 | `audit/pg-pool.ts`；`platform-core/src/main.ts` | 有 `enableShutdownHooks` 但不 `pool.end()`，退出不 drain → 关闭钩子 `pool.end()` |
| P-建议14 | `packages/platform-core/Dockerfile:18,46` | 运行时镜像打包 devDependencies → 多阶段，runtime 只装 prod deps |
| P-建议15 | `docs/engine-adapter-phase1.md:270`；`session.controller.ts:43`；`config/test.yaml:32` | 文档 mock URL 与 local.yaml 不一致；turn 错误帧 `retryable:false` 硬编码丢 `retryAfterSeconds`；占位 token 非空字符串会被当真实 token 请求 → 对齐注释；透传 retryable/retryAfter；加载器识别 `REPLACE_WITH_*` 告警 |

---

## 三、测试覆盖缺口

按风险排序，**当前 99 例主要覆盖串行 happy path + 少量错误分支**，以下缺口直接对应上面的高等级问题：

### 3.1 并发与竞态（最缺）
- 同会话两个并发 turn（I-3）、并发 N 会话的进程/内存隔离。
- `Promise.all` 多会话并发 allocate 同池（S6），验证“一实例一活跃会话”在并发下不被破坏。
- DELETE 与在途 turn 并发（B5）：断言响应收尾、进程回收。
- 客户端断连 → 引擎流中止 / 忙锁释放 / 实例归还（I-12）。
- pod-gone 当即唤醒排队（S15）；队头用户超限的出队顺序（S8）。

### 3.2 错误、超时与边界
- 请求 env 覆盖 `DOUBAO_API_KEY`/`PATH` 被拒（I-1）；env 非字符串（B9）。
- 路径穿越 `..`、系统目录、他会话目录 cwd 拒绝（I-2）。
- 版本探测超时 kill（B7）；子进程早退后写 stdin 不抛错（B6）。
- in-band `error` 后帧序列无 stop/[DONE]（I-18）、`finish_reason` 只出现一次；断连 write 不抛。
- 429 非 `POOL_QUEUE_FULL` code（I-19）；release 5xx（I-19）。
- 配置 NaN/负值/字符串布尔/缺 URL（I-15）；`local.env` 加载语义（I-16）。
- 审计部分失败计数、重放幂等、空 token 启动守卫（I-13、阻断-2）。
- 状态文件畸形 JSON/缺字段/半截写恢复（S10）。

### 3.3 契约与回归
- DELETE 路径含 `bridgeSessionId` 断言（阻断-1）；fake-bridge 正则与真实桥对齐（拒绝 `:id`）。
- `allocate 成功 + open 失败 → release 恰好一次`（I-10）。
- facade 无 key / 错 key → 401（I-11）。
- open 失败审计、in-band error 记 failure（I-17）。
- 调度器 token 空串/占位值/错误 token（I-4）。
- limits 漂移触发重 apply、PUT 后现场字段保留（I-5）。
- 事件归一的 `length/error/cancelled` reason、空文本、usage 缓存字段（I-20）。

### 3.4 基础设施与脚本
- REST 409/5xx/超时 mock（S9）；审计轮转（S11）；探活并发时长压测（S13）。
- 脚本：curl HTTP 状态码判定、参数转义、缺凭据显式报错（I-8、P-建议1）。
- 镜像引用一致性（脚本 vs 清单 vs config）、基础镜像版本（I-7、P-建议2）。
- **全仓递归校验**：因 `packages/dsh-plugin-agent-memory` WIP 暂不可用，须在其收口后恢复 `pnpm -r` 门禁。

---

## 四、安全与凭据检查

### 4.1 未发现的问题（已核实）
- **仓库内无真实业务密钥入库**：`deploy/scheduler/03-secret.yaml` 为占位符；`deploy/engine/patch.yml` 用 `apiKeyEnv: DOUBAO_API_KEY` 不写 key；`scripts/engine/inject_secret.py` 经 stdin 写入、只核验变量名与长度、证据脱敏；门户 `.env`（CREDS_KEY/JWT_SECRET 等）被 `.gitignore` 的 `.env` 规则覆盖。
- **审计 payload 不落消息正文/凭据**：`audit.interceptor.ts`、`resolver-audit.ts`、`session.service.ts` 只记 model/messageCount/pod/created/error/reason；`metadata.env` 不进 payload。未发现口令/key 写审计或日志的路径。
- Phase 0 报告 SSH 口令已脱敏；`config/test.yaml`、`deploy/scheduler/03-secret.yaml` 调度 token 已改占位。

### 4.2 现存风险（按严重度）
1. **阻断-2**：prod audit 双 token 空值放行 + env 覆盖失效 → 审计可伪造、可越权读，且启动无守卫。
2. **I-4**：调度器空 token/占位 token 可访问 → 占暖池、释放他人会话、读审计。
3. **I-11**：facade/internal 零鉴权，模板声称的 `DSH_FACADE_APIKEY` 平台侧从不校验。
4. **I-8**：脚本默认测试 VM 口令、默认调度 token、askpass 落盘 755、HostKey 不校验。
5. **I-14**：token 普通 `!==` 比较，时序侧信道。
6. **P-建议8**：`config/local.env` 未被 gitignore 覆盖，后续可能误提交凭据。
7. **I-2**：cwd 无白名单，路径穿越/他会话目录访问面。
8. **I-9**：暖池无卷，会话数据落可写层，重建即丢（可用性问题，非机密性）。

### 4.3 会话与凭据链路结论
- 引擎凭据走 `apiKeyEnv` + Secret stdin 注入，桥不读凭据明文（设计正确）；但 I-1 的 env 合并方向让调用方可覆盖 `DOUBAO_API_KEY`，等于绕过该设计，须优先修。
- 会话鉴权现状：门户→facade 无有效校验、scheduler→桥无 token、桥→引擎无隔离，属“内网信任模型”。Phase 2 进多租户前必须至少落地 facade apiKey + scheduler token fail-fast + NetworkPolicy 三件套。

---

## 五、契约一致性（docs vs 实现）

| 契约项 | 结论 | 证据 / 说明 |
|---|---|---|
| `POST /v1/sessions` cwd 默认 `/root`、可覆盖；`/workspace` 为 Phase 2 预留 | 已对齐 | `engine-bridge/src/config.ts:5`；`dsh-bridge.adapter.ts:119`；`docs/phase1-interfaces.md §1` |
| `workspaceGeneration` Phase 2 预留、本阶段不消费 | 已对齐 | `resolver.ts:62-70` 不读取；DDL/清单无对应列 |
| 忙锁：turn 起 busy=true、结束 false、失败兜底释放 | 已对齐 | `dsh-bridge.adapter.ts:170,246`；`resolver.ts:115-130`；`resolver-audit.ts:76-101` |
| `toolCallMode`：base passthrough / test·prod suppress | 已对齐（设计决策） | `config/base.yaml`、`test.yaml:21`、`prod.yaml:19`；`openai.ts:197-219` |
| 审计字段（actor/scope/action/resource/requestId/sessionId/status/latency/payload） | 已对齐 | `001_audit_events.sql:5-18`、`audit.types.ts`、`audit.service.ts:46-61` |
| 调度器 allocate/release/busy 路径与 `x-scheduler-token` 头 | 已对齐（平台侧） | `resolver.ts:57-130` |
| 镜像 tag `phase1-v1`（脚本/清单/configmap） | 已对齐（但无 digest，见 P-建议2） | `warmpool_scheduler_deploy.py:25-27` 等 |
| **DELETE `/v1/sessions/{sid}` 回收桥内进程** | **不一致（阻断-1）** | 路径 `:id` 未替换、未传 `bridgeSessionId`（`dsh-bridge.adapter.ts:142`） |
| **facade apiKey 鉴权** | **不一致（I-11）** | 模板 `env.phase1.example:36` 声称约定密钥，`facade.controller.ts:34` 无校验 |
| **env 覆盖 camelCase 键（schedulerToken/ingestToken/adminToken/basePath）** | **不一致（阻断-2、I-16）** | 段名小写归一后键不匹配，覆盖静默失效 |
| `annotateSuppressedTools` 可选配置 | **不一致（P-建议4）** | shared 支持，平台配置/控制器未接线 |
| audit `{accepted:n}` 语义 | **部分不一致（I-13）** | 实现为入队数非持久化数，文档未声明降级语义 |
| `finish_reason` 序列（done 块 → 末块 stop） | **部分不一致（I-18）** | done 后无条件补 stop，in-band error 后也补 |
| 五原语/错误码/事件序列/SSE 映射（shared） | 基本一致，次要有损（I-20） | 错误码集合与 `errors.ts` 对齐；reason 归一/空 delta/usage 有损 |
| 桥每 turn spawn + `DSH_PATCH_PATH` 合成 patch | 已对齐 | `runner.ts` turn 级 spawn、patch 路径注入；文档 `phase1-interfaces.md §1` |

---

## 六、结论

### 6.1 能否进 Phase 2

**功能地基可用，但当前状态不能直接进 Phase 2 实施。** 判断依据：

- 正面：边界 5 包 99 例与基线完全一致，6 组质量门全绿；暖池会话粒度、粘滞、迁移、忙锁、审计链路已在真机验证过；引擎桥 turn 级 spawn/续接/超时语义符合契约；门户真实链路已跑通。
- 负面：存在 **2 个阻断**，均在 Phase 2 会被放大的主链路缺陷——close 路径使桥进程/会话按次泄漏（多租户下会累积成资源耗尽）；prod audit 鉴权可被静默关闭（多租户/合规场景不可接受）。
- 结论口径：**Phase 2 的文档与排期可以继续推进（工作区方案已登记 `docs/phase2-backlog.md`，接口预留已写入 `docs/phase1-interfaces.md`）；但 Phase 2 代码开工前，阻断项必须先修完并回归。** 不建议带着阻断进入工作区/多租户改造，否则新增的 emptyDir/存档/恢复逻辑会与泄漏路径叠加。

### 6.2 必须先修的阻断项（2）

| # | 缺陷 | 修复要点 | 回归门 |
|---|---|---|---|
| 1 | `closeSession` DELETE 路径 `:id` 未替换、未传 `bridgeSessionId`，真实桥 404，桥侧进程/会话泄漏 | `requestJson`/`url()` 支持 id 注入；close 传 `entry.bridgeSessionId`；桥 404 幂等、其余上抛；fake-bridge 正则与真实桥对齐 | 补「DELETE 路径含 id」断言 + 真实桥 close 后 `sessions` 归零用例；E2E 复跑门户链路 |
| 2 | prod audit 鉴权静默关闭（env 段名小写归一 + 空 token 放行） | 覆盖层大小写不敏感键匹配或显式 env 映射；prod 双 token 空值 fail-fast；比较改常量时间 | 补 env 注入生效、空 token 拒绝启动、控制器 401 三组用例；prod 配置加载冒烟 |

### 6.3 建议在门户联调/交付前处理（不计阻断，但不建议拖到 Phase 2 中段）

1. **I-4 调度器鉴权**：空 token 启动 fail-fast + 常量时间比较 + Secret `optional:false`（当前 Secret 仍是占位值，部署流程必须先校验）。
2. **I-6 探活重建不豁免忙会话**：忙实例仅标 unhealthy 不删 Pod；顺带把探活改为 Pod IP 直探，减少 NodePort 回环误判。
3. **I-7 调度器镜像 Node 22 + `ENV DSH_ENV=test`**：与 Node 24 基线对齐，`DSH_ENV` 改为部署期注入。
4. **I-8 脚本凭据与 HostKey**：口令无默认值、known_hosts 严格校验、askpass 700。
5. **I-12 断连不中止引擎流**：断连即 cancel，避免高并发断连占满暖池。
6. **I-3 桥并发互斥**：每会话单飞 + 全局上限，防会话文件损坏。

### 6.4 评审边界与后续

- 本轮只读，未修任何代码；未 `git init`/提交/推送，Gitee 推送按用户安排另行执行。
- 未连测试 VM/生产，未做在线压测与故障注入；并发类结论建议 Phase 2 补压测复核。
- `packages/dsh-plugin-agent-memory` 未纳入、未触碰；其 WIP 状态阻断全仓递归校验，待其收口后恢复 `pnpm -r` 门禁。
- 详细逐条证据与复现命令见 `_probe/phase1/review/engine-scheduler.md`、`_probe/phase1/review/platform-contract.md`（含只读探针 `probe-close.js`、`probe-config.js`）。
