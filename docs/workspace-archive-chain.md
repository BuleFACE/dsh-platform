# 工作区产物归档与下载链路（workspace-archive-chain）

> 适用对象：内网研发、平台 / 调度器 / 桥 / 门户联调人员。本文把「云主机（暖池 / 会话 Pod）里引擎生成的文件 → 平台归档 → 门户会话右侧『文件』面板可见可下载」这条链路收敛为一份对账基线。
> 证据等级：**【实测】**＝测试 VM k3s 真机 / 真进程请求并留存原始响应；**【单测】**＝vitest / node 用例覆盖；**【代码推导】**＝源码阅读推导；**【已知缺口】**＝已实测复现、尚未修复。
>
> **当前状态（诚实口径）**：真实引擎 → 产物 → 门户列出 / 下载链路 **【实测通过】**（2026-11-25，测试 VM k3s，platform-core 1/1、warmpool 2/2、scheduler 1/1，门户探针为真实 LibreChat 进程）。三棵工作树改动**均未 commit / push**：主树 `feat/dsh-admin-desktop`、平台部署源 worktree `wt-ui`（`feat/dsh-ui-correction`）、门户 worktree `wt-portal-ui`（`feat/dsh-presets-plugins`）；改动**未合并进用户日常运行的 3080 门户实例**，3080 全程未动。已知缺口 C（会话句柄内存态，见 §4.1）不计通过。

## 1. 链路总览

```text
┌─────────────────────────── 引擎 Pod（dsh-engine 命名空间）───────────────────────────┐
│                                                                                       │
│  dsh headless 子进程                                                                  │
│  会话 cwd：/workspace/<sessionId>（emptyDir）                                          │
│  模型在会话目录内生成产物（out/report.md、会话根目录 report.md 等）                      │
│        ▲                                                                              │
│        │ stdin 输入 / stdout NDJSON                                                   │
│  ┌─────┴──────────────────────┐                                                      │
│  │ engine-bridge（桥）         │                                                      │
│  │  Runner                     │                                                      │
│  │  ① turn 开始 spawn 前        │ beginTurn() 对 cwd 建基线快照                       │
│  │  ② turn 结束（全部退出路径）  │ afterTurn() fire-and-forget：                        │
│  │       ├─ archive()          │   先打整包归档快照（与产物上传相互独立）              │
│  │       └─ uploadDiffArtifacts │   再 diff 出新增 / 修改文件，逐个 uploadArtifact      │
│  │  BridgeArchivist             │  基线 / 去重集合 / failing 状态在桥内维护            │
│  └─────┬───────────────────────┘                                                      │
│        │ ③ HTTP 出站（Node 内置 fetch，AbortController 超时）                           │
│        │    Header: x-internal-token: <token>                                         │
│        │    Body: application/json                                                    │
└────────┼────────────────────────────────────────────────────────────────────────────┘
         ▼
┌─────────────────────────── platform-core（dsh-platform 命名空间）────────────────────┐
│  POST /internal/workspace/archive      整包归档（tar.zst，代次管理）                    │
│  POST /internal/workspace/restore     按代次恢复工作区                                  │
│  POST /internal/workspace/artifacts  上传单个产物（base64，内容寻址 sha256 去重）       │
│  GET  /internal/workspace/artifacts/:sid           列出会话产物元数据（无载荷字节）     │
│  GET  /internal/workspace/artifacts/:sid/:checksum 按内容寻址下载产物字节            │
│  读路径别名解析：平台 sid → 适配器 registry 双 id 映射 → 桥 sessionId（engineRef uuid）  │
│        │ ④ ArchiveStore 端口（后端可替换；读路径按解析后桥 id 存取）                     │
│        ├─ local-archive-store.ts   本地磁盘（file:// 稳定引用）                          │
│        └─ minio-archive-store.ts  S3 / MinIO（s3:// 稳定引用）                         │
└────────┼────────────────────────────────────────────────────────────────────────────┘
         │ ⑤ 服务端代理（门户 Node 侧持有 internal token，不下发浏览器）
         ▼
┌─────────────────────────── 门户（LibreChat 二开）─────────────────────────────────────┐
│  GET /api/dsh/workspace/artifacts?conversationId=<cid>      产物清单（JWT + 归属校验）│
│  GET /api/dsh/workspace/artifacts/:checksum?conversationId=  单文件流式下载            │
│  GET /api/dsh/workspace/zip?conversationId=<cid>              整包 ZIP 流式打包下载    │
│        │ ⑥ 前端 data-provider + 「文件」面板                                          │
│        ▼                                                                              │
│  会话右侧「文件」面板：文件名 / 大小 / 类型；单文件下载、头部整包下载；空态 / 错误态中文   │
└──────────────────────────────────────────────────────────────────────────────────────┘
```

**两段独立路径**：

- **整包归档（archive / restore）**：turn 末把会话工作区 + DSH 会话状态打成一代归档包，供 Pod 回收 / 强杀迁移后按代次恢复；产物清单与下载不依赖该归档包。
- **产物（artifacts）**：turn 末 diff 出的产物文件逐个上传到 artifacts 命名空间，按内容 sha256 寻址；门户面板列的就是这一路。

两步在 `BridgeArchivist.afterTurn()` 内相互独立，单步失败不影响另一步。

**双 id 口径（【实测】缺口 A 修复后）**：桥归档落库用的是桥侧 `sessionId`（`session-<uuid>`）；平台侧注册表同时持有平台 sid（`s-xxxx`）与桥 sessionId（`engineRef = engineUrl#bridgeSessionId`）。两者**不是同一标识**。平台读路径（清单 / 单文件 / ZIP 同源）收到平台 sid 时，先查注册表别名解析出桥 sessionId 再存取 ArchiveStore；未命中回退原 sid。**写路径（`uploadArtifact`）保持桥 id 原名不变**，桥侧归档行为与门户 `/workspace/*` 契约均未改动。别名解析是查询侧适配，详见 `docs/engine-api-contract.md` §3.10.6。

## 2. 环境变量与配置表

> 文档与示例一律占位：`${ARCHIVE_PLATFORM_URL}`、`<token>`；真实地址、令牌、密码明文不落本文档、不进示例、不进日志。地址只来自部署配置（yaml / ConfigMap / env 覆盖），令牌只来自 Secret 引用。

### 2.1 桥侧（`packages/engine-bridge`，暖池 / 会话 Pod 进程环境）

| env | 必填 | 默认 | 作用域与语义 |
|---|---|---|---|
| `DSH_ARCHIVE_ENABLED` | 否 | `true` | 总开关；`false` / `0` / `off`（大小写不敏感）显式关闭，钩子回落 `NOOP_ARCHIVE_HOOK` |
| `DSH_ARCHIVE_PLATFORM_URL` | 启用时必填 | 空 | platform-core 基址，形如 `http://platform-core.dsh-platform:3100`；去尾斜杠；只接受 `http://` / `https://`，协议非法视为未接线 |
| `DSH_ARCHIVE_INTERNAL_TOKEN` | 启用时必填 | 空，回落 `DSH_INTERNAL_TOKEN` | 出站 `X-Internal-Token`；必须与 platform-core Secret `archive-internal-token` 同值 |
| `DSH_ARCHIVE_TIMEOUT_MS` | 否 | `8000` | 单次出站请求超时（AbortController），非正整数按非法回落默认 |
| `DSH_ARCHIVE_MAX_FILE_BYTES` | 否 | `10485760`（10 MiB） | 单文件字节上限；超限跳过并计数 |
| `DSH_ARCHIVE_MAX_FILES_PER_TURN` | 否 | `200` | 单 turn 上传文件数上限；超出截断并记一条 warn |
| `DSH_ARCHIVE_EXCLUDE` | 否 | 空 | 逗号分隔的额外忽略目录段 / 文件名（相对 cwd），叠加在固定忽略规则之上 |

**未接线判定**：开关启用，但地址为空 / 协议非法 / 令牌为空 → `wired=false`，启动时打**一行** warn 说明缺哪类配置（类别仅 `platform-url` / `internal-token` / `url-scheme`），不回显令牌、不打印令牌长度以外的任何信息；钩子回落 NOOP，主 turn 链路不受影响。

### 2.2 调度器 / 部署侧（`packages/scheduler` + `deploy/`）

| 配置项 | env 覆盖 | 默认 | 作用域与语义 |
|---|---|---|---|
| `scheduler.k8s.archivePlatformUrl` | `DSH__SCHEDULER__K8S__ARCHIVEPLATFORMURL`（契约别名 `DSH__K8S__ARCHIVE_PLATFORM_URL`，经既有 `applyEnvOverrides` 归一） | 空串 | 生成暖池清单时注入 `DSH_ARCHIVE_PLATFORM_URL` 字面值；**非敏感，不进 Secret**；为空仍生成空值 env 项，桥自己回落 NOOP |

暖池清单容器 env 三项（`packages/scheduler/src/k8s/manifests.ts`）：

| env | 来源 | 说明 |
|---|---|---|
| `DSH_ARCHIVE_PLATFORM_URL` | spec 字面值（k8s 配置段 / ConfigMap） | 平台内部端点基址 |
| `DSH_INTERNAL_TOKEN` | secretKeyRef `{ name: spec.secretName, key: 'internalToken', optional: true }` | 桥内部端点令牌，同时作为桥出站归档令牌回落源 |
| `DSH_MCP_HMAC_SECRET` | secretKeyRef `{ name: spec.secretName, key: 'mcpHmacSecret', optional: true }` | MCP 片段验签，与归档链路无关，随既有清单一并注入 |

**跨命名空间令牌对齐**：`dsh-engine` 命名空间的 `dsh-engine-secret.internalToken` 必须与 `dsh-platform` 命名空间的 `platform-core-secret.archive-internal-token` 同值。两命名空间 Secret 互不可直读，由部署者在两处各建一次同名键（或运维 CI 同步）；代码不跨命名空间读 Secret，不给暖池 Pod 加跨命名空间 RBAC；轮换时两处同步并滚动重建暖池。落地命令与清单口径见 `deploy/README.md` §3.5 / §3.6。

### 2.3 平台侧（`platform-core`）

| 配置 / Secret | 语义 |
|---|---|
| `archive.internalToken`（Secret `archive-internal-token`） | 内部端点鉴权令牌；**未配置（空）时 local 放行**，非 local 环境必须由部署层注入 |
| 归档后端 | `ArchiveStore` 端口：`local`（本地磁盘 file://）/ `minio`（S3 兼容）；HTTP 层对后端类型透明 |

### 2.4 门户侧（`api/server`，独立工作树）

| env | 必填 | 作用域与语义 |
|---|---|---|
| `DSH_PLATFORM_BASEURL` | 代理启用时必填 | platform-core 基址；门户服务端出站使用，不下发浏览器 |
| `DSH_PLATFORM_INTERNAL_TOKEN` | 必填 | 代理平台内部端点的 `x-internal-token`；缺省回落 `DSH_PLATFORM_ADMIN_TOKEN`；仅存在于服务端环境，响应不回传 |
| `DSH_PLATFORM_ADMIN_TOKEN` | 否（回退项） | `DSH_PLATFORM_INTERNAL_TOKEN` 缺省时的回退令牌 |

## 3. 产物发现规则与上限（桥侧 diff 口径）

源码：`packages/engine-bridge/src/archive/bridge-archivist.ts`。

### 3.1 基线与差异

- **基线**：turn 开始、spawn 子进程**之前**，对 `cwd` 做一次快照：`relPath`（POSIX，相对 cwd）→ `{ size, mtimeMs }`。基线失败只记 warn，不阻断 turn。
- **差异**：turn 结束后（子进程已退出；进程被 kill / 超时路径同样触发一次 afterTurn）再扫一次，取「基线不存在的新增路径」∪「size 或 mtimeMs 变化的路径」；重命名按删 + 增处理。
- **覆盖范围**：全 cwd 增量扫描，不再单独遍历 `out/`；模型直接写在会话根目录的 `report.md` 同样能被发现。无基线（桥重启 / 惰性登记）时本轮按全量处理；本轮结束快照作为下一轮基线。

### 3.2 忽略规则（按代码实际实现逐条列）

命中任一条即跳过：

| 类别 | 规则 |
|---|---|
| 固定忽略目录段 | 路径任一段为 `.git`、`.dsh`、`.cache`、`node_modules` |
| 隐藏文件 / 目录 | 路径任一段以 `.` 开头；文件名以 `.` 开头 |
| 固定忽略文件名 | `.DS_Store`；文件名以 `~` 结尾 |
| 固定忽略后缀 | `.lock.tmp`、`.log`、`.tmp`、`.temp`、`.swp`（长后缀优先匹配） |
| 额外忽略项 | `DSH_ARCHIVE_EXCLUDE` 逗号分隔的目录段 / 文件名，命中段或命中文件名均跳过 |

### 3.3 跳过与上限

| 类别 | 口径 |
|---|---|
| 符号链接 | `lstat` 判 `isSymbolicLink()`，跳过 |
| 非普通文件 | 非 `isFile()`，跳过 |
| 单文件超限 | `size > MAX_FILE_BYTES`（默认 10 MiB）跳过并计数，记一条 warn（会话 id + 跳过数量） |
| 单 turn 数量上限 | 已上传达 `MAX_FILES_PER_TURN`（默认 200）后其余丢弃并计数，记一条 warn |
| 路径 | 上传 `relPath` 保留相对 cwd 的 POSIX 路径（如 `report.md`、`out/chart.png`），不带 `/workspace/<sid>` 前缀 |

### 3.4 去重语义

- 同一会话在 Pod 生命周期内维护已上传 `checksum`（sha256，本地现算）集合；命中集合不再重复 POST。
- 对端返回 `deduplicated=true`（命中既有内容条目）时，同样把该 checksum 记入本地集合，避免下一轮重复上传。
- 内容寻址：平台侧按 sha256 存 artifact，同内容不同 `relPath` 复用同一存储条目，返回稳定 `ref`。

### 3.5 失败隔离与日志纪律

- `archive()` / `uploadArtifact()` 的任何异常**不得上抛**到 runner / turn 结果；钩子内记脱敏 warn，`BridgeArchivist` 状态置 `failing`。
- 单文件失败不中断其余文件上传；归档整包与产物上传两步相互独立。
- 日志只允许出现：`sessionId`、`relPath`、字节数、`checksum`、HTTP status；**永不出现**令牌明文、base64 内容、文件内容片段。

## 4. 失败对照与用户可见表现

| 场景 | 桥侧 / 平台侧表现 | 门户与面板可见表现 | 处置方向 |
|---|---|---|---|
| 桥未接线（启用但缺地址 / 缺令牌 / 协议非法） | 启动一行 warn（类别：`platform-url` / `internal-token` / `url-scheme`）；钩子回落 NOOP，turn 末不归档、不上传 | 内部端点清单为空；面板空态「本会话暂无产物」 | 检查 `DSH_ARCHIVE_PLATFORM_URL` 与令牌 Secret 注入；对齐 §2.2 跨命名空间令牌 |
| 总开关关闭（`DSH_ARCHIVE_ENABLED=false/0/off`） | 钩子回落 NOOP，不发出站请求 | 清单为空；面板空态 | 部署侧确认是否有意关闭；如需产物下载则置默认启用 |
| 平台 401（令牌缺失 / 错值 / 不一致） | 出站请求非 2xx，桥记 warn、状态置 `failing`，不打断 turn；产物未入平台存储 | 无产物可列 → 面板空态；门户代理若自身拿到上游 401/403 → **403** `FORBIDDEN` | 核对桥出站令牌与平台 `archive-internal-token` 同值；Secret 是否同步到 `dsh-engine` |
| 上游不可达 / 暂不可用（【实测】缺口 B 已修） | 上传失败，桥记 warn、状态 `failing`；其余文件继续尝试 | 门户 `upstreamGetJson` 捕获 fetch / 超时异常 → **503** `ARCHIVE_UNAVAILABLE`，中文 message：超时分支「归档暂不可用：平台上游响应超时」；网络异常分支「归档暂不可用：平台上游网络不可达（…）」；上游 5xx 中文 message 透传 | 检查 platform-core / MinIO 可用性；桥侧不重试主链路，下一轮 turn 再次尝试 |
| 单文件超限 / 单 turn 数量超限 | 超限文件跳过并计数；其余文件照常上传 | 被跳过的文件不出现在清单；清单只含成功上传条目 | 调大 `DSH_ARCHIVE_MAX_FILE_BYTES` / `DSH_ARCHIVE_MAX_FILES_PER_TURN`，或核查产物为何超限 |
| 跨用户访问：按 conversationId（【实测】） | 平台 conv 映射按主体过滤，返回 `sessionId:null` | **404** `NO_SESSION_MAPPED`「当前会话尚未关联 DSH 会话，暂无产物」；同样拒绝跨用户访问，未放行 | 归属校验链：conversationId 推导 sid → `sessions/mine` 回查 |
| 跨用户访问：直传平台 sid（【实测】） | —（归属校验在门户侧，平台内部端点不感知门户主体） | **403** `FORBIDDEN`「无权访问该会话产物（会话不属于当前用户）」；cid 与 sid 不一致同样 403 | 不凭 sid 直取；sid 必须出现在我的会话清单里 |
| 会话尚未关联 DSH 会话 | — | **404** `NO_SESSION_MAPPED`「当前会话尚未关联 DSH 会话，暂无产物」 | 确认会话已分配并绑定 DSH 会话；若为重启后旧会话，见 §4.1 缺口 C |
| 产物不存在 / 已被清理 | 平台 `readArtifact` 返回 null → **404** | **404** `NOT_FOUND`「产物不存在或已被清理」 | 核对 checksum；确认产物未被 GC / 后端清理 |
| 其余上游错误 | 桥侧失败置 `failing` | 门户 **502** `UPSTREAM_ERROR` | 查 platform-core 日志与代理错误映射 |

### 4.1 已知缺口 C（【已知缺口】，未修复，不计通过）

- **触发条件**：platform-core Pod 重启（scale 0→1、rollout restart、重建）后，内存中的适配器 registry 与 conversation→sid 映射被清空。
- **现象与影响面**：
  - 门户面板按旧 conversationId 回查 → **404** `NO_SESSION_MAPPED`，列不出产物；平台 sid 别名解析因 registry 未命中回退原 sid，清单为空。
  - 归档文件在 PVC（`/data/archive-store`）持久化、**不丢失**；内部端点按桥 sid 仍可列出 / 下载。
  - 不影响：归档写入链路、单文件 / ZIP 下载完整性、跨用户拒绝校验。
- **实测复核**：`e2e-gapc-restart.json`（重启后 PVC 文件仍在、内部桥 sid 清单 200 两条、平台 sid 清单为空、门户面板 404）。
- **后续方向**：持久化会话句柄（落库 / PVC），或平台重启后由调度器 / 门户重建 conversation↔session 映射。

> 错误码与中文文案以门户 `api/server/routes/dsh.js` 的上游错误映射为准；上表为链路对账口径，不替代代码常量。

## 5. 证据索引

### 5.1 实测证据（`_probe/workspace-archive/`，2026-11-25 测试 VM k3s）

**固定命名证据（真机 / 真进程原始响应）**：

| 文件 | 内容 | 对应验收项 | 等级 |
|---|---|---|---|
| `README.md` | E2E 时间线、逐条验收结论、缺口 A/B/C 定位、证据索引、遗留与清理 | 验收结论登记 | 【实测】 |
| `e2e-portal-list.json` | 门户 admin 清单 **200**，`artifacts` 同时含 `out/note.txt`（29B）、`report.md`（85B） | 门户面板列出真实产物 | 【实测】 |
| `e2e-internal-list.json` | 内部端点按桥 sid 清单 **200**，两条真实产物（含 `file://` 内部 `ref`） | 内部端点列出（桥 id 名下） | 【实测】 |
| `e2e-internal-list-platformsid.json` | 内部端点按平台 sid 经别名解析后同取两条 | 缺口 A：平台 sid → 桥 id 解析 | 【实测】 |
| `e2e-download.json` | 门户单文件下载比对：`containerMatch` / `internalMatch` 均 `true`，字节数一致 | 单文件下载一致 | 【实测】 |
| `sha256.txt` | 四方对照：容器内源文件 / 内部端点 / 门户单文件 / ZIP 解出文件，sha256 全部一致 | 单文件与 zip 四方 sha256 一致 | 【实测】 |
| `zip-manifest.txt` | 门户 ZIP 两条目清单（relPath / 大小 / 解出 sha256） | 整包下载一致 | 【实测】 |
| `e2e-portal-zip.json` | 整包 ZIP 响应记录：两条目 `allMatch=true`，清单 / 下载 / ZIP 同源 | ZIP 同源与别名解析 | 【实测】 |
| `e2e-403.json` | 跨用户 smoke 按 conversationId 访问 → **404** `NO_SESSION_MAPPED` | 跨用户拒绝（conv 路径） | 【实测】 |
| `e2e-403-sid.json` | 跨用户 smoke 直传平台 sid → **403** `FORBIDDEN` | 跨用户拒绝（sid 路径） | 【实测】 |
| `e2e-503.json` | 上游 scale=0 触发 **503** `ARCHIVE_UNAVAILABLE` 中文 message；含 replicas 回 1、rollout、Pod 1/1、healthz 恢复证据 | 缺口 B：上游不可达中文原因 | 【实测】 |
| `e2e-gapc-restart.json` | 缺口 C 复核：重启后 PVC 文件仍在、内部桥 sid 清单 200 两条、平台 sid 清单为空、门户面板 404 | 已知缺口 C 影响面 | 【实测】 |
| `cmd-pod-files.log` | 容器内源文件 `ls` / `stat` / sha256 原始输出 | 真实落盘（非手工 POST） | 【实测】 |
| `cmd-e2e.log` | E2E 命令与 kubectl / HTTP 原始输出：暖池 env 注入、平台地址与令牌同值 | 部署接线核验 | 【实测】 |
| `unit-platform-core.log` | 平台包 typecheck + 单测：主树 307 passed / 7 skipped，wt-ui 部署源 371 passed / 7 skipped，`TSC_EXIT=0`；含 `archive-alias.test.ts` 别名解析用例 | 平台单测 | 【单测】 |
| `unit-portal-route.log` | 门户路由最小 node 测试：5 项断言 PASS（503、含 `error.code`、`ARCHIVE_UNAVAILABLE`、中文 message、不含通用英文 unknown error） | 缺口 B 单测 | 【单测】 |

**前序轮次单测 / 回执**：

| 文件 | 内容 | 等级 |
|---|---|---|
| `env-contract.md` | 桥侧 env / 端点 / 发现规则 / 失败口径冻结基线（§1–§6） | 契约基线 |
| `bridge-archive-notes.md` | 桥侧改动清单、env 对照、发现口径、失败口径、单测回执 | 【单测】 |
| `scheduler-wiring.md` | 调度器配置 / 清单接线、deploy 侧改动、跨命名空间对齐方案、单测回执 | 【单测】 |
| `unit-engine-bridge.log` | engine-bridge vitest：7 个测试文件 / 66 用例全绿，退出码 0 | 【单测】 |
| `typecheck-engine-bridge.log` | 桥 `tsc -p tsconfig.build.json --noEmit`，退出码 0 | 【单测】 |
| `unit-scheduler.log` | scheduler vitest：8 个测试文件 / 74 用例全绿，退出码 0 | 【单测】 |
| `typecheck-scheduler.log` | 调度器 `tsc -p tsconfig.build.json --noEmit`，退出码 0 | 【单测】 |

**过程与会话证据**：登录 `e2e-login-admin.json` / `e2e-login-smoke.json`；开会话 `e2e-open-session.json`、`e2e-conv-mapping.json`、`e2e-mine-admin.json`、`e2e-session-context.json`；Turn `e2e-turn-events.ndjson`、`e2e-turn-summary.json`、`e2e-turn-console.log`；部署 / 接线日志 `deploy-platform.log`、`wiring-scheduler.log`、`wait-warmpool.log`、`build-engine.log`、`build-scheduler.log`、`probe-scheduler-cfg.log`、`probe-env-raw.log`、`probe-env2-raw.log`；门户运行日志 `portal-3081.out.log` / `portal-3081.err.log`。探针脚本（`e2e-open.py`、`e2e-turn.py`、`e2e-verify-download.py`、`e2e-portal-checks.py`、`verify-round2.py`、`verify-403.py`、`verify-503.py`、`verify-gapc.py`、`test-portal-route.js` 等）均在本目录可复跑。

### 5.2 门户侧历史探针证据（独立工作树 `wt-portal-ui`，分支 `feat/dsh-presets-plugins`）

> 下列证据的产物由 `POST /internal/workspace/artifacts` **手工造入**平台存储，验证的是门户代理 / 归属校验 / 打包下载链路；**不是**真实引擎 turn 产出。真实引擎链路结论以 5.1 实测证据为准。

| 文件（`_probe/ui-correction/`） | 内容 | 状态 |
|---|---|---|
| `portal-workspace-download.md` | 门户代理三路由、归属校验、令牌与直链边界、流式 ZIP 口径、探针结论与降级项 | 已落盘（门户工作树） |
| `evidence-b3-artifacts-after.json` | admin 会话产物清单原始响应（含隐藏文件未过滤清单层的现状说明） | 已落盘（门户工作树） |
| `evidence-b3-sha256.json` | 源文件 / 门户单文件 / ZIP 条目三方 sha256 比对（探针造入产物） | 已落盘（门户工作树） |
| `evidence-b3-forbidden-smoke.json` | 换用户访问他人会话 403 原始响应（探针造入产物） | 已落盘（门户工作树） |

### 5.3 未实测 / 降级项登记

| 项 | 等级 | 说明 |
|---|---|---|
| MinIO 后端 live 链路 | 【代码推导】 | local 后端已实测；local / minio 两套 store 接口对齐，MinIO 路径无实例未 live 验证 |
| 上游自然 503（归档服务进程不可用）分支 | 【代码推导】 | 现场不可达对照为 platform-core scale 0（连接拒绝 / 超时）；503 中文映射代码已在路由单测覆盖 |
| 缺口 C：会话句柄 / 映射内存态 | 【已知缺口】 | 已实测复现（见 §4.1 与 `e2e-gapc-restart.json`），尚未修复，不计通过 |
| 引擎工具受限写不出文件 | 本轮未发生 | 本轮模型确经 `write` / `bash` 工具落盘两文件；若后续复现写不出文件，按 `README.md` §6 替代路径（本地 stub 驱动真实 tool-call 写文件再走同一链路），不得用手工 POST artifact 充当引擎产物 |

### 5.4 镜像与部署注意

- **镜像 tag**：测试 VM 上 `dsh-engine` / `dsh-scheduler` / `platform-core` 三镜像同 tag `ws-archive-20261125`（非 `latest`）；本轮仅 `platform-core` 重建，引擎 / 调度器沿用既有同 tag 镜像。
- **构建源树**：`platform-core` 镜像构建源是 worktree `D:\DoubaoRepo\wt-ui`（分支 `feat/dsh-ui-correction`），不是主树；改动在两棵工作区同步，均未提交。
- **镜像导入（现场踩过的坑）**：必须先 `docker save -o /tmp/x.tar <img>` 落 tar，再 `k3s ctr -n k8s.io images import /tmp/x.tar`；`docker save | ctr images import` 管道方式会丢 tag。
- **未合并运行实例**：三棵树均未 commit / push；改动未合并进用户日常运行的 3080 门户实例，3080 全程未动；本轮门户实测走独立探针实例 3081。

## 6. 边界声明

- 内部端点（`/internal/workspace/*`）仅供平台内部链路 / 运维调用，**不进对外 OpenAI 兼容契约**；生产部署须由网络策略隔离，不挂公网网关。
- 门户代理剥离存储直链 `ref`（`file://` / `s3://`），前端只持有 `relPath / checksum / size`，一律走门户代理下载。
- 本链路不改动门户 `/workspace/*` 既有契约；不涉及 `packages/desktop`、`delivery/`；桥出站 HTTP 仅用 Node 内置 `fetch`，未新增运行时依赖。
