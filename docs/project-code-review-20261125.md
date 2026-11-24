# DSH 产品化重构 — 代码评审合并报告（2026-11-25）

> 本文由两份分报告合并而成：`review-part-backend.md`（后端/运行时/部署/脚本，27 条）、`review-part-frontend.md`（前端/管理页/桌面端，16 条），并对照两份评审回执对账。合并纪律：同一问题只留一条并注明合并来源；冲突口径给出最终采纳口径与依据；P0 不降级、证据不删；"未复现"项保留复现方法。

## 0. 摘要

### 0.1 评审范围与基线

- **评审日期**：2026-11-25。
- **主仓基线**：分支 `feat/dsh-admin-desktop`，HEAD `8b56da1`（本地未 push）；工作区 96 个脏文件（含未跟踪源码、探针、归档包）；门户 fork `packages/portal/librechat` 为独立 git 仓，HEAD `1485b0d`，父仓按未跟踪目录处理。
- **评审方式**：只读源码走查 + 定向 tsc/vitest + 本地只读健康探测；未 commit/push/打镜像/部署，未访问 `192.168.11.x`，未 kill/重启 3080/3100/8201/4310/4320/27017，未动测试 VM 上其它项目。
- **工具链**：PowerShell 7；Node `D:\DoubaoRepo\tools\node-v24.11.0-win-x64\node.exe`；git `C:\Program Files\Git\cmd\git.exe`；跑 vitest 前 `$env:TMP/$env:TEMP` 指向仓库 `.tmp`。

### 0.2 证据等级口径

| 等级 | 含义 |
|---|---|
| 实测 | 本轮在本地进程/文件上实际执行命令或只读探测，有命令输出为证 |
| 单测 | 本轮定向执行 vitest/tsc，用例结果为证（单测绿不计为功能结论） |
| 静态走查 | 仅源码阅读、行号与引用关系核对，未在运行时复现 |
| 代码推导 | 由代码路径推断的后果，未做故障注入或真机验证 |

### 0.3 问题统计（合并后）

分报告原始口径：后端 P0=3、P1=10、P2=14（合计 27）；前端 P0=0、P1=1、P2=15（合计 16）。去重合并后 **合计 41 条：P0=3、P1=11、P2=27**。

| 模块 | P0 | P1 | P2 | 小计 |
|---|---|---|---|---|
| 1. 门面 | 0 | 1 | 1 | 2 |
| 2. 引擎适配与桥 | 1 | 1 | 3 | 5 |
| 3. 调度器 | 0 | 1 | 1 | 2 |
| 4. 四库与 gateway | 0 | 1 | 1 | 2 |
| 5. MCP | 0 | 1 | 3 | 4 |
| 6. 审计与归档 | 0 | 3 | 2 | 5 |
| 7. 管理页后端 | 0 | 1 | 3 | 4 |
| 8. 门户前端 | 0 | 0 | 7 | 7 |
| 9. 桌面壳 | 0 | 0 | 2 | 2 |
| 10. 部署清单 | 1 | 2 | 1 | 4 |
| 11. 脚本与兼容性 | 0 | 0 | 3 | 3 |
| 12. 提交重建完整性 | 1 | 0 | 0 | 1 |
| **合计** | **3** | **11** | **27** | **41** |

级别口径：P0 = 阻断交付/上线、数据丢失/重启丢数据、凭据泄露；P1 = 功能正确性偏差、资源/状态泄漏、部署配置缺口，需本地先收口；P2 = 纵深防御、一致性、可维护性、卫生与体验项。

### 0.4 结论（一段话）

**当前交付物不能直接上线交付。** 本地工作态可跑、定向单测 148 用例全绿（desktop 32 / shared 29 / platform-core 87），但存在 3 条 P0：① 18 项未跟踪源码被已修改跟踪文件引用，干净检出即编译断链（CR-041）；② 桥父→子环境 `DOUBAO_API_KEY` 透传改动未入库，从 commit 重建镜像必现 `MISSING_CREDENTIAL`（CR-005）；③ `deploy/` 缺 platform-core 常驻、门户 LibreChat、MongoDB、MinIO 清单，本仓无法独立拉起完整平台（CR-034）。另有 11 条 P1（关闭/回收泄漏兜底、审计持久化与拒启守卫、绑定链路接线、Secret 与镜像地址配置缺口等）需本地先收口；真引擎、真 PG、真 MinIO、真 MCPHub 链路本轮均未做运行时复评（见 CR-041 附 Phase 2 十条口径）。卡点集中在"提交完整性 + 部署清单 + 内网真机联调"三处。

### 0.5 冲突裁决总览（细节见各章与回执）

1. **BOM 数量口径**：最终采纳"交付源码目录内仅 2 个无 BOM 含中文 ps1"口径；驳回上报的"26 个无 BOM"口径（详见 CR-038）。
2. **healthz 归因**：部分认现象、部分驳归因；两条不可达途径并存，本轮未 dump registry 证实命中哪条（CR-004）。
3. **internal DELETE 不自动 release**：认，release 在 try/finally 之外，靠调度器空闲 TTL 900s + 忙锁 120s 兜底（CR-003）。
4. **明文 token/口令**：认，范围限于测试/开发值；生产凭据在被忽略的 `*.local.env`，未入库（CR-040）。
5. **暖池 tag 回退**：未复现，保留复现方法（第 3 章专项）。
6. **Phase 2 十条阻断独立复评**：认"始终未真正发生"运行时复评，本轮仅代码走查（CR-041 附表）。

---

## 1. 门面 facade（`packages/platform-core/src/facade/`）

### 模块职责 + 关键文件

- **职责**：OpenAI 兼容入口（`GET /v1/models`、`POST /v1/chat/completions` SSE），Bearer 鉴权、principal 服务端派生、会话 open/close 登记与审计、断连中止订阅。
- **关键文件**：`facade.controller.ts`；联动 `session/session.service.ts`、`engine/dsh-bridge.adapter.ts`、`archive/workspace-archive.service.ts`。
- **已核对通过（静态走查）**：`assertBearer` 常量时间比较、空密钥 fail-closed（`facade.controller.ts:33-39`、`:74-79`）；`parseBearer` 严格两段、scheme 小写比对（`:46-53`）；principal 由服务端 API key 的 SHA-256 12 位短标识派生，不采信请求体 `user`（`:86-91`）；订阅 `req.on('close')` 建 AbortController 传入适配器。

### CR-001 [P1] 门面收尾关闭失败被静默吞掉，与适配器 release 泄漏路径叠加

- **原编号**：B-01
- **位置**：`packages/platform-core/src/facade/facade.controller.ts:166`（`sessions.close(...).catch(() => undefined)`）；根因在 `engine/dsh-bridge.adapter.ts:156-165`（见 CR-003）
- **证据（静态走查）**：
  ```ts
  // facade.controller.ts 收尾
  await this.sessions.close(handle.sessionId, 'client-request').catch(() => undefined);
  ```
  关闭链路任何异常（桥 5xx、连接拒绝、超时 abort）在此被丢弃，门面 SSE 已结束，上层无重试、无告警。
- **影响**：本地/内网——关闭失败后调度器槽位与桥会话残留，靠调度器空闲 TTL（默认 900s）兜底回收；生产——暖池水位被残留会话占用，高并发下提前排队/429。
- **修复建议**：关闭失败至少落一条 `session.close` failure 审计（`SessionService.close` 已记 failure，但异常上抛后被门面 catch 吞掉，审计已写入则可接受）；门面层把关闭失败计入响应尾段日志/指标，不要 `.catch(() => undefined)` 全静默。
- **验证方式**：mock 桥 close 端点返回 500 → 跑一轮 chat/completions 后断言审计库存在 `session.close` failure 记录；调度器 `/v1/status` 中该 session 最终被 TTL 回收。

### CR-002 [P2] 门面 `finish_reason` 透传非标准枚举（`error`/`cancelled`），边界未归一到 OpenAI 词表

- **原编号**：F-15
- **位置**：`packages/shared/src/engine/types.ts:88`；`packages/shared/src/facade/openai.ts:253-273`
- **证据（静态走查）**：
  ```ts
  FinishReason = 'stop' | 'tool_calls' | 'length' | 'error' | 'cancelled';
  ```
  `stream.done` 直接把 `event.finishReason` 放进 `choices[0].finish_reason`（272 行），仅 suppress 模式把 `tool_calls` 归一为 `stop`（256 行）。OpenAI 词表为 `stop/tool_calls/length/content_filter/function_call`，`error`/`cancelled` 不在其中。
- **影响（代码推导）**：若适配器（真引擎桥）回传 `error`/`cancelled`，门户按非标准 finish_reason 解析可能识别不出结束态；当前 mock 只发 `stop`/`tool_calls`（`mock-adapter.ts:133`），本地未暴露。
- **修复建议**：门面出口归一——`error`/`cancelled` 映射为 `stop` 并在错误帧/日志承载原因，或在 chunk 中保留标准 finish_reason + 独立字段；与 LibreChat 消费侧核对可接受值。
- **验证方式**：单测构造 `finishReason:'cancelled'`，断言出站 chunk 的 `finish_reason` 为标准值；SSE 帧快照比对。

---

## 2. 引擎适配与桥（`packages/platform-core/src/engine/`、`packages/engine-bridge/src/`）

### 模块职责 + 关键文件

- **职责（适配层）**：resolver 在 static/scheduler 两种解析模式间选引擎地址；`dsh-bridge.adapter` 对桥做 open/bind/turns/delete/healthz 原语封装，登记本地句柄、忙锁、审计。关键文件：`resolver.ts`、`dsh-bridge.adapter.ts`、`engine.module.ts`。
- **职责（桥）**：Pod 内 8100 端口 HTTP 服务；`spawn dsh --profile headless --json [--patch] [--session-id]`，stdin 送输入、stdout 逐行 NDJSON 透传；会话/忙锁/归档钩子/MCP 绑定链运行时。关键文件：`main.ts`、`http-server.ts`、`runner.ts`、`config.ts`、`types.ts`、`mcp/`（`mcp-runtime.ts`、`bind-service.ts`、`bind.ts`、`fragment.ts`、`tokens.ts`、`nonce-store.ts`、`intersection.ts`、`audit.ts`、`patch-synth.ts`）。
- **已核对通过（静态走查）**：open 失败路径 best-effort release 恰好一次、原始错误不被覆盖（`dsh-bridge.adapter.ts:130-136`）；忙锁 turn 流 finally 调 `resolver.markBusy(sid, false)`（`:305-311`）；请求侧 env 敏感键拦截 `SENSITIVE_ENV_RE`（`runner.ts:25`）；内部端点 `assertInternalToken` 空值 fail-closed 401、常量时间比较（`http-server.ts:11-21`）；sessionId 字符集正则 `/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/`。

### CR-003 [P1] 关闭会话时 release 在 `closeBridgeSession` 的 try/finally 之外，桥关闭抛错则调度器槽位不释放（已上报问题：认）

- **原编号**：B-02
- **位置**：`packages/platform-core/src/engine/dsh-bridge.adapter.ts:152-166`
- **证据（静态走查）**：
  ```ts
  async closeSession(handle: SessionHandle, _reason = 'client-request'): Promise<void> {
    const entry = this.registry.get(handle.sessionId);
    if (!entry) return;

    try {
      await this.closeBridgeSession(entry);
    } finally {
      this.registry.delete(handle.sessionId);
    }

    if (this.resolver) {
      // release 失败不阻断关闭主流程，错误由上层审计/日志记录
      await this.resolver.release(handle.sessionId).catch(() => undefined);
    }
  }
  ```
  `closeBridgeSession` 抛错（桥 5xx、连接拒绝、`AbortSignal.timeout` 超时）时，控制流进 `finally` 删本地 registry 后直接上抛，**第 162-165 行的 `resolver.release` 不再执行**。对照 open 失败路径（`:130-136`）有 best-effort release，close 路径没有对称兜底。
- **影响**：本地——仿真调度器无状态，不可见；内网/生产——调度器会话记录与忙锁残留，实例不回池；虽有空闲 TTL 回收（`pool-service.ts` reapIdle，默认 900s）与忙锁超时兜底（120s），但回收前该槽位不可分配；桥侧子进程若未被关闭接口杀掉，可能在 Pod 内残留。
- **修复建议**：把 release 移入 `finally` 之后的独立兜底段，与 closeBridgeSession 解耦——`try { await closeBridgeSession(entry) } finally { registry.delete(...) }` 之后**无论 closeBridgeSession 是否抛错都执行** `resolver.release(...).catch(...)`；可用 `try/finally` 包住整段，或先记 close 错误再 release 后重抛原始错误。
- **验证方式**：单测 mock 桥 DELETE 返回 500，断言 `resolver.release` 仍被恰好调用一次；再断言原始 close 错误未被 release 错误覆盖。

### CR-004 [P2] healthCheck 取 registry 首条句柄探测，空 registry 回退静态 baseUrl；底层 `TypeError` 原文外露（已上报问题：部分认、归因部分驳）

- **原编号**：B-03
- **位置**：`packages/platform-core/src/engine/dsh-bridge.adapter.ts:334-346`；残留条目途径 `admin/runtime-admin.service.ts:128-129`
- **证据（实测 + 静态走查）**：
  ```ts
  async healthCheck(): Promise<{ ok: boolean; detail?: string; checkedAt: string }> {
    const entry = this.registry.values().next().value as RegistryEntry | undefined;
    const engineUrl = entry?.engineUrl ?? this.config.baseUrl;
    if (!engineUrl) return { ok: false, detail: '未配置 engine.baseUrl', ... };
    try {
      const res = await fetch(new URL('healthz', ...), { signal: AbortSignal.timeout(this.config.timeoutMs) });
      return { ok: res.ok, detail: res.ok ? 'bridge' : `HTTP ${res.status}`, ... };
    } catch (error) {
      return { ok: false, detail: String(error), ... };   // 底层 TypeError 原文进响应体
    }
  }
  ```
  本地实测（只读 `GET http://127.0.0.1:3100/healthz`，2026-11-25 00:38）：`engine:{ok:false, detail:"TypeError: fetch failed"}`，顶层 `ok:true` 不翻倒。前端半回执 A5 同口径复核：`ok:true, service:dsh-platform, env:local, adapter:dsh-bridge, engine:{ok:false, detail:"TypeError: fetch failed"}`。
- **最终口径与依据**：
  - **认**：`detail` 把 Node fetch 底层异常原文（`TypeError: fetch failed`）外露，属语义噪声；无活动会话时本无可探测实例，不应报引擎故障。
  - **部分驳**：上报口径称"陈旧 registry 条目"。代码里有两条产生不可达目标的途径：① 空 registry 回退到 `config.baseUrl`（本地该地址无监听 → 连接拒绝）；② 管理端强制回收 `forceRelease` 只 `dropHandle`（SessionService 句柄）+ 调度器 release，**不清适配器内部 registry**（`runtime-admin.service.ts:128-129`），残留条目指向已释放/漂移 Pod → fetch failed。本轮未在运行进程内 dump registry 证实当前命中哪条，标**未复现根因于单会话**。
- **影响**：本地/内网——健康页噪声，运维误判引擎宕机；生产——K8s 探针若复用该明细可能误判（当前 `/healthz` 顶层 ok 不随 engine.ok 翻倒，未被探针直接消费）。
- **修复建议**：scheduler 模式且 registry 为空时不探测，`detail` 置 `'no-active-session'`；强制回收路径同步清适配器 registry（或适配器提供 `forget(sessionId)`）；catch 分支只回分类错误（`unreachable/timeout/5xx`），不回 `String(error)` 原文。
- **验证方式**：无会话状态下 GET `/healthz`，断言 `engine.detail` 为 `no-active-session` 而非 TypeError；mock 一条已释放 Pod 的 registry 条目，断言强制回收后该条目被摘除。

### CR-005 [P0] 父→子环境白名单改动未入库：从 commit 重建镜像后子进程拿不到 `DOUBAO_API_KEY`，必现 `MISSING_CREDENTIAL`（已上报问题：认）

- **原编号**：B-04
- **位置**：`packages/engine-bridge/src/runner.ts:27-36`（工作区改动）；对照 HEAD 版 `buildChildEnv` 不透传凭据
- **证据（实测：git 对照）**：
  ```ts
  // runner.ts:34（工作区，未提交）
  const PARENT_ENV_PASSTHROUGH_KEYS = new Set(['DOUBAO_API_KEY']);
  ```
  `git show HEAD:packages/engine-bridge/src/runner.ts` 的 `buildChildEnv` 只按 `PARENT_ENV_ALLOWLIST`（LANG/LC_*/TZ/TMPDIR/USER/PATH 等）组装子进程环境，**不含 `DOUBAO_API_KEY`**。补丁链路 `deploy/engine/patch.yml:12` 为 doubao provider 配 `apiKeyEnv: DOUBAO_API_KEY`，子进程解析不到该变量即 provider 侧报凭据错误。
  工作区状态：`runner.ts`、`config.ts`、`types.ts`、`http-server.ts`、`main.ts` 均为 `M`（已跟踪未提交），`src/mcp/` 整目录为 `??`（未跟踪）。
- **影响**：本地——当前跑的是工作区代码（带透传），**不复现**；内网/生产——若按"仅从 commit 重建"出镜像（Dockerfile `COPY packages/engine-bridge/dist ./dist`，`deploy/engine/Dockerfile:30`），子进程无 `DOUBAO_API_KEY`，真引擎首轮调用即 `MISSING_CREDENTIAL`，阻断上线；旧镜像（HEAD 时代构建）同样带此风险。
- **修复建议**：提交前确认 `runner.ts` 透传改动与 `src/mcp/` 未跟踪文件同批入库（清单见第 12 章 CR-041）；镜像构建前在测试 VM 用新 dist 起桥，断言子进程 `env.DOUBAO_API_KEY` 非空、首轮 turn 不报凭据错误。
- **验证方式**：`git show HEAD:packages/engine-bridge/src/runner.ts | Select-String DOUBAO_API_KEY` 应无命中（现状）；入库后重建镜像，`/v1/healthz` 后开一轮 turn，审计/日志无 `MISSING_CREDENTIAL`。

### CR-006 [P2] 桥 SIGTERM 不清理在端子进程与进程组，5s 强退后可能留孤儿子进程

- **原编号**：B-05
- **位置**：`packages/engine-bridge/src/main.ts:28-37`
- **证据（静态走查）**：
  ```ts
  const shutdown = (signal: string) => {
    server.close(() => { console.log('[bridge] 已退出'); process.exit(0); });
    setTimeout(() => process.exit(1), 5_000).unref();
  };
  ```
  `server.close` 只停止接新连接；在途 turn 的子进程未被集中 `SIGTERM/SIGKILL`，也未建进程组（`spawn` 未传 `detached`/`killSignal` 组回收）。
- **影响**：本地不涉及；内网/生产——Pod 滚动发布/缩容时，若子进程未随父进程退出，可能在 Pod 内残留 dsh 进程占 CPU/内存；emptyDir 工作区残留。
- **修复建议**：shutdown 阶段遍历 `runner` 活动会话逐个 `closeSession(..., purge=false)`，等待子进程退出（复用 `runner.ts` 既有退出等待超时）；兜底 `process.exit` 前对子进程组发 SIGKILL。
- **验证方式**：起一轮在途 turn，`kubectl exec` 向桥 Pod 发 SIGTERM，断言 5s 内 Pod 内无残留 `dsh` 子进程；补 shutdown 单测覆盖活动会话清理路径。

### CR-007 [P2] 对外会话端点（open/turns/DELETE）无内部 token，安全边界完全依赖部署层网络策略

- **原编号**：B-06
- **位置**：`packages/engine-bridge/src/http-server.ts:107`（POST `/v1/sessions`）、`:159`（POST turns）、`:215`（DELETE）；鉴权点仅 `:122`（bind）、`:238/:255/:268/:281/:305`（internal/mcp）
- **证据（静态走查）**：三个会话主链路分支前未调用 `assertInternalToken`；`:234` 注释自述「鉴权由部署层网络策略约束，段 2 接平台内部 token」。桥经调度器分配的专属 NodePort 暴露（`k8s/manifests.ts:71-85`）。
- **影响**：本地——回环访问无影响；内网/生产——若 NetworkPolicy 未把桥 NodePort 限制为仅 platform-core/调度器网段，同节点/同网段其它负载可直接开会话、推 turn、删会话。
- **修复建议**：段 2 给会话主链路补 `X-Internal-Token` 校验（复用 `assertInternalToken` fail-closed 语义）；过渡期在部署清单 NetworkPolicy 中限定桥 Service 源网段。
- **验证方式**：无 token 直连桥 NodePort `POST /v1/sessions`，当前应 200（复现缺口）；补鉴权后断言 401。

---

## 3. 调度器 scheduler（`packages/scheduler/src/`）

### 模块职责 + 关键文件

- **职责**：暖池实例表/会话表/队列/忙锁状态机；allocate/release/markBusy/探活/TTL 回收；水位自动扩缩；状态 JSON 落盘；k8s 两后端（incluster REST / kubectl）。
- **关键文件**：`pool/pool-service.ts`、`pool/autoscaler.ts`、`store/state-store.ts`、`config/loader.ts`、`http/server.ts`、`k8s/manifests.ts`。
- **已核对通过（静态走查）**：release 幂等（会话记录删除、实例 sessions 摘除、忙锁清；非存活实例释放不抛错）；TTL 回收忙会话豁免、draining 不抢忙会话、busyUntil 兜底解锁；自动扩缩冷却时刻/防抖代次持久化进 StateStore；暖池容器 requests/limits 齐全；调度器 128Mi/512Mi、100m/500m。

### CR-008 [P1] 调度器状态依赖单副本 PVC 文件；无多副本选主，平台侧句柄与调度器记录双份状态靠 TTL 兜底一致

- **原编号**：B-07
- **位置**：`packages/scheduler/src/store/state-store.ts:72-80`（持久化段 instances/sessions/queue/latch/autoscaler）；`deploy/scheduler/05-scheduler.yaml:12-13`（`strategy: Recreate` 单写）
- **证据（静态走查）**：状态落 `/data/scheduler-state.json`（ConfigMap `DSH__K8S__STATE_PATH=/data/scheduler-state.json`，`deploy/scheduler/02-config.yaml:21`）；清单已用 Recreate 禁止 Rolling 双写（05-scheduler.yaml:11-13 注释）。但仓内无选主/状态外置（PG）设计，backlog §一.10 已登记"调度器多副本选主与状态外置（PG）"后置。
- **影响**：本地——单进程无此问题；内网/生产——调度器 Pod 重建期间，平台内存句柄已失、调度器记录靠 PVC 保留；若 PVC 丢失或挂载失败，槽位/队列/忙锁全丢。多副本场景当前不支持。
- **修复建议**：上线拓扑固化为单调度器副本 + PVC 备份；多副本前补选主与状态外置（PG），该项已在 backlog，不在本轮 P0 范围。
- **验证方式**：删除/重建 scheduler Pod（测试 VM 范围），断言 `/v1/status` 实例表/会话表从 JSON 文件重建；PVC 未挂载时启动应失败或打醒目 WARN。

### CR-009 [P2] 暖池 Deployment 清单无 livenessProbe，桥/子进程挂死不会被 k8s 自动重启

- **原编号**：B-08
- **位置**：`packages/scheduler/src/k8s/manifests.ts:41-50`；对照 `deploy/scheduler/05-scheduler.yaml:58-65`（调度器自身有 liveness）
- **证据（静态走查）**：
  ```ts
  readinessProbe: { httpGet: { path: '/healthz', port: spec.enginePort }, initialDelaySeconds: 2, periodSeconds: 3, failureThreshold: 5 },
  resources: { requests: ..., limits: ... },
  // 无 livenessProbe
  ```
- **影响**：本地不涉及；内网/生产——桥进程假死（事件循环卡死、子进程挂住不吐 NDJSON）时 readiness 可能仍 200 或被摘流，但 Pod 不重启，会话粘滞到死实例上直到人工干预。
- **修复建议**：暖池容器补 livenessProbe（同 `/healthz`，`initialDelaySeconds` 放宽、`periodSeconds 10`、`failureThreshold 3`）；或桥内加心跳超时自毙。
- **验证方式**：`kubectl describe deploy warmpool` 断言模板含 livenessProbe；注入桥事件循环阻塞后观察 Pod 被重启。

### 专项结论：暖池三个 tag 可回退（**未复现**）

- **静态结论**：回退路径 = 改 `DSH__K8S__IMAGE` / `DSH__K8S__REVISION`（`02-config.yaml:22,25`），调度器对账按 revision 判定 draining 并滚动；仓内不保存镜像 tag 清单/回退脚本。旧 tag 是否仍在 Harbor/containerd 留存不在仓内可证。
- **复现方法（内网/VM）**：记录当前运行镜像 digest → 改 ConfigMap 旧 tag → `rollout status` → 断言 Pod 回旧版本且 revision 注解匹配；核对 Harbor 旧 tag 未被 GC。本轮未操作集群，标未复现。

---

## 4. 四库与 gateway（`platform-core/src/fourlib/`、`src/gateway/`）

### 模块职责 + 关键文件

- **职责**：四库（memory/knowledge/rule/param）本地 PG/内存 provider + 远端 HTTP Port 适配；上下文视图组装、冲突合并、压缩、prompt 渲染；mnemon/mem0 记忆通路；审计下沉。
- **关键文件**：`gateway/gateway-factory.ts`、`gateway/gateway.ts`、`gateway/remote-fourlib-client.ts`、`gateway/remote-fourlib-ports.ts`、`gateway/context-view.ts`、`gateway/context-prompt.ts`、`gateway/compressor.ts`、`fourlib/fourlib.service.ts`、`fourlib/mnemon-client.ts`。
- **已核对通过（静态走查）**：上下文注入失败不阻断对话，catch 后原样返回 turn 并落 `gateway.context` failure 审计（`session.service.ts:117-158`）；远端客户端超时 AbortController、分页上限 50 页、游标前进校验、四类 HTTP 错误码映射、schema 非法拒绝；上下文压缩上限配置化；非 local 四库 PG URL 空值拒启。

### CR-010 [P1] 四库远端适配器为未跟踪文件；已修改的工厂/服务引用它，漏提交即编译断链（归属第 12 章，此处记功能面）

- **原编号**：B-09
- **位置**：`gateway/gateway-factory.ts:15-16`、`:40-58`；未跟踪 `gateway/remote-fourlib-client.ts`、`gateway/remote-fourlib-ports.ts`、`gateway/context-prompt.ts`
- **证据（静态走查 + git 对照）**：`git show HEAD:packages/platform-core/src/gateway/gateway-factory.ts | Select-String Remote` 无命中；工作态工厂 `import { RemoteFourLibClient } from './remote-fourlib-client.js'`、`RemoteKnowledgePort/RemoteRulePort/RemoteParamPort`。远端模式 `gateway.{knowledge,rule,param}.enabled=true` 时由工厂装配（`:53-57`）。
- **影响**：本地——工作区完整可编译（tsc 0 错，回执 A2）；内网——若提交时漏提未跟踪远端文件，非 local 四库远端链路装配失败，编译期即断 import。
- **修复建议**：随主提交把 3 个远端/上下文文件入库（与 CR-041 同批）；CI 加一次干净检出 `tsc -p tsconfig.build.json` 防漏。
- **验证方式**：`git ls-files packages/platform-core/src/gateway/` 含 `remote-fourlib-client.ts/remote-fourlib-ports.ts/context-prompt.ts`；干净检出后 tsc 通过。

### CR-011 [P2] 远端四库条目归属复核依赖服务端；平台侧只做契约 DTO 校验，越界过滤在本层不兜底

- **原编号**：B-10
- **位置**：`gateway/remote-fourlib-client.ts:79-147`（`parseEntry/parseResource`）、`:191-198`（ctx 以 query 参数上送）
- **证据（静态走查）**：远端端口不做本地 `isHitInScope` 复核；scope/scopeId 身份合法性复用 `validateIdentity`（`:122`、`:159`），但条目集合是否属于当前 userId/assistantId/projectId 由远端服务端裁剪。
- **影响**：本地——仿真端点可控；内网——若远端鉴权/归属有缺口，越界条目会进入上下文视图；本层无二次白名单兜底。
- **修复建议**：内网联调时按 BLK-4/5 口径对远端返回条目抽测归属；必要时在 `assembleContextView` 后加一层 scope 断言与越界审计（与本地通路同口径）。
- **验证方式**：构造远端返回他人 scope 条目，断言平台侧拒绝或审计 `gateway.context` failure。

---

## 5. MCP（`platform-core/src/mcp/`）

### 模块职责 + 关键文件

- **职责**：片段验签/时效/主体/endpoint 与 tokenRef 白名单/nonce 一次性消费；派生令牌签发/校验/吊销；三级工具交集；绑定记录与 patch 合成；审计无明文。
- **关键文件**：`bind-service.ts`、`bind.controller.ts`、`bind.ts`、`fragment.ts`、`tokens.ts`、`nonce-store.ts`、`tool-intersection.ts`、`patch-synth.ts`、`audit.ts`。
- **已核对通过（静态走查）**：三级交集（平台允许 ∩ 插件声明 ∩ 令牌授权；平台 `*` 时取插件∪令牌后再交，`bind-service.ts:139-161`；空交集 403）；scope 四元对齐，跨会话跨主体复用令牌即拒；nonce 一次性消费在验签/时效/主体/白名单之后；审计只记主体标识/插件/令牌 id/工具集，不落明文。

### CR-012 [P1] 平台侧绑定记录未推送桥：适配器无 `/bind` 调用，两端绑定双写与 per-turn patch 注入链路未接线（未复现端到端）

- **原编号**：B-11
- **位置**：`engine/dsh-bridge.adapter.ts`（全文件无 `/bind`/`patch` 引用，Grep 0 命中）；`shared/src/engine/types.ts` TurnRequest 无 patch/bind 字段；平台侧 `mcp/bind-service.ts:80-91` 只写本地 Map
- **证据（静态走查）**：
  - 适配器 openSession body 仅 `sessionId/cwd/env`（`dsh-bridge.adapter.ts:120-129`），streamTurn 透传 TurnRequest；`shared` 引擎类型无 patch 字段。
  - 桥侧虽有独立 `POST /v1/sessions/:sid/bind`（`engine-bridge/src/http-server.ts:120-146`）与自己的 `mcp/bind-service.ts`，但平台适配器代码路径中无调用点。
  - 平台绑定记录：`bind.ts:51 private readonly records = new Map<...>()`；桥绑定记录在桥进程内存/文件态。
- **影响**：本地——仿真 MCPHub 下单测覆盖平台侧交集/验签；内网/生产——门户选定插件/令牌后，平台记录不落引擎，子进程 MCP 客户端不会加载对应插件，绑定链路端到端不生效。backlog §5.1.1 项 4 登记"全链完成"，与本轮代码走查结论存在出入，需以内网真机复核为准。
- **修复建议**：在适配器 open/turn 链路补绑定推送（平台记录 → 桥 `/bind`，或 per-turn 合成 patch 经 `DSH_PATCH_PATH`/open body 下传）；明确平台 store 与桥 store 谁为准；补一条跨端 E2E 用例。
- **验证方式**：本地仿真 MCPHub 下 `POST /v1/sessions/:sid/bind` 后断言桥侧 `GET /v1/sessions/:sid/bind` 可见同一记录；下一轮 turn 子进程工具清单含交集内工具。

### CR-013 [P2] 令牌/绑定/nonce 纯内存 Map：重启即失效，且吊销/过期记录无淘汰永久驻留

- **原编号**：B-12（持久化面）+ F-10（淘汰清理面），两条分报告同指 `tokens.ts`/`bind.ts` 内存 Map，合并为一条
- **位置**：`mcp/tokens.ts:65`（主令牌 Map）、`:151`（派生令牌 Map）；`mcp/bind.ts:51`（绑定 Map）；平台 nonce 文件 `mcp/nonce-store.ts:38-105`，根目录取 `config.archive.stateRoot`（`mcp.module.ts:31`，base.yaml `/root/.dsh`）；桥 nonce 在 `patchStateDir`（`/workspace/mcp-patches`，emptyDir，`k8s/manifests.ts:32`）
- **证据（静态走查）**：
  - 持久化面：令牌/绑定无 PG/外部存储实现；tokens.ts 注释明示派生令牌 TTL/吊销为进程内态；平台 nonce 虽是文件落盘，但 platform-core 无部署清单挂载 stateRoot 卷，容器重建即丢。
  - 淘汰面：主令牌 Map、派生令牌 Map、绑定 Map 均无淘汰/清理路径；`revoke` 仅打 `revokedAt`，过期派生令牌不摘除；台账 `list()`/`auditExport()`/`listAll()` 全量返回。
- **影响**：本地——进程重启后旧令牌/绑定失效，重新签发即可；内网/生产——平台 Pod 重启后已签发派生令牌全部不可用、在途绑定丢失、nonce 文件随容器丢失，旧签名片段理论上可重放（nonce 防线在重启窗口内失效）；长生命周期运行下内存单调增长，台账混入大量已吊销/过期条目。当前为段 1 内存实现（PG 持久化在 §9.7 段 2），属已知阶段限制，应记入 backlog。
- **修复建议**：绑定/令牌/nonce 落 PG 或共享存储（与审计 PG 同栈评估）；nonce 表加 TTL 清理；启动/定时扫描清理 `revokedAt` 非空且超过保留期、或 `expiresAt` 过期的记录；段 2 落库后加 retention 策略。该项在 §9.7 已登记后置，本轮记录现状。
- **验证方式**：重启 platform-core 后用旧派生令牌调 bind，断言 401（现状）；持久化方案落地后断言令牌跨重启仍有效且 nonce 不重复消费。签发→吊销/过期一批令牌，等待清理周期后断言台账不再返回、内存增长有界。

### CR-014 [P2] patch 合成产物中 tokenRef/allowedTools 仅为注释，凭据解析与工具裁剪未进配置（§7.6 B 类已知后置）

- **原编号**：B-13
- **位置**：`mcp/patch-synth.ts:104-107`
- **证据（静态走查）**：
  ```ts
  // tokenRef 仅作引用句柄保留在注释与 manifest；明文解析 / header 注入由调度器 Secret 侧完成（§7.6，B 类）。
  lines.push(`  # tokenRef: ${yamlQuote(plugin.tokenRef)}`);
  lines.push(`  # allowedTools: [...]`);
  ```
- **影响**：当前合成 patch 的 MCP server 段不带鉴权头/工具白名单；子进程 MCP 客户端 eager 建连时可能无凭据或工具集未裁剪。属已登记 B 类后置，但交付清单需注明"绑定鉴权闭环未随本轮交付"。
- **修复建议**：内网 Secret 侧落地 tokenRef 解析（KMS/环境变量注入），patch 生成时把解析后的凭据引用写入合法配置段；工具裁剪在引擎 mcp-client 侧或 patch 段落地。
- **验证方式**：真机桥内 `cat` per-turn patch.yml，断言 server 段含合法鉴权引用、工具集与三级交集一致；无 tokenRef 时不产出可连配置。

### CR-015 [P2] 片段校验前置失败时 nonce 已消费，合法重试被误拒（边角）

- **原编号**：B-14
- **位置**：`mcp/bind-service.ts:109-123`；消费点在 `fragment.validate` 内部
- **证据（静态走查）**：`validate` 顺序为验签 → 时效 → 主体 → 白名单 → nonce 消费；若随后派生令牌校验失败（`:120` TOKEN_INVALID），nonce 已消耗，同一合法片段无法重试。
- **影响**：令牌过期/吊销场景下，用户需重新获取片段；不构成越权，但体验与重放防线语义偏严。
- **修复建议**：调整顺序先验令牌再消费 nonce，或 nonce 消费改为两阶段（预占 + 提交）；单测覆盖"令牌失败后片段不可重试"现状口径。
- **验证方式**：构造合法片段 + 过期令牌，断言首次 403；换有效令牌重放同一 nonce，按修复后口径断言可成功。

---

## 6. 审计与归档（`platform-core/src/audit/`、`src/archive/`）

### 模块职责 + 关键文件

- **职责**：审计事件 PG 持久化 / 内存环形缓冲降级、参数化查询、payload 递归脱敏、保留期清理；工作区存档打包/恢复/代次/配额/墓碑 GC；Local 与 MinIO 双 store。
- **关键文件**：`audit/audit.service.ts`、`audit/prune.ts`、`audit/migrate.ts`、`audit/migrations/001_audit_events.sql`、`audit/schema.ts`、`archive/workspace-archive.service.ts`、`archive/local-archive-store.ts`、`archive/minio-archive-store.ts`、`archive/archive.controller.ts`。
- **已核对通过（静态走查）**：内存环形缓冲超限 splice 头部；写入/查询均脱敏，递归 4 层、键名大小写不敏感；查询参数化（`$n` 占位，不拼接用户输入）；BLK-7 MinIO prune（await + 404 成功 + 5xx 墓碑 + list 跳过，未对真 MinIO 联调）；BLK-6 恢复半写（staging + 双向核对 + size + 原子 rename + 上一代回退，未做 E2E 实测）；脱敏默认键集 authorization/token/apiKey/apiSecret/secret/password/accessKey/secretKey。

### CR-016 [P1] PG 运行期故障时审计事件静默丢弃，无内存兜底

- **原编号**：B-15
- **位置**：`audit/audit.service.ts:103-126`
- **证据（静态走查）**：
  ```ts
  try {
    await this.pool.query(`INSERT INTO audit_events ...`, [...]);
  } catch (error) {
    this.logger.warn(`审计写入降级：${String(error)}`);
  }
  ```
  pool 非空时只走 PG；PG 抖动/连接断/主键冲突时 catch 仅 WARN，事件不落内存缓冲，也不上报告警。对照 pool=null 分支才写内存（`:98-101`）。
- **影响**：本地——PG 关闭走内存缓冲；内网/生产——PG 故障窗口内审计链断裂（合规要求审计不可丢），且无堆积/重试，事后无法补录。
- **修复建议**：PG 写入失败时降级写内存缓冲（设上限 + 溢出告警），或落本地 WAL/死信队列待 PG 恢复补写；WARN 升级为可观测指标/告警事件。
- **验证方式**：mock pool.query 抛错，断言事件进入内存缓冲且缓冲未超上限；PG 恢复后补写路径有单测覆盖。

### CR-017 [P1] 审计保留期清理无任何调度入口，表会无限增长

- **原编号**：B-16
- **位置**：`audit/prune.ts:9-32`（独立 CLI 入口）；`packages/platform-core/package.json` scripts 无 prune；`deploy/` 无 CronJob
- **证据（静态走查）**：`prune()` 仅在 `retentionDays>0` 且 PG 启用时执行（`audit.service.ts:192-199`）；`prune.ts` 注释 `node dist/audit/prune.js` 手动运行；全仓 grep 无 cron/interval 调用点。`config/base.yaml:223 retentionDays: 0`（默认不清理）。
- **影响**：本地——数据量小不可见；内网/生产——审计表只增不减，长期运行撑爆 PG 存储；分区表（002 分区索引）也需配合清理策略。
- **修复建议**：部署清单补 CronJob（或平台内置定时任务）周期调 `dist/audit/prune.js`；`retentionDays` 生产 overlay 设非 0；prune 失败落审计/告警。
- **验证方式**：部署清单含 CronJob 且 `schedule` 非空；手动跑 prune 断言超期行被删、`retentionDays=0` 时 no-op。

### CR-018 [P1] 非 local 环境审计 PG 关闭仅 WARN 不拒启，可能带内存缓冲上线导致重启丢审计

- **原编号**：B-17
- **位置**：`config/config.loader.ts:459-463`、`:493-497`
- **证据（静态走查）**：
  ```ts
  if (!auditPgEnabled && auditMemoryEnabled) {
    auditWarnings.push('audit.pg 未启用，审计写入内存环形缓冲（重启即失）；生产/非 local 环境必须启用 audit.pg 持久化');
  }
  ```
  仅 warn，不 throw；对照 schedulerToken/fourlibPgUrl/auditToken 在非 local 为空均拒启（`:470-491`）。
- **影响**：本地允许；内网/生产——配置遗漏时平台正常启动，审计只在 1000 条内存环内，重启全丢，合规风险。
- **修复建议**：非 local 且 `audit.pg.enabled=false` 时 fail-fast 拒启（与 facade apiKey/audit token 同口径），除非显式 `audit.allowMemoryDegrade=true` 逃生舱并打醒目 WARN。
- **验证方式**：非 local 置 `audit.pg.enabled=false` 启动，断言 ConfigError；显式逃生舱下启动仅 WARN。

### CR-019 [P2] 存档墓碑 GC 无控制器路由、无定时入口，孤儿载荷长期占存储

- **原编号**：B-18
- **位置**：`archive/workspace-archive.service.ts:270-281`（`gcTombstones`）；`archive/archive.controller.ts` 无对应路由；全 src grep 仅 service/types/store/test 引用
- **证据（静态走查）**：`pruneGenerations` 在归档时触发（`:125`），但墓碑清除 `gcTombstones` 没有 HTTP 端点、没有周期任务调用；MinIO 侧 5xx 删除失败留墓碑，需 GC 跳过旧墓碑。
- **影响**：本地——Local store 磁盘占用慢；内网/生产——MinIO 孤儿对象/墓碑累积，配额（200MB/会话）与存储水位失真。
- **修复建议**：补内部管理端点或周期任务调 `gcTombstones`；墓碑加 TTL；GC 结果进审计/指标。
- **验证方式**：制造一条 5xx 删除失败的墓碑记录，触发 GC 后断言墓碑对象被清除、list 不返回。

### CR-020 [P2] 清单 HMAC 密钥复用 archive.internalToken；密钥轮换后旧代次 manifest 验签失败

- **原编号**：B-19
- **位置**：`archive/archive.module.ts:79`（`manifestSecret: config.archive.internalToken`）
- **证据（静态走查）**：存档签名密钥与内部访问令牌同一配置项；`workspace-archive.service.ts` 验签用当前 secret 重算 digest，不匹配即拒绝纳入候选代次。
- **影响**：本地不涉及；内网/生产——internalToken 轮换后，历史代次 manifest 全部验签失败，恢复旧版本会话被拒（无旧密钥兼容/多密钥窗口）。
- **修复建议**：manifestSecret 独立配置项；轮换时支持多密钥验签窗口（旧密钥列表）；manifest 记录所用密钥 id。
- **验证方式**：用 secret A 打包 → 轮换 secret B → 断言旧代次仍可验签（兼容窗口内）或有明确迁移流程文档。

---

## 7. 管理页后端（`packages/platform-core/src/admin`）

### 模块职责 + 关键文件

- **职责**：门户代理上游的八个 admin 接口鉴权、台账只读、受控动作（会话强制回收、主/派生令牌吊销）；错误码与入参校验。
- **关键文件**：`admin-auth.ts`、`admin.controller.ts`、`admin.module.ts`、`runtime-admin.service.ts`；联动 `src/audit/*`、`src/mcp/{tokens.ts,bind.ts}`。
- **已核对通过（静态走查 + 实测）**：`assertAdminToken` 常量时间比较、空配置 fail-closed；八个接口逐个过 `this.guard(token)`；受控动作仅限两处；令牌台账不出明文/hash/salt；调度器 404 视为已回收、重复吊销 404、本地句柄摘除可重复；全局前缀排除 `admin/(.*)`。实测：无 token 调代理 `GET /api/dsh-admin/runtime/status` → **401 `{"message":"No auth token"}`**。

### CR-021 [P1] 强制回收在调度器不可达时仍返回 `released: true`，前端按成功提示

- **原编号**：F-01
- **位置**：`packages/platform-core/src/admin/runtime-admin.service.ts:128-143`；前端呈现 `client/src/components/DshAdmin/RuntimePage.tsx:75-80`
- **证据（静态走查）**：
  - `forceRelease` 先 `this.sessions.dropHandle(cleanId)` 摘除本地登记（128 行），再 `releaseOnScheduler(cleanId)`（129 行）；调度器不可达时 `releaseOnScheduler` 返回 `{ status: 'unreachable', error }`（199 行），但收尾返回体固定 `released: true`（142 行）：
    ```ts
    return { sessionId: cleanId, released: true, reason: ..., localDropped, scheduler };
    ```
  - 审计落库把该轮记为 `status: 'failure'`（138 行），但 HTTP 200 + `released:true` 已回传门户；`RuntimePage.onSuccess` 无条件 toast「会话 … 已回收」（RuntimePage.tsx:78）。
- **影响**：调度器槽位实际未释放（仍被占用），管理员却看到「已回收」成功提示，暖池水位/排队判断可能误判；本地登记已先摘除，形成「本地无句柄、调度器仍占槽」的不一致态。
- **修复建议**：回收结果按调度器状态区分三态——`released`（调度器确认释放）/ `local-only`（本地摘除、调度器不可达）/ `failed`；HTTP 状态在 `unreachable` 时用 502/503，前端 `onSuccess` 仅在确认释放时提示成功，`local-only` 提示「本地登记已摘除，调度器未确认释放，请稍后重试」。至少在响应体保留 `scheduler.status` 供前端分级呈现（当前已带回，但前端未消费）。
- **验证方式**：mock 调度器不可达（断开 8200 或 resolver 指向死端口）→ 调 `POST /admin/runtime/sessions/:id/release`，断言响应 `released` 为 false 或状态码非 2xx；前端断言此时不弹成功 toast。补一条 `runtime-admin.service` 单测覆盖 unreachable 分支。
- **同文件联动**：CR-004 途径②（强制回收不清适配器 registry）同指 `runtime-admin.service.ts:128-129`，建议与本条同批修改。

### CR-022 [P2] 管理页后端无专属单元测试；入参仅做 `typeof string` 判断，无长度/字符集约束

- **原编号**：F-08
- **位置**：`packages/platform-core/src/admin/`（目录下无 `*.test.ts`）；`admin.controller.ts:55-59`、`:94`、`:103`
- **证据（静态走查）**：`reason` 仅判 `typeof body?.reason === 'string'`，无长度上限；`sessionId`/`tokenId` 仅 `trim()`，无字符集/长度白名单；`src/admin` 目录四个源文件，测试由 audit/mcp/facade 侧间接覆盖。
- **影响**：超长 reason 写入审计 payload；畸形 id 直达调度器/令牌库；admin 控制器分支（404 已吊销、空 id 400）无回归护栏。
- **修复建议**：加轻量校验（reason ≤ 500 字符；id 匹配 `[A-Za-z0-9._:-]{1,64}`）；补 `admin.controller` / `runtime-admin.service` 单测（鉴权失败、空 id、已吊销 404、调度器 404/5xx/不可达分支）。
- **验证方式**：vitest 新增 admin 用例全绿；畸形入参返回 400 而非直达下游。

### CR-023 [P2] 管理端错误体格式与门面不一致：Nest 默认 `{statusCode,message}` vs 门面 `{error:{code,message}}`

- **原编号**：F-09
- **位置**：`packages/platform-core/src/admin/admin-auth.ts:19-22`（UnauthorizedException）；门面 `facade/facade.controller.ts:77`
- **证据（静态走查）**：admin 侧抛 Nest 标准异常，全局无 exception filter（`app.module.ts` 未注册），序列化体为 `{statusCode,message}`；门面 401 体为 `{error:{code:'UNAUTHORIZED',message}}`。前端管理页只按 HTTP 状态码分支（`dshAdmin.ts:26-33`），未解析体，当前不影响渲染。
- **影响**：两套错误契约并存，后续若前端按 `error.code` 统一处理会踩空；跨模块排障口径不一。
- **修复建议**：统一错误体信封（建议 `{error:{code,message}}`），或在代理层把上游体规整成门户约定形状。
- **验证方式**：分别 401 调门面与 admin 代理，断言错误体结构一致；前端错误解析单测覆盖两种来源。

### CR-024 [P2] `forceRelease` 对空 id 抛 `BadGatewayException`（502），语义应为 400

- **原编号**：F-11
- **位置**：`runtime-admin.service.ts:125-127`
- **证据（静态走查）**：`cleanId` 为空时 `throw new BadGatewayException('sessionId 不能为空')`，HTTP 502；入参校验类错误应为 400。
- **影响**：错误码语义误导排障（502 表示上游问题，此处是请求本身非法）；代理层把 502 归类为上游不可达。
- **修复建议**：改 `BadRequestException`；控制器层在调 service 前先校验 id。
- **验证方式**：空 id 请求断言 400；单测覆盖。

---

## 8. 门户前端（`packages/portal/librechat`）

### 模块职责 + 关键文件

- **职责**：二开门户四页管理界面、代理 `/api/dsh-admin/*` 出站、懒加载与路由、能力/角色入口呈现、台账类型契约。
- **关键文件**：`api/server/routes/dshAdmin.js`；`client/src/components/DshAdmin/*`；`client/src/data-provider/dshAdmin.ts`；`client/src/routes/index.tsx`；`client/src/hooks/Nav/useUnifiedSidebarLinks.ts`；`librechat.yaml`。
- **已核对通过（静态走查 + 实测）**：代理鉴权闭环 `router.use(requireJwtAuth, requireAdminAccess)`，无 token 实测 401；上游 `baseUrl`/`adminToken` 仅环境变量读取、未配置 fail-closed 503；路径参数 `encodeURIComponent`；出站不带浏览器 Cookie、不回写上游响应头；懒加载 `importWithRecovery`；审计查询参数 snake_case 对齐；四套台账前后端类型逐字段一致；framer-motion@12.40.0 产物齐全（`dist/es` 326 文件、`dist/cjs` 齐备）；fork 内自定义源码与 `librechat.yaml` 无明文密钥。

### CR-025 [P2] 代理出站未做查询参数白名单、请求体/响应体大小限制，超时配置在模块加载期固化

- **原编号**：F-02
- **位置**：`api/server/routes/dshAdmin.js:21`、`:39-40`、`:53-55`、`:66-72`
- **证据（静态走查）**：超时常量 `REQUEST_TIMEOUT_MS` 在模块加载时读取一次（21 行），进程运行期改环境变量不生效；出站查询串直接透传 `req.query`（39 行），无参数名白名单；POST 体直接 `JSON.stringify(req.body ?? {})`（53-55 行），无大小上限；上游响应 `await upstream.text()`（66 行）无体积上限。
- **影响**：已鉴权管理员会话内，恶意/异常页面可放大出站请求或拖慢上游；超大上游响应可占内存。风险限于管理员会话，但属纵深防御缺口。
- **修复建议**：查询参数按各路由白名单 pick（参照前端 `AUDIT_QUERY_MAP` 已列名）；代理层加 body 字节上限（如 256 KB）与响应体上限（如 2 MB，超限截断并 502）；超时改在每次请求时从 `process.env` 读取（保留缺省 10000）。
- **验证方式**：构造超长 query / 超大 body 请求，断言被代理层 400 拒绝；压测上游慢响应，断言超时 abort 生效；单测覆盖参数白名单过滤。

### CR-026 [P2] 前端入口判定用 `role === 'ADMIN'`，服务端守卫用 `ACCESS_ADMIN` 能力，两套口径可能分叉

- **原编号**：F-03
- **位置**：`client/src/hooks/Nav/useUnifiedSidebarLinks.ts:83`；`client/src/components/DshAdmin/DshAdminPage.tsx:35`；服务端 `api/server/routes/dshAdmin.js:75-77`
- **证据（静态走查）**：前端两处都以 `user?.role === 'ADMIN'` 隐藏入口/页面；服务端 `requireCapability(SystemCapabilities.ACCESS_ADMIN)` 独立鉴权。能力体系下，角色与能力可通过 grant 解耦。
- **影响**：若某非 ADMIN 角色被授予 `ACCESS_ADMIN`，前端不显示入口但直访 URL 可被服务端放行（功能可达、入口缺失）；反之若 ADMIN 角色被收走能力，前端显示入口而服务端 403。服务端 fail-closed，不构成未授权访问，但体验与权限口径不一致。
- **修复建议**：前端入口与页面判定统一改为读取已持有的 `ACCESS_ADMIN` 能力（参照 `useInsightsAccessQuery` 的能力探测模式），角色仅作兜底；或在产品口径上明确「ADMIN 角色即 ACCESS_ADMIN」并固化测试。
- **验证方式**：构造 grant 授予非 ADMIN 用户 ACCESS_ADMIN，断言侧栏出现入口；撤回能力后断言页面 403 且不渲染数据。

### CR-027 [P2] 四页文案硬编码中文，未接门户 i18n 体系；侧栏标题绕过类型校验

- **原编号**：F-04
- **位置**：`client/src/components/DshAdmin/*.tsx`（四页全部文案）；`useUnifiedSidebarLinks.ts:85`
- **证据（静态走查）**：页头/卡片/空态/按钮均为中文字面量；侧栏 `title: 'DSH 管理' as unknown as TranslationKeys`，用类型断言绕过 `TranslationKeys` 约束；未新增任何 locale 条目。
- **影响**：后续接多语言或门户语言切换时，管理页不会跟随；断言绕过使 i18n 类型检查失效。
- **修复建议**：文案入 locale json（至少 `zh-CN`），`title` 用合法 `TranslationKeys` 键或新增专用键；本轮若确定只出中文单语，在代码注释中固化「管理页不参与 i18n」口径，去掉 `as unknown as` 断言。
- **验证方式**：`pnpm lint` 通过；切换门户语言（若有）检查管理页文案来源；grep DshAdmin 目录无裸中文 UI 串（或有明确豁免注释）。

### CR-028 [P2] 派生令牌徽标只看 `revokedAt`，忽略 `expiresAt`，过期令牌仍显示「有效」

- **原编号**：F-05
- **位置**：`client/src/components/DshAdmin/McpPage.tsx:164-168`；类型契约 `client/src/data-provider/dshAdmin.ts:194-206`；服务端 `packages/platform-core/src/mcp/tokens.ts:204`（过期即 verify 失败，但台账不标过期）
- **证据（静态走查）**：派生令牌行徽标 `token.revokedAt ? 红 : 绿「有效」`，未比对 `expiresAt`；服务端 `verify` 已判过期（tokens.ts:204），但 `auditExport` 仍原样带出 `expiresAt`。
- **影响**：管理员台账把已过期令牌当有效令牌展示，吊销决策依据失真。
- **修复建议**：前端按 `expiresAt < now` 显示「已过期」（灰/黄），与「已吊销」区分；或服务端台账增加 `status` 字段（active/expired/revoked）由前端消费。
- **验证方式**：构造一条 `expiresAt` 早于当前时间的记录，断言页面不显示绿色「有效」。

### CR-029 [P2] 代理错误消息把上游/底层异常原文回传浏览器

- **原编号**：F-06
- **位置**：`api/server/routes/dshAdmin.js:60-61`、`:72`
- **证据（静态走查）**：`catch` 中 `平台上游不可达：${String(error.message || error)}` 直接进响应体；上游非 2xx 状态与原文 body 原样透传（72 行）。
- **影响**：已鉴权管理员可见内部 fetch 细节（地址、系统报错）；不构成越权，但泄露面偏大。
- **修复建议**：浏览器侧只回分类错误码 + 中文摘要，底层 `error.message` 落门户服务端日志；上游 body 透传前过滤疑似凭据头/字段（当前未回写响应头，风险已较小）。
- **验证方式**：断上游后请求代理，断言响应体不含底层堆栈/系统路径；日志文件可查原始错误。

### CR-030 [P2] 表格用数组下标作 React key；空态/分页边界未做越界保护

- **原编号**：F-07
- **位置**：`client/src/components/DshAdmin/shared.tsx:106-110`；`AuditPage.tsx:28-29`、`:150-151`
- **证据（静态走查）**：`DataTable` 行/单元格 `key={index}`；审计页 `page` 状态在 `total` 收缩后可能落在 `totalPages` 之外（下一页按钮禁用依赖 `page >= totalPages`，但筛选重置外没有自动回跳）。
- **影响**：行顺序变化时 React 复用错 DOM；数据收缩后页码越界出现空白页。
- **修复建议**：行 key 用业务主键（sessionId/tokenId/事件 id）；筛选条件变化或 `page > totalPages` 时自动回第 1 页。
- **验证方式**：交互测试增删行/切筛选，断言无 key 告警；缩结果集后页码回落。

### CR-031 [P2] fork 工作区 `bun.lock` 被删除且未暂存，存在误提交锁文件漂移风险

- **原编号**：F-13
- **位置**：`packages/portal/librechat`（git status：` D bun.lock`）
- **证据（实测：git status）**：`bun.lock` 在基线 `4700c44` 中被跟踪，工作区文件已不存在；未暂存、未提交。fork 工作区仅此一处未暂存删除。
- **影响**：后续 `git add -A` 可能把删除一并提交，造成 lock 漂移；与本轮二开无关。
- **修复建议**：确认删除是否有意；若上游用 `package-lock`/pnpm 而非 bun，应在 fork 基线处理该文件，避免工作区长期挂脏状态。
- **验证方式**：`git status` 干净；`git ls-files bun.lock` 结果与包管理器口径一致。

---

## 9. 桌面壳（`packages/desktop` + `scripts/desktop`）

### 模块职责 + 关键文件

- **职责**：本地开发壳（Electron 主进程/预加载/渲染边界）、启动脚本（TempCopy 判定、产物门禁、崩溃兜底、EPIPE 递归）、自管子进程收口。
- **关键文件**：`src/core-manager.ts`、`src/window-options.ts`、`src/preload.ts`、`src/main.ts`、`src/health.ts`、`src/config.ts`、`src/logger.ts`；`scripts/desktop/start-shell.cmd`、`scripts/desktop/start-shell.ps1`。
- **已核对通过（静态走查 + 实测）**：`nodeIntegration:false`/`contextIsolation:true`/`sandbox:true`；预加载 contextBridge 白名单；崩溃兜底零弹窗（`uncaughtException`/`unhandledRejection` 进 `handleFatal`、防重入标志）；EPIPE 递归空处理器；12 个必需 dist 模块双重校验齐全；TempCopy 非 ASCII/受限会话自动判定；版本号读 `dist/version` 文件，不调 `electron --version`；子进程只收自管 PID 表；就绪判定只看顶层 `ok === true`；`desktop.default.env` 仅回环地址与相对路径。单测：desktop 6 文件 32 用例全绿。
- **专项结论（不阻塞本轮交付）**：① Electron 33 本轮 P0/P1 不强制升大版本——所用 API 均为稳定跨版本接口、无原生 `.node` 模块；升级压力来自安全补丁周期而非代码兼容，打包前在联网打包机核对仍在维护的 Electron 线与 CVE 再锁版本。② 非 ASCII 路径下 `electron --version` 退出码 `0x80000003`（STATUS_BREAKPOINT）已复现，但脚本不调用该命令，TempCopy 自动落 ASCII 临时目录，安装包形态位于 `Program Files` 等 ASCII 路径，不影响壳启动与交付链路。③ P1 安装包未开工属计划内未开工，非代码缺陷；缺 electron-builder 配置、asar/资源收口、离线闭包、干净机装包实测与签名/卸载规则（估算 5–8 人日，x64 压缩约 187 MiB / 解包约 243 MiB）。

### CR-032 [P2] 临时目录/受限会话路径追加 `--no-sandbox`，Chromium 沙箱被全局关闭

- **原编号**：F-12
- **位置**：`scripts/desktop/start-shell.ps1:259`；窗口安全基线 `src/window-options.ts:28-32`
- **证据（静态走查）**：TempCopy 分支 `$LaunchArgs.Add('--no-sandbox')`；`webPreferences` 仍为 `nodeIntegration:false / contextIsolation:true / sandbox:true`，但命令行 `--no-sandbox` 会禁用 Chromium 系统级沙箱。
- **影响**：在受限会话/非 ASCII 路径下，渲染进程失去 OS 沙箱兜底；本壳等待页为自包含 data URL、不加载远端内容，当前暴露面有限，但该开关应严格限定触发条件并留痕。
- **修复建议**：保留判定但在日志与文档写明「仅受限会话启用」；评估能否用 `--sandbox` 显式路径/用户目录规避，避免全局 no-sandbox；打包后在正常桌面环境默认不带该开关。
- **验证方式**：ASCII + 非受限会话启动，断言命令行无 `--no-sandbox`；受限会话启动断言带开关且日志有判定依据。

### CR-033 [P2] 进程身份匹配用「文件名 basename」放宽，存在 PID 复用误杀的理论面

- **原编号**：F-14
- **位置**：`src/core-manager.ts:57-67`、`:408-421`
- **证据（静态走查）**：`matchesIdentity` 在命令行不含完整入口标记时，退回 `cmd.includes(basename)`（66 行）；直拉模式已持有 ChildProcess 句柄直接 `child.kill()`（401-405 行），脚本模式才走身份校验。
- **影响**：basename（如 `main.js`）较宽松，PID 复用场景下可能匹配到同名入口的其它 node 进程。当前 fail-safe 方向是「查不到/查不符就不杀」，风险有限。
- **修复建议**：身份匹配优先完整入口绝对路径；basename 仅作二次确认且要求同时匹配 node 进程名 + 工作目录；匹配失败记 WARN 不杀。
- **验证方式**：构造同名不同路径的 node 进程，断言停止自管进程时不误杀对方；`core-manager.test.ts` 补 basename 冲突用例。

---

## 10. 部署清单（`deploy/`）

### 模块职责 + 关键文件

- **现状**：`deploy/scheduler/` 7 个 yaml（namespace/rbac/config/secret/pvc/scheduler/warmpool 占位）；`deploy/engine/Dockerfile` + `patch.yml`。
- **关键文件**：`deploy/scheduler/00-namespace.yaml`、`01-rbac.yaml`、`02-config.yaml`、`03-secret.yaml`、`04-data-pvc.yaml`、`05-scheduler.yaml`、`warmpool-deployment.yaml`；`deploy/engine/Dockerfile`。
- **已核对通过（静态走查）**：调度器单写 PVC（Recreate 策略、`/data` 挂载、2Gi PVC）；RBAC 最小权限（Deployment/scale、pods、services、endpoints 限定 dsh-engine 命名空间）；调度器探针/资源齐全。

### CR-034 [P0] 清单缺 platform-core 常驻 Deployment/Service、缺门户 LibreChat、缺 MongoDB、缺 MinIO；本仓无法独立部署平台

- **原编号**：B-20
- **位置**：`deploy/` 全目录（`Get-ChildItem deploy -Recurse -File` 仅 7 个 yaml + 1 Dockerfile + 1 patch.yml）；grep `platform-core|portal|librechat|mongo|minio` 在 deploy 下 0 命中
- **证据（实测：目录枚举 + grep）**：
  ```text
  00-namespace.yaml  01-rbac.yaml  02-config.yaml  03-secret.yaml
  04-data-pvc.yaml   05-scheduler.yaml  warmpool-deployment.yaml
  engine/Dockerfile  engine/patch.yml
  ```
  无 platform-core 工作负载、无门户二开清单、无 MongoDB（LibreChat 会话/用户库）、无 MinIO（存档后端）。
- **影响**：本地——进程直跑不依赖清单；内网/生产——从本仓交付物无法拉起完整平台；平台/门户/数据库任一缺失即阻断上线。
- **修复建议**：补齐 platform-core Deployment/Service（探针、资源限制、config 引用、Secret 引用、PVC 或空盘策略）、LibreChat 清单（含 Mongo URI、JWT/CREDS 密钥 Secret）、MongoDB 与 MinIO 清单或外置依赖声明；明确哪些由内网既有栈提供。
- **验证方式**：干净环境按 `deploy/` 清单 `kubectl apply -f` 后，`/healthz`(platform)、门户 3080、Mongo 就绪探针、MinIO 健康均 200；MANIFEST 列出全部工作负载。

### CR-035 [P1] Secret 覆盖面缺口：仅调度器 token 有清单；facade/audit/mcp/archive/四库 PG 凭据无 Secret 定义

- **原编号**：B-21
- **位置**：`deploy/scheduler/03-secret.yaml`（仅 `scheduler-token`）；对照 `config.loader.ts` 非 local 守卫所需键：facade.apiKey、audit.ingestToken/adminToken、mcp.fragment.hmacSecret、archive.internalToken、archive AK/SK、fourlib.pg.url、engine.schedulerToken
- **证据（静态走查）**：03-secret.yaml 只含 `token` 一键；05-scheduler.yaml `secretKeyRef` 仅引用该键（`:40-46`，`optional:false` fail-fast）。其余凭据在仓内无对应 Secret 清单/下发说明。
- **影响**：本地——env 占位；内网/生产——部署时凭据来源靠人工口口相传；漏注入时平台按守卫拒启（部分键）或裸奔（memory 缓冲等弱守卫面，见 CR-018）。
- **修复建议**：补一张 `platform-secret.yaml`（或 K8s Secret 模板，值留空由内网填），覆盖上述全部键；prod overlay 引用；清单注明轮换方式。
- **验证方式**：非 local 启动逐键断言缺失即拒启；`kubectl get secret -n dsh-platform` 含全部凭据键。

### CR-036 [P1] 配置/镜像硬编码测试 VM 地址与仓库；无生产 overlay 清单

- **原编号**：B-22
- **位置**：`deploy/scheduler/05-scheduler.yaml:31`（`192.168.66.10:30002/myapps/dsh-scheduler:node24-v2`）；`02-config.yaml:20`（`EXTERNAL_HOST=192.168.66.10`）、`:25`（`IMAGE=192.168.66.10:30002/.../dsh-engine:phase1-v1`）；`deploy/engine/Dockerfile:17`（`ARG DSH_BASE_IMAGE=192.168.66.10:30002/...`）
- **证据（静态走查）**：上述地址为测试 VM（192.168.66.10:30002）；`config/prod.yaml` 存在但无对应 k8s 清单引用；生产 Harbor 为 `192.168.11.50:30090/weknora`（项目口径），清单未做参数化占位。
- **影响**：本地不涉及；内网/生产——直接 apply 测试清单会把负载指到测试 VM 仓库/地址；生产环境必须人工改清单，易漏。
- **修复建议**：清单地址/镜像全部走 ConfigMap/环境变量占位（`$(REGISTRY)/$(NAMESPACE)/$(IMAGE):$(TAG)`）；补 prod overlay 清单骨架；Dockerfile 构建参数默认值标注"仅测试 VM"。
- **验证方式**：grep deploy 无 `192.168.66`；生产 overlay 变量全部有默认占位与注入说明。

### CR-037 [P2] 镜像内固化公网 ark 端点；物理隔离环境需覆盖 patch

- **原编号**：B-23
- **位置**：`deploy/engine/patch.yml:14`（`baseURL: https://ark.cn-beijing.volces.com/api/v3`）；模型 `doubao-seed-evolving`（`:16`、`:23`）
- **证据（静态走查）**：patch.yml 随镜像 COPY（Dockerfile:33）；内网生产与互联网物理隔离，该公网地址不可达。
- **修复建议**：生产 patch 走挂载覆盖（`DSH_PATCH_PATH` 指向内网 patch）或配置层注入 provider baseURL；清单提供内网 patch 模板。
- **验证方式**：离线 Pod 内 `curl` 该 baseURL 不通；覆盖内网 patch 后首轮 turn 走内网模型端点。

---

## 11. 脚本与兼容性（`scripts/`、`packages/portal/scripts/`、`packages/desktop`）

### 模块职责 + 关键文件

- **职责**：本地/VM 部署、探针、仿真、审计/四库 PG 迁移与 E2E、桌面壳启动脚本。
- **关键文件**：`scripts/k8s/warmpool_scheduler_probe.py`、`scripts/k8s/scheduler_autoscale_verify.py`、`scripts/audit/pg-*.py`、`scripts/fourlib/pg-*.py`、`scripts/rollback-platform-core-to-mock.ps1`、`packages/portal/scripts/start-local.ps1`、`scripts/desktop/start-shell.cmd`、`scripts/desktop/start-shell.ps1`。
- **已核对通过（静态走查 + 实测）**：`*.local.env` 忽略规则命中（`config/scheduler.local.env`、`config/admin.local.env` 未被 git 跟踪；`config/local.env` 被跟踪但无凭据行）；生产内网地址（192.168.11.x / onestack / 30090）在自研源码与 scripts 中无命中；`start-shell.cmd` 显式调 `powershell.exe` 5.1 并 `chcp 65001`；`start-shell.ps1` 首三字节 `EF BB BF`。

### CR-038 [P2] 两个交付 ps1 无 UTF-8 BOM，5.1 下存在中文解码错乱风险（已上报问题：驳"26 个"数量口径，认残余风险）

- **原编号**：B-24 + F-16（BOM/编码面合并；F-16 的路径面见 CR-039）
- **位置**：`packages/portal/scripts/start-local.ps1`、`scripts/rollback-platform-core-to-mock.ps1`
- **证据（实测：字节扫描）**：
  - 后端 A9：全仓 47 个 `.ps1`（排除 node_modules）读首三字节，**BOM=1，无 BOM=46**；排除 `_probe/`、`.tmp/`、`delivery/` 归档后，交付侧无 BOM 仅 2 个：`start-local.ps1`（非 ASCII 455）、`rollback-platform-core-to-mock.ps1`（非 ASCII 654）；`scripts/desktop/start-shell.ps1` 有 BOM（`EF BB BF`）。
  - 本机独立扫描（排除 node_modules/delivery/.tmp）：共 43 个 ps1，42 个无 BOM；"含非 ASCII 且无 BOM" 18 个，其中 **2 个在交付源码目录**（上述两份），16 个在 `_probe/`。
- **最终口径与依据**：上报"26 个无 BOM ps1 在 5.1 下中文语法错"的**数量口径驳回**——混入了探针/归档产物；交付源码目录内仅上述 2 份。定性：`start-local.ps1:1` 有 `#Requires -PSEdition Core`，pwsh-only，5.1 直接拒绝运行而非语法错；`rollback-platform-core-to-mock.ps1` 无 `#Requires`、无 BOM、654 个非 ASCII 字符，在 Windows PowerShell 5.1（ANSI/GBK 解码）下存在中文串/注释解码错乱、多字节尾字节误并引号导致解析失败的风险。**本轮无 5.1 环境，标未复现**。
- **影响**：本地 pwsh7 不受影响；内网若用 5.1 跑回滚脚本可能解析失败。
- **修复建议**：两个交付 ps1 统一存 UTF-8 BOM（与 `start-shell.ps1` 对齐）；回滚脚本补 `#Requires -PSEdition Core` 或做 5.1 兼容改写。
- **验证方式**：字节首三字节 `EF BB BF`；在 5.1 下 `powershell -NoProfile -File <script> -DryRun` 解析通过无中文乱码报错。

### CR-039 [P2] 本地脚本硬编码工具链路径与 Node 小版本、Mongo 数据目录，不可移植

- **原编号**：B-25 + F-16（路径/可移植面合并）
- **位置**：`packages/portal/scripts/start-local.ps1:46`（node 便携路径 `D:\DoubaoRepo\tools\node24\node-v24.22.3-win-x64\node.exe`）、`:58`（dbpath `D:\DoubaoRepo\tools\mongodb-data`）；`scripts/rollback-platform-core-to-mock.ps1:35`（node 路径）、`:40`（git 路径）
- **证据（静态走查）**：本机实际便携 node 为 `D:\DoubaoRepo\tools\node-v24.11.0-win-x64\node.exe`，脚本内 `node-v24.22.3-win-x64` 为旧路径；换机器/换工具链目录即失效。
- **影响**：本地——换路径/换机后脚本起不来；内网交付包——硬编码开发者本机路径不可移植。该脚本仅本地开发用，不进交付包。
- **修复建议**：路径走环境变量/脚本同级探测（`where.exe node`、相对 `tools/` 目录，参照桌面 `Resolve-NodeExe`），缺失时给清晰报错；dbpath 放脚本参数或 `%LOCALAPPDATA%`；Node 解析改走 `DSH_NODE_HOME` 环境变量 + 仓库相对 `tools/node-*` 通配。
- **验证方式**：在不含 `D:\DoubaoRepo` 的干净用户目录跑脚本 DryRun，断言按探测/环境变量找到 node；`pwsh -File` 中文文案不乱码。

### CR-040 [P2] 开发/测试共享口令与令牌入库（已上报问题：认；范围限于测试值，非生产凭据）

- **原编号**：B-26
- **位置**：`docs/scheduler-phase1.md:39,:45,:51,:239,:242`（`<SCHEDULER_TOKEN>`）；`docs/scheduler-phase1-receipt.md:171`；`scripts/k8s/warmpool_scheduler_probe.py:36`（默认 `SCHED_TOKEN=<SCHEDULER_TOKEN>`）；`scripts/audit/pg-audit-item10-vm.py:17`、`scripts/fourlib/pg-e2e-vm.py:23`、`scripts/fourlib/pg-gateway-vm.py:23`、`scripts/fourlib/pg-migrate-vm.py:17`（默认 `VM_PASS=<VM_PASSWORD>`）；`scripts/k8s/scheduler_autoscale_verify.py`（VM PWD 默认）
- **证据（实测：grep 扫描）**：上述值为测试 VM / Phase1 仿真共享值；真实生产凭据在被忽略的 `*.local.env`（`config/scheduler.local.env`、`config/admin.local.env`，`.gitignore` 命中 `*.local.env`），未入库；`config/local.env` 被跟踪但无凭据行（已核对）。
- **影响**：本地/测试低风险；内网——若生产沿用同名/同值 token 则泄露面扩大；测试 VM 口令随仓扩散。
- **修复建议**：文档与脚本默认值改占位（`__SET_VIA_ENV__`），真实值走环境变量；回收测试 VM 口令；交付包剔除 probe 脚本内默认口令。
- **验证方式**：grep 交付源码/文档无 `<VM_PASSWORD>`、无 `<SCHEDULER_TOKEN>` 字面量；缺环境变量时脚本拒绝使用默认口令。

---

## 12. 提交重建完整性（工作区 96 脏文件 × §13.5 归属表）

### 模块职责 + 核对方法

- **方法**：`git status --porcelain=v1 -uall` 分列 `M`（已跟踪修改）与 `??`（未跟踪）；对每个未跟踪源码 basename 在 HEAD 树 `git grep` 反查引用；已修改跟踪文件的 import 逐项对账；tsc 工作态编译作辅助证据（不等于重建验证）。归属表：`_probe/management-page/回执.md` §13.5。
- **工作态编译（单测/实测）**：三包 tsc（TMP→.tmp）platform-core EXIT=0 diagnostics=0、scheduler EXIT=0、engine-bridge EXIT=0；但工作态含未跟踪文件，不等于干净检出重建通过。定向单测：审计 8 用例、调度器池/扩缩 37 用例、MCP/远端 27 用例全绿。
- **结论**：仅从 commit（HEAD）重建，HEAD 树自身自洽，但**不含工作态已落地的半数功能**；若把已修改跟踪文件提交、却漏提下列未跟踪文件，编译期即断链。

### CR-041 [P0] 提交缺件清单：18 项未跟踪源码必须随主提交同批入库，否则干净检出编译断链

- **原编号**：B-27
- **位置**：见下表；引用关系经 Grep 实证
- **证据（实测：HEAD 反查）**：`git grep <basename> HEAD -- packages` 对下列未跟踪 basename 均 0 命中；工作态 import 实证：

| # | 未跟踪源码文件（必须入库） | 引用它的已修改跟踪文件（工作态） |
|---|---|---|
| 1 | `packages/platform-core/src/mcp/bind-service.ts`（+ `bind-service.test.ts`） | `session/session.module.ts:13`、`mcp/bind.controller.ts` |
| 2 | `packages/platform-core/src/mcp/bind.controller.ts`（+ `bind.controller.test.ts`） | `session/session.module.ts:18` |
| 3 | `packages/platform-core/src/mcp/patch-synth.ts` | `mcp/bind-service.ts`（合成调用） |
| 4 | `packages/platform-core/src/gateway/context-prompt.ts` | `session/session.service.ts:10`、`:125` |
| 5 | `packages/platform-core/src/gateway/remote-fourlib-client.ts` | `gateway/gateway-factory.ts:15`、`remote-fourlib-ports.ts` |
| 6 | `packages/platform-core/src/gateway/remote-fourlib-ports.ts`（+ `remote-fourlib.test.ts`） | `gateway/gateway-factory.ts:16`、`:54-56` |
| 7 | `packages/platform-core/src/audit/prune.ts` | 独立 CLI 入口；`audit.service.prune()` 被其调用 |
| 8 | `packages/scheduler/src/pool/autoscaler.ts`（+ `autoscaler.test.ts`） | `pool/pool-service.ts`（工作态 import） |
| 9 | `packages/engine-bridge/src/mcp/mcp-runtime.ts` | `main.ts:6`、`runner.ts:13` |
| 10 | `packages/engine-bridge/src/mcp/bind-service.ts` | `http-server.ts:5`、`mcp-runtime.ts` |
| 11 | `packages/engine-bridge/src/mcp/bind.ts` | `http-server.ts:6`、`mcp-runtime.ts` |
| 12 | `packages/engine-bridge/src/mcp/fragment.ts` | `mcp-runtime.ts`/`bind-service.ts` |
| 13 | `packages/engine-bridge/src/mcp/tokens.ts` | `mcp-runtime.ts` |
| 14 | `packages/engine-bridge/src/mcp/nonce-store.ts` | `mcp-runtime.ts` |
| 15 | `packages/engine-bridge/src/mcp/intersection.ts` | `mcp-runtime.ts` |
| 16 | `packages/engine-bridge/src/mcp/audit.ts` | `mcp-runtime.ts` |
| 17 | `packages/engine-bridge/src/mcp/patch-synth.ts`（+ `patch-synth.test.ts`） | `runner.ts:15`、`mcp-runtime.ts` |
| 18 | `packages/engine-bridge/src/bind.http.test.ts` | 测试自包含 |

- **联动必须同批提交的已修改跟踪文件（摘关键）**：`session/session.module.ts`、`session/session.service.ts`、`gateway/gateway-factory.ts`、`gateway/gateway.ts`、`gateway/gateway.module.ts`、`pool/pool-service.ts`、`engine-bridge/src/http-server.ts`、`engine-bridge/src/main.ts`、`engine-bridge/src/runner.ts`、`mcp/bind.ts`、`mcp/mcp.module.ts`、`config/config.loader.ts`、`config/base.yaml`。
- **影响**：本地——工作区完整，tsc 0 错；内网/交付——漏提任一 #1-#17，干净检出后 `tsc` 报模块找不到；功能面表现为 MCP 绑定链、四库远端、上下文注入、自动扩缩、审计清理整块缺失。
- **修复建议**：提交前按上表逐项 `git add`；CI/交付脚本跑一次 `git clean -ndx` 核对未跟踪清单后再 `tsc -p tsconfig.build.json` 三包全过。
- **验证方式**：`git ls-files` 含上表 18 项；干净 clone（或 `git checkout HEAD -- .` 后补未跟踪文件清单）三包 tsc 0 错；vitest 定向用例全绿。

### 工作态并行改动归属核对（对照 §13.5）

| §13.5 条目 | 工作态落点 | 入库状态 | 本轮核对结论 |
|---|---|---|---|
| audit prune | `audit/prune.ts`（??）、`audit.service.ts:192-199`（M） | 未入库 | 漏提即无保留清理入口（CR-017/CR-041 #7） |
| payload 脱敏 | `audit.service.ts:11-29,87,120`（M） | 改动未提交；HEAD 无 sanitize/redact（已 `git show` 实证 0 命中） | 漏提交则审计落明文 |
| gateway 四库远端 | `remote-fourlib-client/ports.ts`（??）、`gateway-factory.ts`（M） | 未入库 | 漏提编译断链（CR-010/CR-041 #5,#6） |
| mcp.bind 白名单 | `bind-service.ts/bind.controller.ts/patch-synth.ts`（??）、`bind.ts/mcp.module.ts`（M） | 未入库 | 漏提编译断链（CR-012/CR-041 #1-#3） |
| 四库上下文注入 | `context-prompt.ts/context-view.ts/compressor.ts`（??/M）、`session.service.ts`（M） | 未入库 | 漏提编译断链（CR-041 #4） |
| 桥 env 白名单 | `runner.ts:34`（M） | 未入库 | 漏提交则旧镜像/重建镜像 MISSING_CREDENTIAL（CR-005） |

### Phase 2 十条阻断独立复评口径（本轮仅代码走查，运行时复评未发生）

> 任务要求复核"Phase 2 十条阻断独立复评始终未真正发生"——**认**：backlog §0.1 十条均标"已修，待复评"，本轮未在真引擎/真 PG/真 MinIO/真 MCPHub 下逐条复跑；下表为代码走查结论，不等同复评通过。

| 编号 | 走查结论 | 依据位置 | 运行时缺口 |
|---|---|---|---|
| BLK-1 internal 三端点零鉴权 | 代码认：三端点统一 `X-Internal-Token`，空值 fail-closed | `session.controller.ts` 三端点 assertInternalToken | 未活体 401 复测 |
| BLK-2 主体身份可伪造 | 代码认：principal 由 API key hash 派生 | `facade.controller.ts:86-91` | 未跨账号越权实测 |
| BLK-3 断连取消不生效 | 代码认：close 订阅 + AbortController；adapter finally 清忙锁 | `facade.controller.ts`、`dsh-bridge.adapter.ts:305-311` | 未断连实测子进程退出 |
| BLK-4 四库归属缺失 | 部分认：PG provider + 归属表在；远端归属靠服务端 | `fourlib/pg-ownership.ts`、`remote-fourlib-client.ts` | 未接真 PG/远端 |
| BLK-5 召回不复核 ctx | 部分认：本地通路 `isHitInScope`；远端无二次兜底 | `gateway/context-view.ts`、`remote-fourlib-client.ts` | 真 mnemon 未接（B 类） |
| BLK-6 恢复半写残留 | 代码认：staging+size+原子 rename+回退 | `workspace-archive.service.ts` | 未 MinIO E2E |
| BLK-7 MinIO prune 吞错 | 代码认：await+404 成功+5xx 墓碑 | `minio-archive-store.ts` | 未真 MinIO 联调 |
| BLK-8 片段可重放 | 代码认：nonce 一次性消费；顺序边角见 CR-015 | `mcp/fragment.ts`、`bind-service.ts:109-117` | 多副本 nonce 共享未验证 |
| BLK-9 同会话并发 turn | 部分认：进程内 409；全局并发/排队未做 | `bind-service.ts:66-68`、`pool-service.ts` | 多实例并发未验（backlog 自认） |
| BLK-10 open 失败池泄漏 | 代码认：open catch best-effort release 恰好一次 | `dsh-bridge.adapter.ts:130-136` | 未故障注入实测 |

---

## 附录 A：全量问题索引表

| CR-ID | 原 ID | 级别 | 模块 | 位置 | 一句话 |
|---|---|---|---|---|---|
| CR-001 | B-01 | P1 | 门面 | `facade/facade.controller.ts:166` | 门面收尾关闭失败被 `.catch(()=>undefined)` 全静默，与 release 泄漏叠加 |
| CR-002 | F-15 | P2 | 门面 | `shared/src/engine/types.ts:88`；`shared/src/facade/openai.ts:253-273` | finish_reason 透传 `error`/`cancelled` 非标准枚举，出口未归一 |
| CR-003 | B-02 | P1 | 引擎适配与桥 | `engine/dsh-bridge.adapter.ts:152-166` | close 抛错时 release 不执行，调度器槽位残留靠 TTL 兜底 |
| CR-004 | B-03 | P2 | 引擎适配与桥 | `engine/dsh-bridge.adapter.ts:334-346`；`admin/runtime-admin.service.ts:128-129` | healthz 空 registry 回退探测 + TypeError 原文外露，归因未坐实 |
| CR-005 | B-04 | P0 | 引擎适配与桥 | `engine-bridge/src/runner.ts:27-36` | `DOUBAO_API_KEY` 透传改动未入库，重建镜像必现 MISSING_CREDENTIAL |
| CR-006 | B-05 | P2 | 引擎适配与桥 | `engine-bridge/src/main.ts:28-37` | SIGTERM 不清理在端子进程/进程组，5s 强退可能留孤儿 |
| CR-007 | B-06 | P2 | 引擎适配与桥 | `engine-bridge/src/http-server.ts:107/159/215` | 会话主链路端点无内部 token，边界全靠网络策略 |
| CR-008 | B-07 | P1 | 调度器 | `scheduler/src/store/state-store.ts:72-80`；`deploy/scheduler/05-scheduler.yaml:12-13` | 状态依赖单副本 PVC 文件，无选主/状态外置，双份状态靠 TTL 兜底 |
| CR-009 | B-08 | P2 | 调度器 | `scheduler/src/k8s/manifests.ts:41-50` | 暖池 Deployment 无 livenessProbe，假死 Pod 不自动重启 |
| CR-010 | B-09 | P1 | 四库与 gateway | `gateway/gateway-factory.ts:15-16,40-58` | 远端四库/上下文注入未跟踪文件，漏提交即编译断链 |
| CR-011 | B-10 | P2 | 四库与 gateway | `gateway/remote-fourlib-client.ts:79-147,191-198` | 远端条目归属复核在服务端，本层无越界二次兜底 |
| CR-012 | B-11 | P1 | MCP | `engine/dsh-bridge.adapter.ts`；`shared/src/engine/types.ts`；`mcp/bind-service.ts:80-91` | 平台绑定记录未推送桥，双写与 per-turn patch 链路未接线 |
| CR-013 | B-12, F-10 | P2 | MCP | `mcp/tokens.ts:65,151`；`mcp/bind.ts:51`；`mcp/nonce-store.ts:38-105` | 令牌/绑定/nonce 纯内存：重启失效且吊销/过期记录无淘汰 |
| CR-014 | B-13 | P2 | MCP | `mcp/patch-synth.ts:104-107` | patch 中 tokenRef/allowedTools 仅注释，凭据解析与工具裁剪未落地 |
| CR-015 | B-14 | P2 | MCP | `mcp/bind-service.ts:109-123` | 前置校验失败时 nonce 已消费，合法片段无法重试 |
| CR-016 | B-15 | P1 | 审计与归档 | `audit/audit.service.ts:103-126` | PG 写故障时审计事件静默丢弃，无内存兜底/重试/告警 |
| CR-017 | B-16 | P1 | 审计与归档 | `audit/prune.ts:9-32`；`package.json`；`deploy/` | 审计保留期清理无调度入口，表无限增长 |
| CR-018 | B-17 | P1 | 审计与归档 | `config/config.loader.ts:459-463,493-497` | 非 local 审计 PG 关闭仅 WARN 不拒启，可带内存缓冲上线 |
| CR-019 | B-18 | P2 | 审计与归档 | `archive/workspace-archive.service.ts:270-281`；`archive/archive.controller.ts` | 墓碑 GC 无路由/定时入口，孤儿载荷长期占存储 |
| CR-020 | B-19 | P2 | 审计与归档 | `archive/archive.module.ts:79` | manifest 签名密钥复用 internalToken，轮换后旧代次验签失败 |
| CR-021 | F-01 | P1 | 管理页后端 | `admin/runtime-admin.service.ts:128-143`；`RuntimePage.tsx:75-80` | 调度器不可达仍返回 released:true，前端误报回收成功 |
| CR-022 | F-08 | P2 | 管理页后端 | `admin/`（无 `*.test.ts`）；`admin.controller.ts:55-59,94,103` | admin 无专属单测，入参无长度/字符集约束 |
| CR-023 | F-09 | P2 | 管理页后端 | `admin/admin-auth.ts:19-22`；`facade/facade.controller.ts:77` | 管理端与门面错误体信封不一致 |
| CR-024 | F-11 | P2 | 管理页后端 | `runtime-admin.service.ts:125-127` | 空 id 抛 502，语义应为 400 |
| CR-025 | F-02 | P2 | 门户前端 | `api/server/routes/dshAdmin.js:21,39-40,53-55,66-72` | 代理无参数白名单/大小上限，超时加载期固化 |
| CR-026 | F-03 | P2 | 门户前端 | `useUnifiedSidebarLinks.ts:83`；`DshAdminPage.tsx:35`；`dshAdmin.js:75-77` | 前端 role===ADMIN 与服务端 ACCESS_ADMIN 能力两套口径 |
| CR-027 | F-04 | P2 | 门户前端 | `client/src/components/DshAdmin/*.tsx`；`useUnifiedSidebarLinks.ts:85` | 四页文案硬编码中文，侧栏标题绕过 i18n 类型校验 |
| CR-028 | F-05 | P2 | 门户前端 | `McpPage.tsx:164-168`；`data-provider/dshAdmin.ts:194-206`；`mcp/tokens.ts:204` | 令牌徽标忽略 expiresAt，过期仍显示有效 |
| CR-029 | F-06 | P2 | 门户前端 | `api/server/routes/dshAdmin.js:60-61,72` | 代理把上游/底层异常原文回传浏览器 |
| CR-030 | F-07 | P2 | 门户前端 | `DshAdmin/shared.tsx:106-110`；`AuditPage.tsx:28-29,150-151` | 数组下标作 React key；页码收缩后不回落 |
| CR-031 | F-13 | P2 | 门户前端 | `packages/portal/librechat`（` D bun.lock`） | bun.lock 删除未暂存，有误提交锁漂移风险 |
| CR-032 | F-12 | P2 | 桌面壳 | `scripts/desktop/start-shell.ps1:259`；`src/window-options.ts:28-32` | 受限/TempCopy 路径全局追加 --no-sandbox 关 Chromium 沙箱 |
| CR-033 | F-14 | P2 | 桌面壳 | `src/core-manager.ts:57-67,408-421` | 进程身份退回 basename 匹配，PID 复用有误杀理论面 |
| CR-034 | B-20 | P0 | 部署清单 | `deploy/` 全目录 | 缺 platform-core/门户/MongoDB/MinIO 清单，无法独立部署 |
| CR-035 | B-21 | P1 | 部署清单 | `deploy/scheduler/03-secret.yaml` | 仅调度器 token 有 Secret，其余凭据无清单/下发说明 |
| CR-036 | B-22 | P1 | 部署清单 | `05-scheduler.yaml:31`；`02-config.yaml:20,25`；`deploy/engine/Dockerfile:17` | 地址/镜像硬编码测试 VM，无生产 overlay 占位 |
| CR-037 | B-23 | P2 | 部署清单 | `deploy/engine/patch.yml:14,16,23` | 镜像固化公网 ark 端点，隔离环境需 patch 覆盖 |
| CR-038 | B-24, F-16 | P2 | 脚本与兼容性 | `packages/portal/scripts/start-local.ps1`；`scripts/rollback-platform-core-to-mock.ps1` | 交付源码仅 2 个无 BOM 含中文 ps1，5.1 解码风险未复现 |
| CR-039 | B-25, F-16 | P2 | 脚本与兼容性 | `start-local.ps1:46,58`；`rollback-platform-core-to-mock.ps1:35,40` | 脚本硬编码本机 node/git/mongo 路径与小版本 |
| CR-040 | B-26 | P2 | 脚本与兼容性 | `docs/scheduler-phase1*.md`；`scripts/k8s/*.py`；`scripts/{audit,fourlib}/*.py` | 测试共享口令/token 入库，默认值未占位化 |
| CR-041 | B-27 | P0 | 提交重建完整性 | 18 项未跟踪源码（见第 12 章表） | 未跟踪源码漏提即干净检出编译断链 |

---

## 附录 B：本地可解清单

> 说明："本地可解"指代码修改、单测、静态断言可在本机完成；标注"（内网复核）"的条目其代码面本地可改，但真机/真库/真集群效果需在内网或 VM 复验。

| CR-ID | 一句话 | 改动文件 | 验收命令 | 建议批次 |
|---|---|---|---|---|
| CR-001 | 门面关闭失败不再全静默，补失败日志/指标并保留审计 | `packages/platform-core/src/facade/facade.controller.ts` | mock 桥 close 500，断言审计存在 failure 记录且门面有告警输出；`vitest run src/facade` | P1 |
| CR-002 | finish_reason 出口归一 OpenAI 词表 | `packages/shared/src/engine/types.ts`、`packages/shared/src/facade/openai.ts` | 构造 `cancelled/error` 断言出站 chunk 为标准值；SSE 帧快照；`vitest run src/facade`（shared） | P2 |
| CR-003 | close 失败路径补 release 兜底，移入必执行段 | `packages/platform-core/src/engine/dsh-bridge.adapter.ts` | 单测 mock 桥 500，断言 release 恰好一次且原始错误不被覆盖；`vitest run src/engine` | P1 |
| CR-004 | 空 registry 不探测 + 回收清 registry + 错误分类不外泄 | `dsh-bridge.adapter.ts`、`admin/runtime-admin.service.ts` | 无会话 GET `/healthz` 断言 `detail=no-active-session`；定向单测 | P2（与 CR-021 同文件，建议同组） |
| CR-005 | 凭据透传改动随主提交入库（镜像/真 turn 验证见附录 C） | `engine-bridge/src/runner.ts` 及 `src/mcp/` 未跟踪文件 | `git show HEAD:.../runner.ts \| Select-String DOUBAO_API_KEY` 现状无命中；入库后 `git ls-files` 含全部桥 mcp 文件；三包 tsc 0 错 | P0（入库面） |
| CR-006 | 桥 shutdown 遍历关闭活动会话/进程组兜底 | `packages/engine-bridge/src/main.ts`、`runner.ts` | 单测覆盖 SIGTERM 清理路径；`vitest run` bridge | P2 |
| CR-007 | 会话主链路补内部 token 校验（NetworkPolicy 复现见附录 C） | `packages/engine-bridge/src/http-server.ts` | 补鉴权后无 token 断言 401；bridge 单测 | P2 |
| CR-008 | 调度器单副本/PVC 备份文档化；多副本选主列入 backlog | 部署文档 + `packages/scheduler`（后置项） | 重建 Pod 后 `/v1/status` 表从 JSON 重建（VM 只读验证） | P1 |
| CR-009 | 暖池容器补 livenessProbe | `packages/scheduler/src/k8s/manifests.ts` | manifest 单测含 livenessProbe；`kubectl describe deploy warmpool` 复核（内网） | P2 |
| CR-010 | 远端四库/上下文注入文件随主提交入库 | `gateway/remote-fourlib-client.ts`、`remote-fourlib-ports.ts`、`context-prompt.ts`（入库）+ 工厂引用 | `git ls-files` 含三项；干净检出 tsc 0 错 | P1（随 CR-041 入库） |
| CR-012 | 平台绑定记录推送桥 / per-turn patch 下传链路接线（真 MCPHub 见附录 C） | `dsh-bridge.adapter.ts`、`shared` 类型、`session.service.ts` | 仿真 MCPHub 下 bind → 桥记录可见 → 工具清单生效；`vitest run src/mcp src/engine` | P1 |
| CR-013 | 内存令牌/绑定/nonce 淘汰清理；持久化方案排期 | `mcp/tokens.ts`、`mcp/bind.ts`、桥 nonce store | 签发→吊销/过期后台账不返回；重启语义单测（持久化落库见附录 C） | P2 |
| CR-015 | nonce 消费顺序调整为令牌校验后，或两阶段预占 | `mcp/bind-service.ts`、`mcp/fragment.ts` | 补"令牌失败后可重试"单测；`vitest run src/mcp` | P2 |
| CR-016 | PG 写失败降级内存/死信，WARN 升级指标 | `audit/audit.service.ts` | mock PG 抛错断言事件入缓冲且未超上限；`vitest run src/audit` | P1 |
| CR-017 | 审计 prune 接入定时任务/CLI script（生产 PG 验证见附录 C） | `packages/platform-core/package.json`、部署清单 CronJob | 手动 prune 删超期行；`retentionDays=0` no-op；`vitest run src/audit` | P1 |
| CR-018 | 非 local 审计 PG 关闭 fail-fast（带逃生舱） | `config/config.loader.ts` | 非 local 关 PG 启动断言 ConfigError；逃生舱仅 WARN；loader 单测 | P1 |
| CR-019 | 墓碑 GC 补内部端点/周期任务（MinIO 联调见附录 C） | `archive/archive.controller.ts`、`workspace-archive.service.ts` | 造墓碑 → GC 后 list 跳过；归档单测 | P2 |
| CR-020 | manifestSecret 独立配置 + 多密钥验签窗口（轮换演练见附录 C） | `archive/archive.module.ts`、`workspace-archive.service.ts`、config | 轮换密钥后旧代次兼容窗口内可验签；归档单测 | P2 |
| CR-021 | 强制回收三态结果与前端成功提示分级 | `admin/runtime-admin.service.ts`、`client/src/components/DshAdmin/RuntimePage.tsx` | 断 8200 调 release 断言非成功态；补 service 单测 unreachable 分支；前端不弹成功 toast | P1 |
| CR-022 | admin 入参校验、补 admin 单测 | `admin/admin.controller.ts`、`admin/runtime-admin.service.ts` | vitest 新增 admin 用例全绿；畸形入参 400 | P2 |
| CR-023 | 错误体信封统一 | `admin/admin-auth.ts`、代理 `dshAdmin.js` | 401/400 响应体结构比对；前端错误解析单测 | P2 |
| CR-024 | 空 id 改 400 | `admin/runtime-admin.service.ts`、`admin.controller.ts` | 空 id 请求断言 400；单测覆盖 | P2 |
| CR-025 | 代理参数白名单/body 与响应体上限/超时运行期读取 | `api/server/routes/dshAdmin.js` | 超长入参 400；慢上游超时 abort；单测覆盖白名单 | P2 |
| CR-026 | 入口/页面判定统一读 ACCESS_ADMIN 能力 | `useUnifiedSidebarLinks.ts`、`DshAdminPage.tsx` | 授予非 ADMIN 能力断言入口出现；撤回后 403 | P2 |
| CR-027 | 管理页 i18n 口径落地或豁免注释 | `client/src/components/DshAdmin/*`、`useUnifiedSidebarLinks.ts` | `pnpm lint` 通过；grep 无裸中文 UI 串（或豁免注释） | P2 |
| CR-028 | 派生令牌过期徽标 | `client/src/components/DshAdmin/McpPage.tsx`（必要时 `mcp/tokens.ts` 台账加 status） | 构造过期记录断言不显示绿色「有效」 | P2 |
| CR-029 | 代理错误原文不落浏览器响应体 | `api/server/routes/dshAdmin.js` | 断上游断言响应体无堆栈/系统路径；原始错误落服务端日志 | P2 |
| CR-030 | 表格 key 用业务主键；页码越界回落 | `DshAdmin/shared.tsx`、`AuditPage.tsx` | 增删行/切筛选无 key 告警；缩结果集页码回落 | P2 |
| CR-031 | 确认 bun.lock 删除意图并清工作区 | `packages/portal/librechat` | `git status` 干净；`git ls-files bun.lock` 与包管理器口径一致 | P2 |
| CR-032 | --no-sandbox 触发条件留痕并评估规避 | `scripts/desktop/start-shell.ps1`、`src/window-options.ts` | ASCII/非受限启动断言无该开关；受限会话带开关且日志有判定依据；desktop 单测 | P2 |
| CR-033 | 进程身份匹配收紧为完整入口路径 | `src/core-manager.ts` | 同名不同路径进程不误杀；`core-manager.test.ts` 补冲突用例；desktop 单测 | P2 |
| CR-036 | 清单地址/镜像变量化占位（生产 overlay 固化见附录 C） | `deploy/scheduler/05-scheduler.yaml`、`02-config.yaml`、`deploy/engine/Dockerfile` | grep deploy 无 `192.168.66`；变量占位与注入说明齐全 | P1 |
| CR-038 | 两个交付 ps1 存 UTF-8 BOM；回滚脚本补 Core 要求 | `packages/portal/scripts/start-local.ps1`、`scripts/rollback-platform-core-to-mock.ps1` | 首三字节 `EF BB BF`；5.1 DryRun 解析通过（5.1 实机待验） | P2 |
| CR-039 | 脚本路径改环境变量/同级探测 | `start-local.ps1`、`rollback-platform-core-to-mock.ps1` | 干净目录 DryRun 找到 node/git；pwsh 中文不乱码 | P2 |
| CR-040 | 文档/脚本默认口令改占位，走环境变量 | `docs/scheduler-phase1*.md`、`scripts/k8s/*.py`、`scripts/{audit,fourlib}/*.py` | grep 交付包无 `<VM_PASSWORD>`/`<SCHEDULER_TOKEN>`；缺 env 拒绝默认口令 | P2 |
| CR-041 | 18 项未跟踪源码同批入库 + 干净检出 tsc 验证（镜像供应链复核见附录 C） | 见第 12 章表 | `git ls-files` 核对；三包 `tsc -p tsconfig.build.json --noEmit` 0 错；定向 vitest 全绿 | P0 |

---

## 附录 C：必须内网解清单

| CR-ID | 为什么必须内网 | 内网怎么验 | 责任方 |
|---|---|---|---|
| CR-005 | 真引擎镜像构建/子进程凭据透传只能在 VM/内网镜像链路验；本地工作区带改动不复现 | 新 dist 入镜像 → 开一轮真 turn，日志/审计无 `MISSING_CREDENTIAL`；子进程 `env.DOUBAO_API_KEY` 非空 | 引擎/平台开发 + 部署 |
| CR-007 | 桥 NodePort 暴露面与 NetworkPolicy 效果需集群网络环境验证 | 非 platform-core 网段直连桥 NodePort `/v1/sessions`，断言 401 或被策略拒绝 | 部署/网络 |
| CR-008 | 调度器 Pod 重建与 PVC 挂载行为需 k3s 环境 | 删除/重建 scheduler Pod，`/v1/status` 实例表/会话表从 JSON 重建；PVC 未挂载时启动失败或 WARN | 调度器开发 + 部署 |
| CR-009 | livenessProbe 触发重启需集群观测 | `kubectl describe deploy warmpool` 含探针；注入桥阻塞后观察 Pod 重启 | 调度器开发 + 部署 |
| CR-011 | 远端归属服务端裁剪行为依赖真实四库鉴权 | 构造他人 scope 条目，断言平台侧拒绝/审计 `gateway.context` failure | 四库/后端 |
| CR-012 | 真 MCPHub 建连、插件工具清单、令牌联动需内网服务与凭据 | 真机 Pod 内查子进程 MCP 客户端已连插件、工具集=三级交集；bind→令牌→吊销联动 | MCP/后端 |
| CR-013 | 持久化落 PG/共享存储依赖内网 PG 栈；跨重启语义需真机验证 | 重启平台后旧令牌/绑定/nonce 语义核对；落库后 retention 策略生效 | 后端 + DBA |
| CR-014 | tokenRef 解析/Secret 注入依赖内网 K8s Secret 与密钥管理 | 真机 `cat` per-turn patch.yml，断言鉴权引用与工具集合法；无 tokenRef 不产出可连配置 | MCP/部署 |
| CR-017 | 审计 PG 生产实例保留策略与分区清理效果需真库 | CronJob 跑 prune，核对超期行删除、分区不膨胀 | 后端 + DBA |
| CR-019 | MinIO 孤儿对象/墓碑在真对象存储上的回收效果需联调 | 制造 5xx 删除失败墓碑，GC 后 MinIO 控制台/列表核对 | 后端 + 存储 |
| CR-020 | 密钥轮换多密钥窗口与历史代次兼容需内网 Secret 演练 | secret A 打包 → 轮换 B → 旧代次兼容窗口内可验签 | 后端 + 安全 |
| CR-034 | platform-core/门户/Mongo/MinIO 清单与真机部署只能内网落地 | 干净集群 apply 全量清单，各健康探针 200，一轮端到端会话；MANIFEST 列全工作负载 | 部署 |
| CR-035 | 生产 Secret 下发、轮换与非 local 守卫逐项拒启需内网配置 | 逐键缺注入启动断言拒启；Secret 就位后启动成功；`kubectl get secret` 含全部键 | 部署 + 安全 |
| CR-036 | 生产 Harbor（192.168.11.50:30090/weknora）地址与镜像 tag 只能内网固化 | 清单变量化后生产 overlay apply，镜像从生产 Harbor 拉取成功 | 部署 |
| CR-037 | 隔离环境内网模型端点 patch 覆盖只能内网配 | 离线 Pod 覆盖内网 patch，首轮 turn 走内网端点成功 | 引擎/部署 |
| CR-041（部分） | 干净检出编译可本地验；镜像内产物/离线供应链需内网打包复核 | 交付包 MANIFEST 与 `ctr images import` 后真机跑通 | 部署/交付 |

**专项内网事项（非代码 CR，来自前端分报告专项结论与内网清单 N-6/N-7/N-8）**：

| 编号 | 事项 | 为什么必须内网/联网 | 怎么验 | 责任方 |
|---|---|---|---|---|
| N-6 | 桌面安装包打包闭包采集（Electron win32-x64、electron-builder 26 线、NSIS/winCodeSign）与干净机装包实测 | 闭包约 187 MiB 压缩/243 MiB 解包，需联网打包机采集；内网不出打包链 | 干净 Windows 双击安装包 → 等待页 → 门户登录 → 一轮会话；核验无 Node/pnpm/测试文件入包 | 桌面开发 + 打包 |
| N-7 | 真引擎入包决策（本地 platform-core/引擎运行时是否随安装包分发） | 涉及内网引擎形态、工作区持久化与凭据分发，需 Owner 拍板 | P1 先出纯壳包；真引擎入包单列评估后再验 | Owner + 后端 |
| N-8 | 生产签名/卸载残留/注册表与 `%AppData%` 清理规则 | 证书与企业 CA、内网安装环境在内网侧 | 装包/卸载后核查残留进程、端口、目录、卸载项 | 桌面开发 + 安全 |
| N-1 | 四库远端（knowledge/rule/param）真实端点接通与台账数据核对 | 远端 endpoint/token 只在内网 MCPHub/四库侧注入，本地为内存 provider | 内网起 fourlib PG/远端，调 `/admin/fourlib/overview` 比对资源与归属 | 四库/后端 |
| N-2 | MCP 插件绑定 + 派生令牌全链路（片段 HMAC 验签、白名单、轮换/吊销联动） | MCPHub 地址、HMAC secret、端点白名单属内网配置，本地 sim 不能替代 | 内网走一次 bind→派生令牌→verify→主令牌吊销联动派生失效；查两个令牌台账 | MCP/后端 |
| N-3 | 调度器暖池真实 Pod：`/v1/status` 池/会话/实例/审计尾字段、`/v1/release` 槽位释放 | 依赖 k3s 内调度器与引擎 Pod，本地 static/mock 无此链路 | 内网对照 `/admin/runtime/status` 字段与调度器原始 `/v1/status`；强制回收后槽位回落 | 调度器/后端 |
| N-4 | 审计 PG 持久化与分区/保留策略；内存环形缓冲重启即失口径确认 | PG 实例与连接串在内网；本地 `audit.pg.enabled=false` | 内网启 PG 写入一批事件，重启平台后按 sessionId 检索仍在；核对 retentionDays/分区 | 后端 + DBA |
| N-5 | 生产 overlay 空密钥拒绝启动（facade apiKey / adminToken / fragment hmac / internalToken） | 启动守卫与 Secret 注入在集群内验证 | 内网空配置启动应被拒并打 WARN；注入 Secret 后正常起 | 部署 + 安全 |

---

## 附录 D：修复批次建议

### 批次划分原则

1. **顺序**：P0 批次先于 P1，P1 先于 P2 抽样；P0 未收口不进入内网部署验证。
2. **文件互斥**：每批内按"同一文件只归一个修复任务"分组，避免并发改同一文件冲突；跨文件依赖在任务备注中标注。
3. **验收命令**：每条任务给可直接复用的本地断言（tsc/vitest/HTTP 断言）；内网复验项引用附录 C。
4. **单测绿不计为结论**：本地验收以行为断言为准，单测全绿只作辅助。

### D.1 P0 批次（阻断交付，先做）

| 任务 | 纳入 CR | 文件互斥组 | 改动要点 | 验收命令 |
|---|---|---|---|---|
| P0-1 提交完整性收口 | CR-041、CR-005（入库面）、CR-010（入库面） | 组 G1：git 入库清单（18 项未跟踪源码 + 联动 M 文件，见第 12 章表；本组内文件同属一次提交，不拆并发） | 按表逐项 `git add`；确认 `runner.ts` 凭据透传、`src/mcp/` 整目录、远端四库/上下文文件、autoscaler、prune 同批入库；跑 `git clean -ndx` 核对无遗漏源码 | `git ls-files packages/platform-core/src packages/scheduler/src packages/engine-bridge/src` 含表内 18 项；干净检出（或 `git checkout HEAD -- .` 后补清单）三包 `tsc -p tsconfig.build.json --noEmit` 0 错；`vitest run` 定向用例全绿 |
| P0-2 部署清单骨架补齐 | CR-034 | 组 G2：`deploy/` 全目录（与 G1 源码目录互斥） | 起草 platform-core Deployment/Service、LibreChat 清单、MongoDB/MinIO 清单或外置依赖声明；探针/资源/config/Secret 引用占位 | 本地：清单结构核对（工作负载/探针/引用齐全）；内网复验见附录 C CR-034（干净集群 apply 后各探针 200） |

> 备注：CR-005 的镜像重建与真 turn 复验、CR-034 的真机部署属附录 C 内网项；P0-1 完成前不得打镜像或提交交付包。

### D.2 P1 批次（本地先收口，按文件互斥分组）

| 任务 | 纳入 CR | 文件互斥组 | 改动要点 | 验收命令 |
|---|---|---|---|---|
| P1-A 适配器关闭/绑定链路 | CR-003、CR-012 | 组 G3：`engine/dsh-bridge.adapter.ts`、`shared/src/engine/types.ts`、`session/session.service.ts` | close 路径 release 移入必执行段；补平台→桥 bind/patch 推送接线 | `vitest run src/engine src/mcp`；mock 桥 DELETE 500 断言 release 恰好一次；仿真 MCPHub bind 后桥记录可见 |
| P1-B 门面与管理服务（同文件联动） | CR-001、CR-021、CR-004（P2 顺带） | 组 G4：`facade/facade.controller.ts`、`admin/runtime-admin.service.ts`、`RuntimePage.tsx`（CR-004 同指 runtime-admin.service.ts:128-129，并入本组避免冲突） | 关闭失败落日志/指标不静默；强制回收三态（released/local-only/failed）+ 非 2xx；强制回收同步清适配器 registry | mock 桥 close 500 审计 failure 记录；断调度器调 release 断言非 2xx、前端不弹成功；无会话 `/healthz` 断言 `no-active-session`；`vitest run src/admin src/facade` |
| P1-C 审计持久化与守卫 | CR-016、CR-017、CR-018 | 组 G5：`audit/audit.service.ts`、`audit/prune.ts`、`packages/platform-core/package.json`、`config/config.loader.ts`、deploy CronJob 清单 | PG 写失败降级内存/死信；prune 接入定时入口；非 local 审计 PG 关闭 fail-fast（逃生舱） | `vitest run src/audit`；mock PG 抛错事件入缓冲；非 local 关 PG 启动 ConfigError；手动 prune 删超期行、`retentionDays=0` no-op |
| P1-D 调度器拓扑固化 | CR-008 | 组 G6：调度器文档/backlog 跟踪（代码后置） | 上线拓扑固化单副本 + PVC 备份；多副本选主/状态外置入 backlog | VM 重建 Pod 后 `/v1/status` 从 JSON 重建；PVC 未挂载启动失败或 WARN |
| P1-E 部署凭据与地址占位 | CR-035、CR-036 | 组 G7：`deploy/scheduler/03-secret.yaml`、新增 `platform-secret.yaml`、`05-scheduler.yaml`、`02-config.yaml`、`deploy/engine/Dockerfile` | 补全凭据 Secret 模板；地址/镜像走变量占位；prod overlay 骨架 | grep deploy 无 `192.168.66`；非 local 逐键缺注入拒启（内网复验 CR-035/CR-036） |

### D.3 P2 抽样批次（纵深防御/一致性/卫生项，按文件互斥分组）

| 任务 | 纳入 CR | 文件互斥组 | 验收命令 |
|---|---|---|---|
| P2-1 桥健壮性 | CR-006、CR-007 | `engine-bridge/src/main.ts`、`runner.ts`、`http-server.ts` | bridge 单测覆盖 SIGTERM 清理；无 token 会话端点断言 401 |
| P2-2 调度器探针 | CR-009 | `scheduler/src/k8s/manifests.ts` | manifest 单测含 livenessProbe；内网 `kubectl describe` 复核 |
| P2-3 MCP 边角与清理 | CR-013、CR-014、CR-015 | `mcp/tokens.ts`、`mcp/bind.ts`、`mcp/patch-synth.ts`、`mcp/bind-service.ts`、`mcp/fragment.ts` | `vitest run src/mcp`；吊销/过期后台账不返回；令牌失败后可重试单测；真机 patch.yml 核对（内网 CR-014） |
| P2-4 归档卫生 | CR-019、CR-020 | `archive/archive.controller.ts`、`workspace-archive.service.ts`、`archive.module.ts`、config | 造墓碑 GC 后 list 跳过；密钥轮换兼容窗口验签；归档单测 |
| P2-5 管理页规整 | CR-022、CR-023、CR-024 | `admin/admin.controller.ts`、`admin/runtime-admin.service.ts`、`admin-auth.ts`、代理 `dshAdmin.js` | vitest admin 用例全绿；空 id 400；错误体结构比对 |
| P2-6 门户代理与前端 | CR-025、CR-026、CR-027、CR-028、CR-029、CR-030 | `api/server/routes/dshAdmin.js`、`client/src/components/DshAdmin/*`、`useUnifiedSidebarLinks.ts`、`data-provider/dshAdmin.ts` | 超长入参 400；能力授权/撤回入口与 403 断言；lint 通过；过期徽标断言；代理响应无底层堆栈；无 index key、页码回落 |
| P2-7 门户工作区清理 | CR-031 | `packages/portal/librechat`（bun.lock） | `git status` 干净；锁文件口径与包管理器一致 |
| P2-8 桌面壳 | CR-032、CR-033 | `scripts/desktop/start-shell.ps1`、`src/core-manager.ts`、`src/window-options.ts` | desktop 32 用例全绿；受限/非受限会话开关判定断言；同名进程不误杀用例 |
| P2-9 契约归一 | CR-002 | `packages/shared/src/engine/types.ts`、`packages/shared/src/facade/openai.ts` | shared 单测；`cancelled/error` 出站归一标准值；帧快照比对 |
| P2-10 部署配置卫生 | CR-037 | `deploy/engine/patch.yml` | 离线 Pod 内网 patch 覆盖后首轮 turn 走内网端点（内网复验） |
| P2-11 脚本兼容与卫生 | CR-038、CR-039、CR-040 | `packages/portal/scripts/start-local.ps1`、`scripts/rollback-platform-core-to-mock.ps1`、`docs/scheduler-phase1*.md`、`scripts/k8s/*.py`、`scripts/{audit,fourlib}/*.py` | 首三字节 `EF BB BF`；干净目录 DryRun 找到 node/git；grep 交付包无 `<VM_PASSWORD>`/`<SCHEDULER_TOKEN>` |

### D.4 批次划分理由

- **P0 集中在提交完整性与部署覆盖面**：CR-041（编译断链）、CR-005（凭据透传入库）、CR-034（清单缺失）任一不解决，交付物无法在干净环境重建或拉起；三者文件域互斥（源码 git 清单 / deploy 目录），可并行但必须先于打镜像。
- **P1 按"同文件归同组"切分**：G3 独占适配器与 shared 类型；G4 独占门面/管理服务（CR-004 因同指 `runtime-admin.service.ts` 并入）；G5 独占审计与配置加载器；G7 独占 deploy 凭据/地址；组间无同文件争用。
- **P2 抽样不阻塞上线**：纵深防御与卫生项按模块归集，允许在 P0/P1 收口后择批处理；其中依赖真机/真库的条目（CR-014、CR-019、CR-020、CR-037 等）本地只改代码，效果以附录 C 内网复验为准。
