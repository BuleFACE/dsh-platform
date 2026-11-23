# Phase 1 跨线接口冻结（v1，2026-11-22）

本文件是 Phase 1 四条工作线（LibreChat 环境线 / 引擎适配器线 / 引擎镜像线 / 暖池调度线）之间的**唯一接口契约**。
任何一方要改动以下端点、字段或语义，必须先改本文件并在交付说明中注明，禁止单方面变更。

## 1. 引擎桥（engine bridge，运行在引擎 Pod 内，默认 8100 端口）

由「引擎镜像线」实现并打进入引擎镜像 v1；由「引擎适配器线」作为客户端消费。

| 方法 | 路径 | 请求 | 响应 |
|---|---|---|---|
| GET | `/healthz` | - | `{"ok":true,"engine":"dsh","version":"<dsh --version>"}` |
| POST | `/v1/sessions` | `{"sessionId?":"...","cwd?":"/workspace","env?":{}}` | `{"sessionId":"...","cwd":"/workspace"}`（`sessionId` 缺省则由桥生成；已知 id 走磁盘续接）。**Phase 2 预留：cwd 固定 `/workspace`，删除 `/root` 默认；当前实现默认仍为 `/root`，允许请求覆盖** |
| POST | `/v1/sessions/{sessionId}/turns` | `{"input":"...","stream":true}` | `application/x-ndjson` 事件流，每行一个 JSON；末行之后连接关闭 |
| DELETE | `/v1/sessions/{sessionId}` | - | `204`（仅回收桥内进程，磁盘会话数据保留） |

- turn 实现方式：每次 turn 起一个 `dsh --profile headless --json [--session-id <sid>] -` 进程，stdin 写入 input，stdout 逐行转发（原样透传 DSH 原生事件），进程退出即 turn 结束。会话持久化依赖 `/root/.dsh`（PVC）。
- 首行桥事件：`{"type":"bridge.session","sessionId":"...","cwd":"..."}`，便于客户端立即拿到会话 id。
- Pod 环境变量（由调度器注入）：`DOUBAO_API_KEY`（必需，凭据只以环境变量出现，禁止写进镜像/Manifest 明文）、`DSH_PATCH_PATH`（覆盖层路径，默认镜像内 `/opt/dsh/patch.yml`）、`DSH_BRIDGE_PORT`（默认 8100）。
- 错误：HTTP 4xx/5xx + `{"error":{"code","message"}}`；turn 内的引擎错误仍以 NDJSON `{"type":"error",...}` 下发。

会话级凭据与 per-turn patch 合成（**预留字段，Phase 2 启用**，本期不实现）：
- `POST /v1/sessions/{sessionId}/bind`：`{"tokenRef":"...","plugins":[{"name","version","mcp?":true}]}` → `{"authBound":true,"authExpiresAt":"...","patchGeneration":N}`。
- 实例/会话状态字段：`authBound`、`authExpiresAt`、`patchGeneration`（用于判断“下一轮生效”的 patch 版本）。
- 桥在**每 turn spawn** 时按 turn 合成 patch：`DSH_PATCH_PATH=/run/dsh/sessions/<sid>/patch.yml`（tmpfs，0600），内容 = base patch + 已授权插件的 mcp 片段 + tokenRef 解析结果；插件每轮从本地缓存重载，MCP 连接每轮重建；对外口径为「会话内插件清单稳定、每轮从本地缓存快速加载」，不称“插件常驻实例”。

**智能体工作区（Phase 2 预留，本期不实现，见 `docs/phase2-backlog.md` 第三节）**
- 会话语义工作区 = Pod 本地 `emptyDir` 挂 `/workspace`，`cwd` 固定 `/workspace`（`work/`、`out/`、`in/` 三分，交付物写 `out/`）。
- turn 末由桥触发内部动作（**不进对外契约**）：打包 `/workspace` + `/root/.dsh` 会话状态（jsonl+zstd）到中心 MinIO、恢复最新完整代、`out/` 产物即时上传 artifacts 并挂到 LibreChat 该轮消息。
- 降冷重开 / Pod 漂移：桥按最新完整代恢复到新 Pod 后才返回 `engineUrl`；实例状态以 `archiveStatus(idle|ok|failing)` 暴露。
- `/root/.dsh` 的 PVC 语义重定义为：**仅引擎自身持久数据，不含用户工作区**。
- 现状与改动范围：调度器清单当前无 `volumes/volumeMounts`；桥 `DEFAULT_CWD='/root'`；适配器仅在 `metadata.cwd` 存在时透传。方案落地仅为「默认值 + 加卷」两处小改，不涉及 DSH 内核。

## 2. 调度器（packages/scheduler，默认 8200，k3s 内运行）

由「暖池调度线」实现；由「引擎适配器线」通过配置 `engine.resolver=scheduler` 调用。

| 方法 | 路径 | 请求 | 响应 |
|---|---|---|---|
| GET | `/healthz` | - | `{"ok":true,"ready":<int>,"max":<int>}` |
| POST | `/v1/allocate` | `{"sessionId":"...","userId?":"...","affinity?":"..."}` | `{"sessionId","pod","engineUrl":"http://<host>:<nodePort>","created":bool,"workspaceGeneration?":N}`；同一 sessionId 幂等返回同一实例（粘滞）；超出上限返回 `429 {"error":{"code":"POOL_QUEUE_FULL","retryAfterSeconds":N}}`。**`workspaceGeneration` 为 Phase 2 预留** |
| POST | `/v1/release` | `{"sessionId":"..."}` | `204` |
| POST | `/v1/sessions/{sessionId}/busy` | `{"busy":true|false,"ttlSeconds?":N}` | `204`；忙锁续期，供适配器在 turn 开始/结束与自迭代期间调用 |
| GET | `/v1/status` | - | `{"pool":{"min","max","ready"},"sessions":[{"sessionId","pod","lastUsedAt","busy"}],"instances":[{"pod","archiveStatus":"idle|ok|failing"}]}`（`archiveStatus` 为 **Phase 2 预留**） |

会话粒度约束（v2 评审 ★1）：
- **一个实例同一时刻只属一个活跃会话**；同一实例不得再挂第二个会话，多余会话必须另起实例或排队。
- 单用户并发上限、全局并发上限、满额排队：`scheduler.sessionPod.maxSessionsPerUser`、`scheduler.sessionPod.globalMaxSessions`、`scheduler.sessionPod.queueMax`（全部走配置，不写常量）。
- **忙锁**：正在自迭代/工具调用中的会话禁止被 TTL 回收或 draining 抢占；回收判定先看 `busy` 与 `busyUntil`，再判 TTL。`busyLockTimeout` 兜底释放（配置项 `scheduler.sessionPod.busyLockTimeoutSeconds`）。

- 鉴权：请求头 `X-Scheduler-Token`，token 由配置/Secret 注入，不写死。
- 空闲回收：`scheduler.sessionPod.idleTtlSeconds`（配置，默认 900s）；回收即 release + 实例回到暖池。
- 探活失败：删除 Pod 并重建，保持暖池规模；重建事件要能从日志/审计看到。
- 滚动升级 traffic draining：升级过程中旧实例标记 draining，新会话不再分配，存量会话结束后回收。

## 3. platform-core 的引擎解析（resolver）

- 配置 `engine.resolver: static | scheduler`。
- `static`：直接用 `engine.baseUrl`（单实例/本机 mock/联调）。
- `scheduler`：`POST {scheduler.url}/v1/allocate` 取 `engineUrl`；`session.close` 时调 `/v1/release`。
- 适配器模式 `engine.adapter: mock | dsh-bridge` 与 resolver 正交：mock 不需要 resolver；dsh-bridge 必需一个可用 engineUrl。

## 4. 事件归一（适配器职责）

桥透传的 DSH 原生事件 → `@dsh/shared` 的 `EngineEvent`：
`session/status` → `session.opened`/meta；`thinking`/`text` → `stream.delta`；`tool_call` → `tool.call`；`tool_result` → `tool.result`；`final` → `stream.done`；`error` → `error`；进程退出无 final → `error(idle/abnormal)`。
OpenAI facade 的 SSE 映射：`delta.content` / `delta.tool_calls` / `finish_reason` / `[DONE]`，受 `facade.toolCallMode` 控制——`passthrough`（默认，API/Agent 直连）外显 `tool_calls`；`suppress`（LibreChat 门户）不外显 `tool_calls`，`finish_reason` 归一 `stop`，工具在引擎内部执行。

## 5. 配置键所有权（config/base.yaml 只允许按段最小编辑）

| 段 | 归属 |
|---|---|
| `app` / `server` / `logging` / `facade` / `portal` | LibreChat 环境线 |
| `engine` / `audit` | 引擎适配器线 |
| `scheduler` | 暖池调度线 |
| `storage` | 冻结，按需由适配器线提改动 |

新增环境覆盖层：`config/local.yaml`（已有）、`config/test.yaml`、`config/prod.yaml`（只写与 base 不同的键，地址/端口/凭据引用全部走配置或环境变量）。

## 6. k3s 资源命名（VM 192.168.66.10）

| 用途 | 命名空间 | 名称 |
|---|---|---|
| 引擎镜像验证 | `dsh-engine` | Deployment `dsh-engine-test`、PVC `dsh-engine-data` |
| 暖池 | `dsh-engine` | Deployment `warmpool`、每实例 NodePort Service `warmpool-<pod后缀>` |
| 调度器服务 | `dsh-scheduler` | Deployment `scheduler`、Service NodePort 8200 |

既有 `dsh` 命名空间（Pod `dsh-*`、Service 30082、PVC `dsh-data`）**只读复用，不修改其持久配置**。

## 7. 边界声明（架构评审 2026-11-22 补充）

1. **记忆链路**：写入/召回一律经 `dsh-mnemon`（`memory.add` / 召回接口）；适配器、门户、插件只传 scope 对象 `{platform, user, project, assistant}`，禁止自拼 mem0 标识；mem0 仅作 provider，其字段与限制不进上层契约。审计/日志里的 `scope` 字段语义即该作用域对象。
2. **上下文压缩**：`billion-context` 类压缩只作用于送入模型的上下文视图，不回写 LibreChat MongoDB 原始消息；插件对会话原文零写入。
3. **DSH 内部编排**：prestep / self-iteration 内部逻辑在 DSH 侧，平台只保留接口与透传。
4. **会话粒度**：一个引擎实例同一时刻只属一个活跃会话；实例可挂会话列表的旧实现需收紧（见 §2 会话粒度约束与忙锁）。
5. **后置项（Phase 2 待办，不进本期实现）**：热/冷两态与静默降冷；并发三层（用户/实例/全局）+ 忙锁的完整调度策略；插件 install/activate 分离；参数全部外置到 config + overlay；Admin Panel 协议按实际 LICENSE 复核（默认仅内部部署、不随交付包分发）；LibreChat Artifacts 改内网自托管 bundler；xlsx 类上游 CDN 依赖纳入内部 npm 源/制品库。
