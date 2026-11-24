# Phase 1 暖池调度器（packages/scheduler）

> 任务边界：本服务只负责暖池实例管理、会话分配表、空闲回收、探活重建与滚动升级 draining；
> 不做引擎适配器、不做引擎镜像构建、不改门户与 platform-core。
> 契约依据：`docs/phase1-interfaces.md` §2（调度器 API）、§6（k3s 命名）。

## 1. 设计选型

| 项 | 选型 | 理由 |
|---|---|---|
| 运行时框架 | 轻量 `node:http`（零 Web 框架依赖） | 调度器仅 4 个端点；测试 VM 磁盘/网络受限；离线内网复现性好；运行时第三方依赖仅 `yaml ^2.6.0` |
| 持久化 | JSON 文件定期原子落盘（tmp + rename），路径 `statePath`（默认 `/data/scheduler-state.json`） | Phase1 单副本，不引入 PG；重启后分配表/实例表可恢复；审计另写 JSONL `audit.log` |
| k8s 客户端 | 接口抽象 `K8sClient`，两个配置驱动后端：REST（in-cluster SA token / kubeconfig 文件）、kubectl 命令包装 | 调度逻辑只依赖接口；本地与单测全部 mock；后端由 `k8s.mode` 切换，不写死 |
| 配置分层 | `config/base.yaml` + 环境 overlay；环境变量 `DSH__<TOPLEVEL>__KEY` 下沉覆盖；段名 snake_case 自动转 camelCase | 环境差异全走配置，代码零改动；地址/端口/镜像/凭据不写死在代码里 |

## 2. HTTP API（契约 §2）

调度器对外地址（测试环境）：`http://192.168.66.10:30820`（NodePort 30820 → 容器 8200）。
除 `/healthz` 外，所有端点校验请求头 `X-Scheduler-Token`，不符返回 `401 {"error":{"code":"unauthorized",...}}`。

| 方法 | 路径 | 请求体 | 响应 |
|---|---|---|---|
| GET | `/healthz` | 无（免鉴权，供 k8s liveness/readiness） | `200 {"ok":true,"ready":<int>,"max":<int>}` |
| POST | `/v1/allocate` | `{"sessionId":"...","userId?":"...","affinity?":"..."}` | `200 {"sessionId","pod","engineUrl":"http://<host>:<nodePort>","created":bool}`；同一 `sessionId` 幂等粘滞，二次返回 `created=false`；超全局/用户上限或无空闲实例 → `429 {"error":{"code":"POOL_QUEUE_FULL","retryAfterSeconds":N}}`（入 FIFO 队列） |
| POST | `/v1/release` | `{"sessionId":"..."}` | `204`；会话释放，实例回到暖池；释放出的空闲实例优先服务排队会话 |
| POST | `/v1/sessions/{sessionId}/busy` | `{"busy":true\|false,"ttlSeconds?":N}` | `204`；忙锁加/解（可选续期 TTL）；忙会话豁免 TTL 回收与 draining 抢占 |
| GET | `/v1/status` | 无 | `{"pool":{"min","max","ready"},"sessions":[{"sessionId","pod","lastUsedAt","busy","userId"}],"queue":[{"sessionId","userId","queuedAt"}],"audit":[最近 20 条]}` |

错误约定：`sessionId` 为空 → `400 bad_request`；池满无空闲实例且队列不可容纳 → `429 POOL_QUEUE_FULL`（带 `retryAfterSeconds`）；无空闲实例的兜底 `503 POOL_EXHAUSTED`；未匹配路由 → `404 not_found`；请求体上限 1MB，非法 JSON 拒绝。

### 调用样例

> 鉴权头 `X-Scheduler-Token` 的取值来自环境变量 `SCHED_TOKEN`（本地测试值由未跟踪的 `*.local.env` 提供，仓库内不保存明文令牌）；下文样例以 `<SCHEDULER_TOKEN>` 占位。

```bash
# 健康检查（免鉴权）
curl -s http://192.168.66.10:30820/healthz

# 分配（粘滞）
curl -s -X POST http://192.168.66.10:30820/v1/allocate \
  -H 'X-Scheduler-Token: <SCHEDULER_TOKEN>' \
  -H 'Content-Type: application/json' \
  -d '{"sessionId":"sid-001"}'

# 释放
curl -s -X POST http://192.168.66.10:30820/v1/release \
  -H 'X-Scheduler-Token: <SCHEDULER_TOKEN>' \
  -H 'Content-Type: application/json' \
  -d '{"sessionId":"sid-001"}'

# 状态与审计
curl -s http://192.168.66.10:30820/v1/status \
  -H 'X-Scheduler-Token: <SCHEDULER_TOKEN>'
```

## 3. 会话分配表与单实例单会话不变量

- 表结构：`sessionId → {pod, engineUrl, createdAt, lastUsedAt, userId, busy, busyUntil}`；实例表：`pod → {suffix, nodePort, engineUrl, phase, sessions[], ready, healthy, failureCount, lastUsedAt, draining, revision}`；队列：`sessionId → {userId, queuedAt}`（FIFO，随状态落盘）。
- **单活跃会话不变量**：一个引擎实例同一时刻只属一个活跃会话；`freeCandidates()` 只选 `sessions.length === 0` 的实例，`bindInstance()` 覆盖式置 `inst.sessions = [sessionId]`，不追加共挂。第二个会话必须另起空闲实例；无空闲实例或超限时进队列。
- **三层上限 + 排队**：`globalMaxSessions`（全局活跃会话）、`maxSessionsPerUser`（按 `userId` 计数，未声明 `userId` 不计用户维度）、`queueMax`（队列长度上限）；超限/无候选 → 入队并返回 `429 POOL_QUEUE_FULL`（`retryAfterSeconds`）；`release` 或新实例就绪后 `promoteQueue()` 按 FIFO 出队，出队仍受全局/用户上限约束。
- **粘滞幂等**：`allocate` 先查既有会话；实例仍存活、健康、非 draining（忙会话豁免 draining 抢占）时直接返回原实例（`created=false`），刷新 `lastUsedAt` 并留 `sticky` 审计。
- **迁移**：既有实例消失/不健康/draining 时，摘除旧会话并从空闲候选中按 LRU（最久未活动优先）分配新实例。
- **release**：从实例会话列表摘除，实例回到 `free`（draining 实例保持 `draining`），删除会话记录并持久化，随后触发出队。
- 持久化：每次分配/释放/对账后原子落盘；重启从 `statePath` 恢复；队列与会话记录一并落盘。

## 4. 空闲 TTL 回收与忙锁

- 配置：`sessionPod.idleTtlSeconds`，默认 `900s`（测试 overlay 同值；生产按会话策略调整）。
- 回收判定顺序：**先看忙锁，再判 idle TTL**。
  1. `busyUntil` 已过 → 兜底强制清忙（审计 `busy-expire`），再参与 TTL 判定；
  2. 仍持忙锁（`busy=true`）→ 豁免 TTL 回收，也不被 draining 实例抢占；
  3. 非忙且 `now - lastUsedAt > TTL` → 等价 `release`，实例回到暖池，审计 `idle-ttl-reclaim`。
- 忙锁由适配器在 turn 开始/自迭代/工具调用期间调 `POST /v1/sessions/{sid}/busy` 加锁，结束解锁；兜底时长 `busyLockTimeoutSeconds`（默认 120s），防止异常退出后死锁。
- 单测覆盖：TTL 到期回收、忙会话豁免 TTL、busy 超时兜底解锁、draining 不抢忙会话（`pool-service.test.ts`）。

## 5. 探活失败重建

- 巡检定时器（默认 15s）对每个实例 `GET {engineUrl}/healthz`，超时默认 3000ms。
- 连续失败达阈值（默认 2 次）判定不健康：审计 `probe-rebuild`，删除 Pod，由 Deployment 控制器重建；实例 `note=probe-rebuild-scheduled`。
- 恢复后审计 `probe-recovered`，失败计数清零。
- 探针目标走每实例专属 NodePort Service（见 §7），从调度器 Pod 经节点对外地址访问。

## 6. 滚动升级 draining

- 判定 draining 的两种来源：
  1. Pod 注解 `dsh/scheduler-draining=true`（手动摘除/灰度）；
  2. Pod 注解 `dsh/revision` 与配置 `k8s.revision` 不一致（旧模板实例）。
- draining 实例不进入新会话候选；存量会话结束（release / TTL 回收）后，对账循环删除空 draining 实例及其 Service，等待控制器拉起当前修订实例，审计 `drain-recycle`。
- 升级路径：改镜像/修订号/资源规格 → `ensureDeployment` 重新 apply Deployment → 旧实例标 draining 不落新会话 → 存量会话排空后回收。

## 7. k3s 资源与网络

| 用途 | 命名空间 | 名称 | 说明 |
|---|---|---|---|
| 调度器服务 | `dsh-scheduler` | Deployment `scheduler`、Service `scheduler`（NodePort 30820→8200） | SA `scheduler`；PVC `scheduler-data` 挂 `/data` |
| 暖池 | `dsh-engine` | Deployment `warmpool`（常驻 2 / 峰值 8，limits 2C/2Gi） | 每实例专属 NodePort Service `warmpool-<pod后缀>`，后端 8100 |
| 权限 | `dsh-engine` | Role `warmpool-manager` + RoleBinding | 管 deployments、deployments/scale、pods、services、endpoints，最小权限 |

### 运行基线：常驻 2 / 峰值 8（2026-11-23）

测试 VM 与 dify/tam/weknora/zhunsheng/harbor 等开发栈共享内存，暖池常驻 8 个实例会长期占压资源。收尾后把**测试环境运行基线**定为 **常驻 2、峰值 8**：

- `warmPool.size` 决定 Deployment 副本数，`min` 是下限，`max` 是配置上限；test 实值为 `2/8/2`，base 仍保留 `0/8/8` 供生产按容量覆写。
- **这是资源受限下的运行基线，不是能力上限**：Phase 1 没有按需自动扩容，`max=8` 是健康检查/配置口径的峰值；需要 8 并发真机验证时，把 `MIN/SIZE` 临时拉回 8，验完再缩回 2，不把 8 当默认状态。
- 缩/扩容一律由调度器对账循环 `ensureDeployment/scale` 完成，不手工 delete/scale Pod；因此 Role 必须授予子资源 `deployments/scale`（缺该权限 PATCH 会 403，2026-11-23 实测）。
- TTL、draining、对账逻辑与本次基线调整无关，保持不变。

### 每实例 Service / Endpoints 设计

- Service **不带 selector**：Deployment 模板无法预知 Pod 名后缀，无法给 Pod 打 `dsh/pod` 标签；改为创建同名手动 `Endpoints`，把后端钉到对应 Pod IP:8100。
- Pod 重建后 IP 变化，对账循环刷新 Endpoints；Service 与 Endpoints 随实例回收一并删除。
- 孤儿清扫：对账时列出全部暖池 Service，无对应存活 Pod 的残留 Service/Endpoints 删除（审计 `service-gone`）。
- **空 podIP 守卫**：Pod 尚未分配 IP（Pending/终止中）时跳过 Endpoints 写入，避免空字符串 IP 被 API 拒绝（422 `addresses[0].ip: Invalid value: ""`）；Pod 拿到 IP 后下一轮对账补齐。

### 隔离边界（对账/清理/探活/draining 归属收敛）

对象选择采用双道防线，绝不干扰其他工作线（`dsh-engine-test-*`、`dsh` ns 等）：

1. **标签选择器**：API 列表统一用 `app=warmpool`（`WARMPOOL_SELECTOR`）；
2. **名称前缀归属判定**：`isOwnResourceName(deploymentName, name)` 按 Deployment 名前缀 `warmpool-` 复核；即使标签被外名工作负载误带，也不纳入暖池视图。

以下路径全部加前缀守卫：

- reconcile 存活 Pod 纳入 `livePods`；
- `pod-gone` 实例/残留会话摘除；
- 孤儿 Service 清扫（`service-gone` 只删自有前缀 Service/Endpoints）；
- `drain-recycle` 删除 Pod/Service；
- `probeAll` 探活与失败重建。

单测：`pool-service.test.ts`「标签误带的外名 Pod/Service 不被纳入暖池，也不被回收或删除」（外名 Pod 不进实例表、不被删；外名 Service 不被删；自有实例正常纳入）。
现场复核证据：`_probe/phase1/scheduler/35-foreign-isolation.txt`（外名 Deployment/Pod 1/1 存活）、`34-final-state.txt`（`dsh` ns 未被改动）。
既有 `dsh` 命名空间资源只读，不修改。

## 8. 配置键

环境变量前缀 `DSH__`，双下划线分层；段名 snake_case 转 camelCase。

| 环境变量 | 配置键 | 默认 | 说明 |
|---|---|---|---|
| `DSH__SERVER__HOST/PORT` | `server.host/port` | `0.0.0.0` / `8200` | 监听 |
| `DSH__TOKEN` | `token` | （Secret 注入） | `X-Scheduler-Token` |
| `DSH__WARM_POOL__MIN/MAX/SIZE` | `warmPool.*` | base `0/8/8`；test `2/8/2` | 副本下限/上限/基线；test 常驻2/峰值8，资源受限运行基线而非能力上限 |
| `DSH__SESSION_POD__IDLE_TTL_SECONDS` | `sessionPod.idleTtlSeconds` | `900` | 空闲回收 TTL（秒） |
| `DSH__SESSION_POD__MAX_SESSIONS_PER_USER` | `sessionPod.maxSessionsPerUser` | `4` | 单用户并发活跃会话上限（按 `userId` 计数；未声明不计） |
| `DSH__SESSION_POD__GLOBAL_MAX_SESSIONS` | `sessionPod.globalMaxSessions` | `8` | 全局并发活跃会话上限 |
| `DSH__SESSION_POD__QUEUE_MAX` | `sessionPod.queueMax` | `8` | 排队队列长度上限；满队后新请求直接 429 |
| `DSH__SESSION_POD__BUSY_LOCK_TIMEOUT_SECONDS` | `sessionPod.busyLockTimeoutSeconds` | `120` | 忙锁兜底自动解锁时长（秒） |
| `DSH__SESSION_POD__QUEUE_RETRY_AFTER_SECONDS` | `sessionPod.queueRetryAfterSeconds` | `30` | 排队/无实例时 429 返回的 `retryAfterSeconds` |
| `DSH__K8S__MODE` | `k8s.mode` | `incluster` | `incluster` / `kubeconfig` / `kubectl` |
| `DSH__K8S__NAMESPACE` | `k8s.namespace` | `dsh-engine` | 暖池命名空间 |
| `DSH__K8S__DEPLOYMENT_NAME` | `k8s.deploymentName` | `warmpool` | 暖池 Deployment 名 |
| `DSH__K8S__ENGINE_PORT` | `k8s.enginePort` | `8100` | 引擎桥端口 |
| `DSH__K8S__EXTERNAL_HOST` | `k8s.externalHost` | （必填，非 local） | allocate 返回 engineUrl 的对外主机 |
| `DSH__K8S__IMAGE` | `k8s.image` | `dsh-engine:phase1-v1` | 引擎镜像；测试 VM 终验值 `192.168.66.10:30002/myapps/dsh-engine:phase1-v1`；开发期可回退 nginx 占位镜像 |
| `DSH__K8S__CPU_REQUEST/MEMORY_REQUEST` | `k8s.cpuRequest/memoryRequest` | `500m/512Mi` | 测试 overlay 降到 `100m/64Mi` 仅作调度占位，limits 不变；**生产 overlay 恢复 `500m/512Mi`** |
| `DSH__K8S__REVISION` | `k8s.revision` | `phase1-v1` | 模板修订号，用于 draining 判定 |
| `DSH__K8S__STATE_PATH` | `k8s.statePath` | `/data/scheduler-state.json` | 持久化文件 |

## 9. 部署

### 清单（`deploy/scheduler/`）

- `00-namespace.yaml`：命名空间 `dsh-scheduler`、`dsh-engine`
- `01-rbac.yaml`：SA、Role、RoleBinding（含 deployments/scale 子资源与 endpoints 权限）
- `02-config.yaml`：调度器非敏感配置（ConfigMap；test 暖池 `2/8/2`）
- `03-secret.yaml`：`scheduler-token`（key `token`）
- `04-data-pvc.yaml`：状态盘 PVC 2Gi
- `05-scheduler.yaml`：调度器 Deployment + NodePort Service
- `warmpool-deployment.yaml`：暖池基线快照（常驻 2 副本、峰值 8、2C2G，含 disk-pressure 容忍，dev 兜底）
- `Dockerfile`：调度器镜像，构建参数 `NODE_IMAGE` / `NPM_REGISTRY`；本地编译 dist，容器内只装 prod 依赖
- `placeholder/`：开发期 nginx 占位镜像，`/healthz` 返回 200 JSON

### 脚本（`scripts/k8s/`）

- `warmpool_scheduler_lib.py`：SSH/paramiko 公共库（connect/run/k3s/upload/upload_text/wait_for/save_evidence）
- `warmpool_scheduler_deploy.py`：上传上下文 → VM 构建两镜像 → 直导 k3s containerd → apply 清单 → rollout restart → 等待就绪并取证
- `warmpool_scheduler_stabilize.py`：环境驱逐期兜底（缩容调度器、清本线残留）
- `warmpool_scheduler_probe.py`：六项验收取证（见 §11）
- 原 PoC `warmpool_poc.py` 保持不变，未改坏其 bind/probe/release。

### 镜像导入说明

测试 VM Harbor（30002）当前未就绪（既有平台故障，本线不修）；沿用 Phase0 直导路径：
`docker save → k3s ctr images import` 入 containerd。置 `SKIP_HARBOR_PUSH=0` 可在 Harbor 恢复后补推仓库。

## 10. 本地开发与验证

```bash
# 仓库根目录
pnpm --filter @dsh/scheduler build   # tsc 编译到 dist/
pnpm --filter @dsh/scheduler test    # vitest：21 例
pnpm --filter @dsh/scheduler lint     # eslint 零警告
```

单测覆盖（21 例：pool-service 16、http 1、loader 4）：粘滞幂等、Pod 被杀迁移重建、TTL 回收、探活失败重建、draining 不落新会话、孤儿 Service 清扫、Deployment 资源规格对账、**外名 Pod/Service 隔离（不纳入、不回收、不删除）**、HTTP 鉴权 401/200、环境变量 camelCase 映射；会话粒度：**单实例单会话不变量（第二会话排队不共挂）、全局上限排队 + FIFO 出队、单用户上限、忙会话豁免 TTL、draining 不抢忙会话、busy 超时兜底解锁**；韧性守卫：**非 Running（Failed/Evicted/Succeeded）Pod 不入实例表、非存活残留实例不被串行探活**。

## 11. 验收取证与终验命令

取证脚本：`python scripts/k8s/warmpool_scheduler_probe.py`（默认跳过 TTL 等待；`RUN_TTL=1` 执行 TTL 在线回收取证）。

| 验收口径 | 证据 |
|---|---|
| ① 8 实例就绪、2C2G 限额、healthz/鉴权 | `probe/01-healthz.json`、`probe/01-status.json`、`probe/01-warmpool-resources.txt` |
| ② 同 sessionId 粘滞同一实例，二次 `created=false` | `probe/02-sticky.json` |
| ②b engineUrl 直连真实引擎 `/healthz` 200（本机 + VM 两侧；NodePort/Endpoints 钉住正确实例） | `probe/02-engine-healthz.json`（响应 `{"ok":true,"engine":"dsh","version":"0.2.1-rc.3"}`） |
| ③ 杀 Pod 后同会话迁移并重建，池子回基线 | `probe/03-pod-before-kill.txt`、`probe/03-kill.txt`、`probe/03-migrate.json`、`probe/03-pods-after-kill.txt` |
| ④ TTL 到期回收、池子回基线 | `probe/06-ttl-before.txt`、`probe/06-ttl-allocate.json`、`probe/06-ttl-after.json`（审计含 `idle-ttl-reclaim`；该在线取证为占位镜像阶段所跑，TTL 决策代码路径未变） |
| ⑤ draining 旧实例不落新会话 | `probe/05-drain-annotate.txt`、`probe/05-drain-allocate.json` |
| ⑥ 动作可从审计/日志复核 | `probe/07-status-final.json`、`probe/07-scheduler-logs.txt`、`probe/08-summary.md` |

真镜像终验附加证据（`_probe/phase1/scheduler/`）：

| 口径 | 证据 |
|---|---|
| 暖池镜像/限额/Endpoints/调度器日志/水位复核 | `33-real-image-check.txt` |
| 终态 8/8、Endpoints 钉住、外名负载与 `dsh` ns 未受干扰 | `34-final-state.txt` |
| 外名 Deployment/Pod 标签与存活隔离复核 | `35-foreign-isolation.txt` |
| 每实例 CPU/内存水位、containerd 镜像摘要、磁盘/内存 | `36-usage.txt`（空闲实例约 15–21Mi / 1m CPU；根分区可用 7.6G；内存 available 8.7Gi） |
| Secret 注入后滚动重建：8/8、env 非空（只报长度）、limits 2C2G、Endpoints 钉新 IP | `probe/38-pre-inspect.txt`、`probe/38-restart.txt`、`probe/38-env-check.txt` |
| 真实会话 turn：allocate→engineUrl→`tool_call→tool_result→text→final`，无 error/MISSING_CREDENTIAL；release 后分配表移除 | `probe/39-allocate.json`、`probe/39-engine-session.json`、`probe/39-turn.ndjson`、`probe/39-healthz.txt`、`probe/39-status-after.json`、`probe/39-report.txt`、`probe/39-final-state.txt` |
| 崩溃循环排障：取证（restartCount/Last State/探针事件/日志/状态盘）、根因与稳定性修复（listen 先行 + 异步首对账、全局异常日志、状态文件损坏兜底备份、REST 5s 超时、探针放宽） | `probe/40-inspect.txt`、`probe/40-logs.txt`、`probe/41-post-restart.txt`、`probe/41-node-diag.txt`、`probe/41-verify-image.txt`、`probe/41-stability-watch.txt` |
| 崩溃恢复终验：healthz 200、8/8、allocate/粘滞/双侧 healthz/真实 turn/release，11/11 PASS | `probe/41-allocate.json`、`probe/41-sticky.json`、`probe/41-engine-healthz.json`、`probe/41-turn.ndjson`、`probe/41-turn-types.txt`、`probe/41-status-after.json`、`probe/41-water.txt`、`probe/41-report.txt` |
| 会话粒度新代码上线阻塞：新 RS 全部 Evicted（DiskPressure）；现场/水位/镜像 GC/未引用镜像盘点；旧 Pod 兜底服务 | `probe/42-deploy.txt`、`probe/42-blocker.txt`、`probe/42-unreferenced-images.txt` |
| 阻塞期兜底回归（旧代码链路 12/12 PASS）：healthz/8/8/粘滞/双侧 healthz/真实 turn/release | `probe/43-site.txt`、`probe/43-allocate.json`、`probe/43-sticky.json`、`probe/43-engine-healthz.json`、`probe/43-turn.ndjson`、`probe/43-turn-types.txt`、`probe/43-status-after.json`、`probe/43-report.txt`、`probe/43-images.txt`、`probe/43-docker-images.txt` |
| 压力解除后恢复：镜像重导 containerd、释放 RWO PVC、Pod 重建；第二轮挂起根因/恢复/水位 | `probe/44-restore.txt`、`probe/44-recreate.txt`、`probe/44-health.txt`、`probe/45-wedge-root-cause.txt`、`probe/45-recover-watch.txt`、`probe/45-final-site.txt` |
| 会话粒度新代码在线回归 15/15 PASS：8/8、allocate+userId、粘滞、busy 加/解、双侧 healthz、真实 turn、release | `probe/45-report.txt`、`probe/45-allocate.json`、`probe/45-sticky.json`、`probe/45-status-busy.json`、`probe/45-engine-healthz.json`、`probe/45-turn.ndjson`、`probe/45-turn-types.txt`、`probe/45-status-after.json` |
| 守卫版镜像重建上线（46）：镜像 digest `789e16296d08…`，Pod `scheduler-68c7b97d48-p886c` restartCount=0、12×60s 观察无重启、暖池 8/8、healthz 200；轻量回归 4/4 PASS（allocate→engineUrl 双侧 healthz→release） | `probe/46-preflight.txt`、`probe/46-cleanup.txt`、`probe/46-deploy.txt`、`probe/46-watch.txt`、`probe/46-final-site.txt`、`probe/46-report.txt`、`probe/46-allocate.json`、`probe/46-engine-healthz.json`、`probe/46-status-after.json`、`probe/46-guard-in-image.txt`、`probe/46-storm.txt` |

### 命令级终验步骤（测试 VM 192.168.66.10）

```bash
# 1. 调度器与暖池副本数
sudo k3s kubectl get deploy -n dsh-scheduler
sudo k3s kubectl get deploy warmpool -n dsh-engine

# 2. 暖池限额（limits 应为 cpu=2 / memory=2Gi）
sudo k3s kubectl describe deploy warmpool -n dsh-engine | sed -n '/Containers:/,/Tolerations:/p'

# 3. API 冒烟
curl -s http://192.168.66.10:30820/healthz
curl -s http://192.168.66.10:30820/v1/status -H 'X-Scheduler-Token: <SCHEDULER_TOKEN>'

# 4. 粘滞 → 杀 Pod → 迁移
curl -s -X POST http://192.168.66.10:30820/v1/allocate -H 'X-Scheduler-Token: <SCHEDULER_TOKEN>' -H 'Content-Type: application/json' -d '{"sessionId":"sid-check"}'
# 记录 pod 名后：
sudo k3s kubectl delete pod <pod名> -n dsh-engine
# 再次 allocate 同一 sessionId，pod 应变化；readyReplicas 回到当前基线（常驻2；临时扩容时8）

# 5. 重新跑取证脚本
python scripts/k8s/warmpool_scheduler_probe.py
RUN_TTL=1 python scripts/k8s/warmpool_scheduler_probe.py
```

## 12. 已知限制与遗留风险

1. **真实引擎镜像已终验**：`dsh-engine:phase1-v1`（image id `sha256:baf41bd78367…`，amd64）已在测试 VM 8/8 实例上跑通；本线在调度链路上补做了真实 turn 终验（`tool_call→tool_result→text→final`，final 命中测试文件内容，无 `error`/`MISSING_CREDENTIAL`）。引擎线侧 kill-9 续接/DELETE 等契约由引擎线验证 PASS。
2. **测试 VM 共享资源预算（request 超卖）**：其他开发栈（dify/tam/weknora/zhunsheng/harbor 等）request 占满节点；测试 overlay 把暖池 requests 降到 `100m/64Mi` 仅作调度占位，**limits 仍为 2C2G**；生产 overlay 恢复 `500m/512Mi`。低 request 不代表真实负载配额，生产按 limits 与节点容量复核。
3. **Secret 轮换**：`dsh-engine-secret`（key `doubaoApiKey`，env `DOUBAO_API_KEY`）更新后，存量 Pod 不会自动刷新环境变量，需触发暖池滚动重建（`rollout restart deployment/warmpool`）或等 Pod 自然轮换；当前 `secretKeyRef.optional=true`，Secret 缺失时环境变量为空而非启动失败，排障时先查 env 是否注入。
4. **Harbor 30002 未就绪**：既有平台故障，本线不修；镜像走 containerd 直导。
5. **单副本持久化**：Phase1 调度器单副本，状态落 JSON 文件；多副本/高可用留待后续阶段评估（一致性与租约）。
6. **探针经节点 NodePort 回环**：调度器 Pod 通过 `externalHost:nodePort` 探活；若未来网络策略限制节点入口，可改为集群内 Pod IP 直探。
7. **测试 VM 磁盘紧张 / DiskPressure 可阻断新 Pod 准入**：本轮末态根分区可用 23G（83%），峰值一度降到 5.2G 触发驱逐风暴（4121 个 Evicted 残留）；DiskPressure 期间新 Pod 准入被拒，恢复路径为 GC 本线 Evicted/Succeeded 残留 + 等镜像 GC 回收，条件自愈后再重建。kubelet image GC 在压力下回收无运行中 Pod 引用的镜像副本。大镜像操作前先 `df -h`，只清理本线 dangling/构建缓存与残留 Pod，不动其他线 tagged 镜像与命名空间。
8. **守卫已上线；排队冒烟待补**：两条残留守卫已随镜像 `sha256:789e16296d08…` 上线，观察 ≥10 分钟 restartCount=0；429 `POOL_QUEUE_FULL` 与 FIFO 出队由单测覆盖，在线未压满 8 实例做排队/出队冒烟。
9. **崩溃循环根因（已修复，留档）**：启动期在 `server.listen()` 之前 `await` 首次 `reconcile()`（串行 k8s REST 调用无超时），端口未监听即被紧探针判失败 → 连续失败 SIGKILL（137）。修复：listen 先行、首对账异步；`uncaughtException/unhandledRejection` 打 stderr；状态文件损坏改名备份后空状态启动；REST 单次 5s 超时；探针放宽（readiness delay5/period10/timeout3/failure3；liveness delay20/period15/timeout5/failure5）。
10. **第二轮挂起（wedge，留档）**：驱逐风暴残留实例进入视图后，probeAll 对失效 NodePort 串行探活叠加 reconcile 串行调用，事件循环饱和、healthz 超时；进程未退出、restartCount=0。恢复：备份清空撑大的状态/审计后空状态重建。根因细节见 `probe/45-wedge-root-cause.txt`。
