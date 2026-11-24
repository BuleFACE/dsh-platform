# Phase1 暖池调度器 · 完成回执（范围收敛 + 真镜像终验 + 崩溃循环修复 + 会话粒度改造）

- 任务：DSH-agent v2 重构 Phase 1 · 任务 4 暖池调度器
- 交付时间：2026-11-22（末轮更新 23:55）
- 测试环境：VM 192.168.66.10（Debian13 / k3s），未连接生产网 192.168.11.x
- 详细设计文档：`docs/scheduler-phase1.md`；契约：`docs/phase1-interfaces.md` §2

> 末轮状态：稳定性修复 + 会话粒度代码在线回归 15/15 PASS；两条残留守卫已随镜像 `789e16296d08…` 重建上线，Pod `scheduler-68c7b97d48-p886c` restartCount=0、观察 ≥10 分钟、暖池 8/8、healthz 200；46 轻量回归 4/4 PASS。

## 一、本轮两件事完成情况

### 1. 对账范围收敛（引擎线报跨线缺陷，已修复）

**缺陷**：调度器把 `dsh-engine` 命名空间内非暖池 Pod 判为 draining 回收、把对方 Service 判为残留删除（`service-gone`），干扰引擎线 Deployment/Service。

**修复（双道防线）**：

- 第一道：API 列表统一标签选择器 `app=warmpool`（`WARMPOOL_SELECTOR`）。
- 第二道：`isOwnResourceName(deploymentName, name)` 按 Deployment 名前缀 `warmpool-` 复核归属；标签即使被外名工作负载误带，也不纳入暖池视图。
- 以下路径全部加前缀守卫：reconcile 存活 Pod 纳入 `livePods`、`pod-gone` 摘除、孤儿 Service 清扫、`drain-recycle` 删 Pod/Service、`probeAll` 探活与重建。
- 代码位置：`packages/scheduler/src/k8s/client.ts`（`isOwnResourceName`）、`packages/scheduler/src/pool/pool-service.ts`（reconcile / probeAll / drain-recycle / service-gone）。

**单测**：`packages/scheduler/src/pool/pool-service.test.ts` 新增「标签误带的外名 Pod/Service 不被纳入暖池，也不被回收或删除」——外名 Pod 不进实例表、不被删；外名 Service 不被删；自有实例正常纳入。本地 `pnpm --filter @dsh/scheduler build/test/lint` 全绿，**12 例单测通过**。

**现场复核**：外名 Deployment `dsh-engine-test` 1/1、Pod `dsh-engine-test-7b9789dbd-gcv7l` Running 未被干扰；`dsh` ns 资源未被改动。证据：`_probe/phase1/scheduler/35-foreign-isolation.txt`、`34-final-state.txt`。

**附带修复（终验过程中暴露）**：Pod 尚未分配 podIP（Pending/终止中）时，对账曾把空字符串 IP 写入手动 Endpoints，被 API 拒绝（422 `addresses[0].ip: Invalid value: ""`）。现 `ensurePodService` 在 `podIP` 为空时跳过 Endpoints 写入，拿到 IP 后下一轮对账补齐（REST 与 kubectl 两后端同口径）。

### 2. 切真实引擎镜像终验（已完成，全部 PASS）

- 暖池 ConfigMap `DSH__K8S__IMAGE` 已切到 `192.168.66.10:30002/myapps/dsh-engine:phase1-v1`（image id `sha256:baf41bd783672…`，amd64，containerd 内 351MB），重新对账/重建暖池。
- 终态：**8/8 Ready**，UP-TO-DATE=8；每实例 limits 保持 **cpu=2 / memory=2Gi**；测试 overlay requests `100m/64Mi` 仅作调度占位，**生产 overlay 恢复 `500m/512Mi`**。
- allocate 返回 engineUrl → 本机（Windows）与 VM 两侧分别 GET `{engineUrl}/healthz` 均 **200**，响应 `{"ok":true,"engine":"dsh","version":"0.2.1-rc.3"}`，NodePort/Endpoints 钉住正确实例。
- 同 sessionId 二次 allocate 粘滞同一实例（`created=false`）；release 后实例回池；用真实镜像复测 kill Pod → 同会话迁移到新实例，重建后 `readyReplicas=8`。

### 3. 追加终验：Secret 注入滚动重建 + 真实 turn（2026-11-22 21:24）

- **Secret 注入**：`dsh-engine-secret`（key `doubaoApiKey`）由引擎线创建，Deployment 经 `secretKeyRef` 注入 env `DOUBAO_API_KEY`。`rollout restart` 后 8/8 Ready；抽查 Pod env 非空（46 字节，值未回显）；limits 保持 2C2G；Endpoints 跟随新 Pod IP 刷新，无空 IP 422。
- **真实 turn**：allocate → engineUrl `http://192.168.66.10:31964`；引擎建会话后一轮工具调用读 `/tmp/x.txt`，NDJSON 序列 `tool_call(read) → tool_result(1: PHASE1-ENGINE-OK) → text → final`，无 `error`/`MISSING_CREDENTIAL`，final 命中文件内容；DELETE 引擎会话；release 后调度器分配表 `sessions=[]`。
- 抽查 2 实例 healthz 200（`…31744`、`…30618`）。

## 二、终验 PASS 表（真镜像 `dsh-engine:phase1-v1`）

| 口径 | 结果 | 证据 |
|---|---|---|
| ① 8 副本 ready=8、limits 2C2G、healthz/鉴权 | PASS：`replicas=8 ready=8 limits={cpu:2, memory:2Gi}`；调度器 `/healthz` 200；无 token 401，带 token 200 | `probe/01-healthz.json`、`probe/01-status-noauth.txt`、`probe/01-status.json`、`probe/01-warmpool-resources.txt` |
| ② 同 sessionId 粘滞同一实例，二次 `created=false` | PASS：`sid-probe-sticky` 两次均 `warmpool-69968d7d5c-4q9qk`，二次 `created=false` | `probe/02-sticky.json` |
| ②b engineUrl/healthz 200（本机 + VM 两侧） | PASS：本机 `200 {"ok":true,"engine":"dsh","version":"0.2.1-rc.3"}`；VM `200 {"ok":true,"engine":"dsh","version":"0.2.1-rc.3"}`；engineUrl `http://192.168.66.10:30099` | `probe/02-engine-healthz.json` |
| ③ 杀 Pod 后同会话迁移并重建，池子回基线 | PASS：old `…4q9qk` → new `…gs4k6`，重建后 `readyReplicas=8` | `probe/03-pod-before-kill.txt`、`probe/03-kill.txt`、`probe/03-migrate.json`、`probe/03-pods-after-kill.txt` |
| ④ 空闲 TTL 回收 | PASS（在线取证为占位镜像阶段所跑，TTL 决策代码路径未变；单测覆盖 TTL 决策） | `probe/06-ttl-before.txt`、`probe/06-ttl-allocate.json`、`probe/06-ttl-after.json` |
| ⑤ draining 旧实例不落新会话 | PASS：被标 draining 的 `…2wsfb` 未被分配，新会话落到 `…jtrf2` | `probe/05-drain-annotate.txt`、`probe/05-drain-allocate.json` |
| ⑥ 动作可从审计/日志复核 | PASS：审计事件类型 `allocate / sticky / release / pod-gone / service-gone / probe-recovered` | `probe/07-status-final.json`、`probe/07-scheduler-logs.txt` |
| 范围隔离 | PASS：外名 `dsh-engine-test` Deployment/Pod 1/1 存活；`dsh` ns 未被改动；自有 Service 清扫仅作用 `warmpool-` 前缀 | `35-foreign-isolation.txt`、`34-final-state.txt` |
| Secret 注入滚动重建 | PASS：8/8 Ready；env 非空（46 字节，值隐藏）；limits 2C2G；Endpoints 钉新 IP | `probe/38-pre-inspect.txt`、`probe/38-restart.txt`、`probe/38-env-check.txt` |
| 真实会话 turn | PASS：`tool_call→tool_result→text→final`；无 error/MISSING_CREDENTIAL；final `PHASE1-ENGINE-OK`；release 后分配表移除 | `probe/39-allocate.json`、`probe/39-turn.ndjson`、`probe/39-healthz.txt`、`probe/39-status-after.json`、`probe/39-report.txt`、`probe/39-final-state.txt` |

## 三、资源水位与镜像摘要（终验时刻）

- 磁盘：根分区 139G 已用 95%，可用 **7.6G**；内存：15Gi 总量，available **8.7Gi**。
- 暖池实例空闲水位：CPU 约 1m，内存 **15–21Mi**（8 实例）；调度器 Pod 约 2m / 24Mi。
- containerd 镜像：`dsh-engine:phase1-v1` 351MB（image id `baf41bd783672…`）、`dsh-scheduler:phase1-v1` 185MB。
- 证据：`36-usage.txt`、`33-real-image-check.txt`、`34-final-state.txt`。

## 三补 1. 崩溃循环排障与稳定性修复（40/41，已在线验证）

**现象**：Deployment `scheduler` Pod 0/1、重启 11+，30820 连接拒绝/超时，容器 stdout/stderr 仅一行 listening；旧 Pod Last State Exit Code 137；事件先 liveness/readiness `context deadline exceeded` 后转 `connection refused`。

**根因（代码复核）**：`main.ts` 在 `server.listen()` **之前** `await` 首次 `pool.reconcile()`；reconcile 含多次串行 k8s REST 调用且无超时，启动期端口未监听 → 探针 refused/超时 → 连续失败被 kubelet SIGKILL（137）。叠加：无未捕获异常日志、状态文件损坏无兜底、REST 请求无超时。

**修复点**：

1. `src/main.ts`：先 `listen()` 再异步执行首次对账；`process.on('uncaughtException'/'unhandledRejection')` 打 stderr；顶层 bootstrap catch 退出码 1。
2. `src/store/state-store.ts`：`load()` try/catch，损坏/半写文件改名备份 `scheduler-state.corrupt-<ts>.json` 后以空状态启动。
3. `src/k8s/rest-client.ts`：单次 k8s API 请求 5s `req.setTimeout` destroy（504），不再挂死。
4. `deploy/scheduler/05-scheduler.yaml`：探针放宽——readiness delay5/period10/timeout3/failure3；liveness delay20/period15/timeout5/failure5。
5. `/healthz` 复核为 O(1) 内存态返回，不触发对账/探活/磁盘写；对账与探活走定时器，不阻塞 HTTP。

**稳定性观察**：修复后 Pod `scheduler-7d999876bb-krsj9` restartCount=0，采样观察 ≥10 分钟（6 采样点 + 终态 `lastState={}`）；截至兜底回归时刻 uptime 37m 仍 1/1 Running。

**恢复终验（41，11/11 PASS）**：30820 `/healthz` 200 `{"ok":true,"ready":8,"max":8}`；暖池 8/8；allocate → engineUrl → 本机+VM 双侧 healthz 200；真实 turn `tool_call→tool_result→final`，final 命中 `PHASE1-RECOVER-OK`；release 后 `sessions=[]`。

## 三补 2. 会话粒度改造（代码 + 单测完成；上线被 DiskPressure 阻塞，42/43）

**实现（全部走配置，契约 §2 对齐）**：

- **单实例单活跃会话**：`freeCandidates()` 只选 `sessions.length===0` 的存活健康非 draining 实例；`bindInstance()` 覆盖式 `inst.sessions=[sessionId]`，不追加共挂；多余会话另起实例或排队。
- **三层上限 + 排队**：`sessionPod.maxSessionsPerUser=4`、`globalMaxSessions=8`、`queueMax=8`；`allocate` 带 `userId`（按用户计数，未声明不计）；超全局/用户上限或无空闲实例进 FIFO 队列，满队抛 `429 {"error":{"code":"POOL_QUEUE_FULL","retryAfterSeconds":30}}`；`release`/新实例就绪后 `promoteQueue()` FIFO 出队，出队仍受上限约束。
- **忙锁**：新增 `POST /v1/sessions/{sessionId}/busy`（body `{busy:true|false, ttlSeconds?}`，204）；忙会话豁免 TTL 回收与 draining 抢占；回收判定先看 `busy/busyUntil` 再判 idle TTL；`busyLockTimeoutSeconds=120` 兜底自动解锁（审计 `busy-expire`）。
- **状态/审计**：`SessionRecord` 加 `userId/busy/busyUntil`；状态文件含队列 Map；`/v1/status` sessions 带 `busy/userId`，顶层带 `queue`；审计类型 `allocate/sticky/migrate/release/queue/dequeue/busy/busy-expire/idle-ttl-reclaim` 等。
- 代码位置：`src/config/types.ts`、`src/config/loader.ts`、`src/store/state-store.ts`、`src/pool/pool-service.ts`、`src/http/server.ts`、`config/base.yaml`、`src/test-helpers.ts`。

**单测（21 例全绿，既有 12 例未回退）**：pool-service 16、http 1、loader 4；会话粒度 6 例——单实例单会话不变量（第二会话排队不共挂）、全局上限排队 + FIFO 出队、单用户上限、忙会话豁免 TTL、draining 不抢忙会话、busy 超时兜底解锁；韧性守卫 2 例——非 Running Pod 不入实例表、非存活残留实例不被探活；另加 env 映射例。本地 `pnpm --filter @dsh/scheduler build / test / lint` 全绿。

**上线波折与恢复（环境 + 残留堆积，44/45）**：

- 新调度器镜像 docker id `sha256:127255e63b30…`（179MB）；上线初期新 RS `scheduler-64db857774` Pod 全部 Evicted（`The node had condition: [DiskPressure]`）；安全清理后压力解除（`evictionPressureTransitionPeriod 5m` 后条件转 False）。
- 压力期 kubelet image GC 回收了无运行中 Pod 引用的新调度器 containerd 副本；恢复时由 docker daemon 副本 `127255e63b30` 重新 `ctr images import`，并删除 Completed 旧 Pod 释放 RWO PVC。
- 第二轮挂起（wedge）：驱逐风暴残留实例进入视图，`probeAll` 对失效 NodePort 串行探活叠加 reconcile 串行调用，事件循环饱和、healthz 超时；进程未退出、restartCount=0。备份清空撑大的状态/审计后空状态重建恢复。
- 边界保留：未删除其他线 tagged 镜像/归档/命名空间；docker daemon 内 vllm 25.1GB（image `ce429874fcb2`，两 tag，未入 containerd、无运行容器、无 tar 备份）未动，待归属线决策。

**在线回归（45，15/15 PASS）**：Pod `scheduler-64db857774-8nrct` 1/1 Running、restartCount=0、观察 ≥10 分钟、CPU 稳态 2–4m/内存 21–28Mi；调度器视角 ready 8/8；`/healthz` 200；allocate `sid-session-gran-45-001`（`userId=u-45-regression`）→ `warmpool-557c7cb749-4bbm9` → `http://192.168.66.10:32103`；二次粘滞；busy=true 204 且 status `busy=true/userId`，busy=false 204；engineUrl 本机+VM 双侧 healthz 200；真实 turn `tool_call→tool_result→final`，final 命中 `PHASE1-GRAN-45-OK`；release 后 `sessions=[]`。

**待办**：429 `POOL_QUEUE_FULL` 与 FIFO 出队在线压满冒烟待补（单测已覆盖）。

## 三补 3. 守卫版镜像重建滚动上线（46，已验证）

**背景**：两条残留守卫（reconcile 只纳入 `phase=Running` Pod；probeAll 跳过非存活残留实例）本地已提交、21 例单测绿；此前在线镜像 `127255e63b30` 不含这两条，本轮重建并滚动上线。

**构建/导入**：deps 层缓存复用，仅 runtime dist 层变更；`docker save → k3s ctr images import`；上线确认新 Pod 引用新 digest 后，旧 digest `127255e63b30…` 经 `crictl rmi` 回收；docker daemon 旧 dangling 调度器镜像一并 `docker rmi`。

**终态核验**：

- 新镜像 digest `sha256:789e16296d080f6ef70db50ed9a579f2b8e65942e71a01f33a34517bd970a8ed`；Pod `scheduler-68c7b97d48-p886c` 1/1 Running、**restartCount=0**、ready=True；暖池 8/8；`/healthz` 200 `{"ok":true,"ready":8,"max":8}`。
- **稳定性观察**：12×60s 采样（`probe/46-watch.txt`），restartCount 恒 0，CPU 2–3m、内存 20–28Mi；窗口 ≥10 分钟，uptime 15m 仍稳。
- **轻量回归 4/4 PASS**：healthz 200；allocate `sid-guard-46-001`（`userId=u-46-regression`）→ `warmpool-557c7cb749-7q8zb` → `http://192.168.66.10:32251`；engineUrl 本机+VM 双侧 healthz 200；release 后本会话出表。风暴后复测 `sid-guard-46-002` 再次 4/4 PASS（`warmpool-557c7cb749-l4r97` → `http://192.168.66.10:32403`）。
- **驱逐风暴与恢复（留档 `probe/46-storm.txt`）**：上线后磁盘一度降到 5.2G，kubelet 按 ephemeral-storage/nodefs 阈值驱逐，累积 4121 个 Evicted 残留，DiskPressure=True 期间新 Pod 准入被拒；GC 本线 Evicted/Succeeded 残留 + 镜像 GC 回收（containerd 28G→13G）后，可用回升至 23G（83%），条件转 False，8 个新暖池 Pod Running、Deploy 8/8。风暴期间调度器 Pod 始终 Running、restartCount=0。本线未删任何跨线 tagged 镜像。

## 四、证据绝对路径

证据根目录：`D:\DoubaoRepo\DSH产品化重构\_probe\phase1\scheduler\`

- 验收取证：`D:\DoubaoRepo\DSH产品化重构\_probe\phase1\scheduler\probe\`
  - `08-summary.md` — 终验 PASS 汇总
  - `01-healthz.json` / `01-status-noauth.txt` / `01-status.json` / `01-warmpool-resources.txt`
  - `02-sticky.json` / `02-engine-healthz.json`
  - `03-pod-before-kill.txt` / `03-kill.txt` / `03-migrate.json` / `03-pods-after-kill.txt`
  - `05-drain-annotate.txt` / `05-drain-allocate.json`
  - `06-ttl-before.txt` / `06-ttl-allocate.json` / `06-ttl-after.json`
  - `07-status-final.json` / `07-scheduler-logs.txt` / `07-pods-final.txt` / `07-svc-final.txt` / `07-df-final.txt`
- 本轮复核：`33-real-image-check.txt`（镜像/限额/Endpoints/日志/水位）、`34-final-state.txt`（终态与外名负载）、`35-foreign-isolation.txt`（隔离复核）、`36-usage.txt`（CPU/内存/镜像摘要/磁盘内存）、`37-guard-in-image.txt`（运行中镜像 dist 含空 IP 守卫与前缀归属守卫）；对应采集脚本同目录 `33-*.py` … `37-*.py`。
- Secret 注入与真实 turn 取证：`probe/38-pre-inspect.txt`、`probe/38-restart.txt`、`probe/38-env-check.txt`、`probe/39-allocate.json`、`probe/39-engine-session.json`、`probe/39-turn.ndjson`、`probe/39-healthz.txt`、`probe/39-status-after.json`、`probe/39-report.txt`、`probe/39-final-state.txt`。
- 崩溃循环排障与恢复终验：`probe/40-inspect.txt`、`probe/40-logs.txt`、`probe/41-post-restart.txt`、`probe/41-node-diag.txt`、`probe/41-verify-image.txt`、`probe/41-stability-watch.txt`、`probe/41-allocate.json`、`probe/41-sticky.json`、`probe/41-engine-healthz.json`、`probe/41-turn.ndjson`、`probe/41-turn-types.txt`、`probe/41-status-after.json`、`probe/41-water.txt`、`probe/41-report.txt`。
- 会话粒度上线波折与兜底回归：`probe/42-deploy.txt`、`probe/42-blocker.txt`、`probe/42-unreferenced-images.txt`、`probe/43-site.txt`、`probe/43-report.txt`、`probe/43-images.txt`、`probe/43-docker-images.txt`。
- 压力解除恢复与第二轮挂起根因：`probe/44-restore.txt`、`probe/44-recreate.txt`、`probe/44-health.txt`、`probe/45-wedge-root-cause.txt`、`probe/45-recover-watch.txt`、`probe/45-final-site.txt`。
- 会话粒度新代码在线回归 15/15：`probe/45-report.txt`、`probe/45-allocate.json`、`probe/45-sticky.json`、`probe/45-status-busy.json`、`probe/45-engine-healthz.json`、`probe/45-turn.ndjson`、`probe/45-turn-types.txt`、`probe/45-status-after.json`、`probe/45-final-warmpool.txt`。
- 守卫版镜像重建上线（46）：`probe/46-preflight.txt`、`probe/46-cleanup.txt`、`probe/46-deploy.txt`、`probe/46-watch.txt`、`probe/46-final-site.txt`、`probe/46-guard-in-image.txt`、`probe/46-report.txt`、`probe/46-allocate.json`、`probe/46-engine-healthz.json`、`probe/46-status-after.json`、`probe/46-storm.txt`。

## 五、遗留风险与说明

1. **调度器单副本**：Phase1 状态落 JSON 文件（`/data/scheduler-state.json`）；多副本选主/状态一致性未在 Phase1 范围，留待后续阶段评估。
2. **测试 VM request 超卖**：其他开发栈 request 占满节点；测试 overlay 暖池 requests `100m/64Mi` 仅作调度占位，**limits 保持 2C2G**；生产 overlay 须恢复 `500m/512Mi`，并按真实引擎负载与节点容量复核。低 request 不代表真实配额。
3. **探针经节点 NodePort 回环**：调度器 Pod 通过 `externalHost:nodePort` 探活；若后续网络策略限制节点入口，需改为集群内 Pod IP 直探。
4. **Harbor 30002 未就绪**：既有平台故障，本线不修；当前镜像走 `docker save → k3s ctr images import` 直导 containerd。
5. **测试 VM 磁盘紧张 / DiskPressure 可阻断准入**：本轮末态根分区可用 23G（83%），但峰值一度降到 5.2G 触发驱逐风暴；驱逐残留会快速堆积（本轮 4121 个）并撑大状态表。kubelet image GC 回收无运行中 Pod 引用的镜像副本；DiskPressure 期间新 Pod 准入被拒，需先 GC 本线 Evicted/Succeeded 残留、等镜像 GC 回收后条件自愈，避免硬重建。大镜像操作前先 `df -h`，只清本线 dangling/构建缓存与残留 Pod，不动其他线 tagged 镜像与命名空间。
6. **守卫已上线；排队冒烟待补**：两条残留守卫已随镜像 `sha256:789e16296d08…` 上线并观察 ≥10 分钟无重启；429 `POOL_QUEUE_FULL` 与 FIFO 出队仅单测覆盖，在线压满 8 实例的排队/出队冒烟待补。
7. **忙锁兜底时长**：`busyLockTimeoutSeconds` 默认 120s；适配器崩溃未解锁时由兜底自动释放，期间会话不被 TTL/draining 回收。
8. **TTL 在线证据年代**：`06-ttl-*` 取证跑于占位镜像阶段；本轮未重跑 TTL 等待（决策代码路径未变，单测已覆盖）。如需真镜像下的在线 TTL 证据，置 `RUN_TTL=1` 重跑 `warmpool_scheduler_probe.py`。
9. **Secret 轮换**：`dsh-engine-secret` 更新后存量 Pod 不自动刷新 env，需 `rollout restart deployment/warmpool`（或等自然轮换）注入新值；`secretKeyRef.optional=true`，Secret 缺失时 env 为空而非启动失败，排障先查 env 是否注入。
10. **引擎业务契约**：本线已补真实 turn 链路验证（tool_call/tool_result/text/final）；kill-9 续接等长稳契约由引擎线在镜像侧验证 PASS，本线未重复。

## 六、边界（未做，按任务划分）

- 未触碰：`packages/portal/**`、`packages/platform-core/src/**`、`packages/engine-bridge/**`、`deploy/engine/**`；`config/test.yaml`、`config/prod.yaml` 归属其他线。
- 原 PoC `scripts/k8s/warmpool_poc.py` 未改动。

## 七、命令级复核步骤

```bash
# 本地（仓库根目录）
pnpm --filter @dsh/scheduler build && pnpm --filter @dsh/scheduler test && pnpm --filter @dsh/scheduler lint

# 部署到测试 VM
python scripts/k8s/warmpool_scheduler_deploy.py

# 验收取证（不带 TTL 等待；需要在线 TTL 证据时加 RUN_TTL=1）
python scripts/k8s/warmpool_scheduler_probe.py

# VM 上人工复核
sudo k3s kubectl get deploy warmpool -n dsh-engine
sudo k3s kubectl get pods,svc,endpoints -n dsh-engine
curl -s http://192.168.66.10:30820/v1/status -H 'X-Scheduler-Token: <SCHEDULER_TOKEN>'   # 令牌取自环境变量 SCHED_TOKEN（本地测试值由 *.local.env 提供）
```
