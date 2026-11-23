# 引擎镜像 v1（Phase 1 · 任务6）设计与交付说明

- 日期：2026-11-22
- 范围：DSH headless 引擎 + 引擎桥（engine-bridge）+ 基础插件层打成镜像；在测试 VM 构建、推本地 registry、部署 k3s 并完成端到端验证。
- **不做**：引擎适配器、调度器、门户二开；不改既有 `dsh` 命名空间；不连接生产 192.168.11.x。
- 接口契约：`docs/phase1-interfaces.md` §1（引擎桥）、§6（k3s 命名）。
- 固定引用（供暖池调度线直接使用）：镜像 tag `192.168.66.10:30002/myapps/dsh-engine:phase1-v1`，桥端口 **8100**。

---

## 1. 架构

### 1.1 镜像分层

```
┌──────────────────────────────────────────────────────────┐
│ 引擎镜像 dsh-engine:phase1-v1                              │
│                                                          │
│  基础层：DSH headless 基线镜像（devtools-min-0.2.1-rc.3）  │
│    · dsh 0.2.1-rc.3（/usr/local/bin/dsh）                 │
│    · 自带 Node 24.22.1 / npm 11.19.1 / pnpm 12.15.0      │
│                                                          │
│  桥层：/opt/dsh/bridge/                                   │
│    · dist/main.js（CommonJS，仅依赖 node 内置模块）         │
│    · package.json（无外部运行时依赖）                      │
│                                                          │
│  配置层：/opt/dsh/patch.yml                               │
│    · doubao provider 路由 + 默认模型；key 不入镜像          │
└──────────────────────────────────────────────────────────┘
```

- 基线镜像已自带 Node，**无需 multi-stage 拷贝 Node**；桥在本地编译为 `dist`，镜像内只拷产物，不在容器内做 `pnpm install` / `tsc`（规避 buildx docker-container 卡死与容器内 npm 源问题，见 Phase0 报告 §6.2）。
- 容器入口由基线默认的 web+proxy entrypoint 覆盖为 `node dist/main.js`，前台运行桥服务。

### 1.2 进程模型（单 Pod 内）

```
Pod（namespace dsh-engine，PVC 挂 /root/.dsh）
└── PID1  node dist/main.js            引擎桥（HTTP :8100）
    └── 每个 turn 起一个子进程：
        node /usr/local/bin/dsh --patch /opt/dsh/patch.yml \
             --profile headless --json [--session-id <dshSid>] -
```

- 桥本身不读取、不记录、不转发凭据明文；`DOUBAO_API_KEY` 由子进程直接继承进程环境。
- 会话持久化由 DSH 自身落盘到 `/root/.dsh`（PVC）：
  - 会话投影缓存：`/root/.dsh/storages/session_projcache/sessions/<dshSid>.json`
  - 会话日志：`/root/.dsh/sessions/--root--/<dshSid>/session.v4.jsonl.zstd`

### 1.3 会话标识（双 ID）

| 标识 | 归属 | 说明 |
|---|---|---|
| 桥外部句柄 `session-<uuid>` | 桥登记 | 客户端（适配器/调度线）持有，用于 `/v1/sessions/{sid}/turns`、DELETE |
| DSH 内部 `dshSid` | 引擎产出 | 首轮 stdout 首条 `session` 事件回报；后续 turn 以 `--session-id <dshSid>` 走磁盘续接 |

新会话首轮不传 `--session-id`；桥从 `session` 事件捕获 `dshSid` 后登记，后续 turn 携带。桥重启后持已知 id 直接打 turns 时按续接惰性登记。

---

## 2. 引擎桥 API（契约 §1 实现）

监听 `0.0.0.0:8100`。

| 方法 | 路径 | 请求 | 响应 |
|---|---|---|---|
| GET | `/healthz` | — | `200 {"ok":true,"engine":"dsh","version":"<dsh --version>"}` |
| POST | `/v1/sessions` | `{"sessionId?":"...","cwd?":"/workspace/<sid>","env?":{}}` | `200 {"sessionId":"...","cwd":"/workspace/<sid>"}`；`sessionId` 缺省由桥生成，已知 id 走磁盘续接；cwd 缺省按 `<workspaceRoot>/<sessionId>` 拼出，越出工作区根（`..`、`/etc`、`/root/.dsh` 等）返回 `400 INVALID_CWD` |
| POST | `/v1/sessions/{sessionId}/turns` | `{"input":"...","stream":true}` | `200 application/x-ndjson`，每行一个 JSON；首行 `bridge.session`，末行之后连接关闭 |
| DELETE | `/v1/sessions/{sessionId}` | `?purge=1` 可选 | `204`：默认仅回收桥内活动进程并保留会话目录（多轮/续接复用）；`purge=1` 先等子进程退出，再退避重试删除目录——**目录确实消失才回 204，仍失败回 500 `PURGE_FAILED`**，不再吞日志假成功 |

### 2.1 turn 行为

- 每次 turn 起 `dsh --profile headless --json [--session-id <sid>] -` 进程；stdin 写入 input，stdout 逐行原样透传 DSH 原生事件；进程退出即 turn 结束。
- 空闲断流：单 turn 无任何 stdout 输出超过 `BRIDGE_IDLE_TIMEOUT_MS`（默认 120000ms），杀进程并下发 `IDLE_TIMEOUT` 错误事件。
- 进程异常退出（非 0 / 被信号终止）：流末下发 NDJSON `{"type":"error","code":"ABNORMAL_EXIT",...,"stderr":...}`。
- 客户端断开连接：终止该会话全部活动 turn（`CLIENT_ABORTED`）。
- 请求体上限 1MB（`BRIDGE_MAX_BODY_BYTES`）；非法 input 返回 400 `MISSING_INPUT`；未知路由 404。

### 2.2 桥配置环境变量

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `DOUBAO_API_KEY` | — | **必需**，凭据只以环境变量注入；镜像与 Manifest 中不得出现明文 |
| `DSH_BRIDGE_PORT` | `8100` | 桥监听端口 |
| `DSH_PATCH_PATH` | `/opt/dsh/patch.yml` | patch 覆盖层路径；空串表示不注入 `--patch` |
| `DSH_WORKSPACE_ROOT` | `/workspace` | 会话工作区根（Pod 内 emptyDir 挂载点）；真实 cwd = `<workspaceRoot>/<sessionId>`，会话目录内分 `work/`、`out/`、`in/` |
| `BRIDGE_IDLE_TIMEOUT_MS` | `120000` | turn 空闲超时（ms） |
| `DSH_BIN` | `dsh` | dsh 可执行命令（可含前缀参数） |
| `BRIDGE_MAX_BODY_BYTES` | `1048576` | 请求体上限（字节） |

> 契约 §1 列出的 `DSH_PATCH_PATH` / `DSH_BRIDGE_PORT` 已实现；`DOUBAO_API_KEY` 不在桥内解析，子进程继承进程环境。

### 2.3 错误模型

- HTTP 层错误：`4xx/5xx + {"error":{"code","message"}}`。
- turn 内引擎错误：仍以 NDJSON `{"type":"error",...}` 下发，不中断 HTTP 头。

### 2.4 会话句柄与续接语义（open 显式 id 结论）

**结论：v1 不在桥层预建磁盘会话，代码不改。**

- 桥是无状态代理，会话落盘格式（`session.v4.jsonl.zstd` + projcache json）由 DSH 持有并校验；桥伪造占位文件可能导致 dsh 启动校验失败或状态污染。
- 契约 §1 的「已知 id 走磁盘续接」前提是磁盘上已存在该会话；`open` 不做磁盘存在性校验（无状态）。若 id 在磁盘不存在，首个 turn 子进程报错，桥以 NDJSON `error`（`ABNORMAL_EXIT` / 引擎错误）原样下发，不伪造成功会话。
- 用一次空 turn 预热来建会话会产生垃圾会话并占用模型配额，成本不可接受；磁盘层占位同样有格式损坏风险，均不采用。
- **桥重启后续接**：适配器 / 调度器需保存「桥外部句柄 → DSH 内部 dshSid」映射；重连时把引擎内部 dshSid 作为 `sessionId` 回传 `POST /v1/sessions`，桥据此以 `--session-id <dshSid>` 续接磁盘会话。
- 可选后续增强（非本阶段，需先改契约）：`open` 对显式 id 做磁盘存在性检查，不存在则返回 404 `SESSION_NOT_FOUND`；当前契约未规定该错误码，故不提前实现。

---

## 3. 基础插件层

### 3.1 v1 默认工具栈（headless profile 出厂默认，未做增删）

依据镜像内 `dsh --profile headless --dump-default-config` 实测（证据 `default-headless-config.yml`）。暴露给 Agent 的工具插件：

| 工具插件 id | 包 | 能力 |
|---|---|---|
| `tool-fs` | `@deepseek-ai/dsh-tool-fs` | 文件读 / 写 / 替换 / 编辑 |
| `tool-fs-search` | `@deepseek-ai/dsh-tool-fs-search` | grep / glob 内容与文件搜索 |
| `tool-bash` | `@deepseek-ai/dsh-tool-bash` | Shell 命令（linux 启用；`tool-pwsh` 仅 win32 启用） |
| `tool-jobs` | `@deepseek-ai/dsh-tool-jobs` | 后台任务 |
| `tool-skill` | `@deepseek-ai/dsh-tool-skill` | 技能（skill）调用 |
| `tool-subagent` / `tool-subagent-fork` | `@deepseek-ai/dsh-tool-subagent` | 子代理 spawn / fork |
| `tool-web` | `@deepseek-ai/dsh-tool-web` | 联网检索 / 抓取 |
| `tool-todo` | `@deepseek-ai/dsh-tool-todo` | 待办清单 |
| `tool-goal` | `@deepseek-ai/dsh-tool-goal` | 目标驱动 |
| `tool-workflow` | `@deepseek-ai/dsh-tool-workflow` | 工作流 |
| `tool-subagent-control` | `@deepseek-ai/dsh-tool-subagent-control` | 子代理控制 / 列表 |

配套出厂默认能力（非工具面）：LLM 路由、会话持久化（jsonl + zstd）、存储（json 后端）、权限预设（read-only / workspace-write / danger-full-access）、沙箱（subprocess / fs / bash-sandbox）、审批、压缩与 checkpoint 策略、子代理、MCP 资源等。

**插件生命周期口径（与契约 §1 一致）**：桥每 turn 起一个独立 dsh 子进程；插件每轮从本地缓存重载，MCP 连接每轮随子进程重建。对外表述为「会话内插件清单稳定、每轮从本地缓存快速加载」，**不称「插件常驻在实例里」**。

### 3.2 启用方式

- 工具栈由 headless profile 默认启用；镜像内 `/opt/dsh/patch.yml` 只覆盖 provider 路由与默认模型，不禁用任何出厂工具。
- 权限模式由环境变量 `DSH_PERMISSION_MODE` 控制（默认 `workspace-write`；`danger-full-access` 关闭审批）。

### 3.3 增删插件的方法

1. **叠加覆盖层（推荐，不改镜像层）**：在 `deploy/engine/patch.yml`（或挂载到 `DSH_PATCH_PATH` 的文件）中以插件 id 增加条目；`disabled: true` 关闭某插件，`config:` 覆盖其配置。格式参照基线 dump 的 `- id / name / disabled / config` 结构。
2. **配置目录挂载**：把自定义 patch / 配置挂进 Pod（PVC 或 ConfigMap），`DSH_PATCH_PATH` 指向该文件；改动在**下一轮**（下一个 dsh 子进程）生效。本期不做面向运行中子进程的热生效 / 延后应用逻辑。
3. **镜像内固化**：需要随基线一起打包的新插件，在 Dockerfile 层追加 `COPY`，并在 patch 中登记；构建参数 `NODE_IMAGE` / `NPM_REGISTRY` 预留给未来在构建阶段接入内网 npm 源。

> 本镜像已包含桥与 per-turn patch 合成挂点（`DSH_PATCH_PATH` + spawn 时 `--patch`）；MCP 令牌与插件声明在 Phase 2 随增量落地（见 §3.4 与 §11 Phase 2 待办）。本期不实现 MCP 网关令牌、不内置第三方 MCP 服务器。

### 3.4 MCP 客户端行为（0.2.1-rc.3 基线实测）

- **建连时机：启动即建连（eager），非懒连接。** 源码位置：基线镜像内
  `/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-mcp-client/lib/index.js`。
  插件激活入口 `apply(ctx, config)` 调 `startConnection`；`startConnection` 返回句柄内 `settling = connectGeneration(true)`；
  `connectGeneration(startup)` 先 `createTransport(config)`，再 `await generation.connect(transport)`，随后 `enqueueSync` 做 `listTools` 初始工具发现。
  即 MCP server 在插件激活 / dsh 子进程启动阶段完成连接与初始工具清单同步，**不是**首次工具调用时才建连。
- 传输方式：`stdio` 由 SDK 拉起子进程；`streamable-http` 在 connect 阶段打开 URL。启动失败按 reconnect 策略重试；`failOnStartupError` 默认 `false`——连接失败不阻断启动，对应工具不注册，需在日志 / 错误事件中兜底。
- **对 per-turn 合成的含义**：Phase 2 每轮合成 patch 中的 MCP 片段，会在该轮子进程启动时建连；MCP server 不可达时当轮工具缺失，适配器侧需感知并回报。
- **patch 覆盖层验证（低成本，无模型调用）**：在基线镜像内分别用两组 patch（A 关 `tool-fs`、B 关 `tool-bash`）跑 `dsh --patch <file> --profile headless --dump-config`，合成结果中被禁插件状态与 patch 一一对应，**`--patch` / `DSH_PATCH_PATH` 覆盖层生效**。注意 `--dump-default-config` 不接受 `--patch`，对比合成结果须用 `--dump-config`。证据：`_probe/phase1/engine/patch-env-check/`（`README.md`、`patch-env-conclusion.txt`、`dump-compare.txt`、`mcp-client-lifecycle.txt`）。

---

## 4. 镜像构建

### 4.1 构建参数（环境差异全部参数化，换内网仓库/基础镜像时代码零改动）

| ARG | 默认值 | 说明 |
|---|---|---|
| `DSH_BASE_IMAGE` | `192.168.66.10:30002/myapps/deepseek-harness:devtools-min-0.2.1-rc.3` | DSH headless 基线镜像 |
| `NODE_IMAGE` | `node:24-alpine` | 预留：当前桥零依赖、运行阶段不另装 Node；未来需在镜像内装依赖时启用 |
| `NPM_REGISTRY` | `https://registry.npmmirror.com` | 预留：当前构建期不访问 npm 源；未来启用构建阶段时切内网私有源 |

### 4.2 容器构建三硬约束落点（沿用 Phase0 §6.2）

1. **lockfile 一致性**：桥在本地编译期保证依赖一致；镜像内无 install 步骤，不存在 frozen-lockfile 失败面。
2. **无 GUI**：服务端镜像不引入 Electron 二进制（`ELECTRON_SKIP_BINARY_DOWNLOAD` 约束在本模式下无触发面）。
3. **node-linker**：桥零外部运行时依赖，无 pnpm isolated 软链缺失问题。

### 4.3 构建步骤（测试 VM 192.168.66.10）

```bash
# 本机（仓库根）：先编译桥产物
pnpm --filter @dsh/engine-bridge build

# 一键：本地编译 → 上传上下文 → VM docker build → inspect → push 本地 registry
python scripts/engine/build_image.py
# 仅构建不推送：
python scripts/engine/build_image.py build-only
# 复用已有 dist 跳过本地编译：
SKIP_LOCAL_BUILD=1 python scripts/engine/build_image.py
```

VM 上实际构建命令（`DOCKER_BUILDKIT=1`，显式 amd64；**禁用** buildx docker-container builder，会卡死）：

```bash
cd /home/raticat/dsh-engine/context
DOCKER_BUILDKIT=1 docker build --platform linux/amd64 \
  --build-arg DSH_BASE_IMAGE=<基线镜像> \
  --build-arg NODE_IMAGE=node:24-alpine \
  --build-arg NPM_REGISTRY=<npm 源> \
  -f deploy/engine/Dockerfile \
  -t 192.168.66.10:30002/myapps/dsh-engine:phase1-v1 .
docker push 192.168.66.10:30002/myapps/dsh-engine:phase1-v1
```

### 4.4 磁盘纪律

- 构建前 `df -h /`，可用低于 1GB 停止（`MIN_DISK_GB=1`）。
- 大层操作前先清理无用镜像 / dangling 层 / build cache；本阶段 VM 根分区约 8.2GB 可用，无新镜像拉取余量。

---

## 5. 部署（k3s，命名空间 `dsh-engine`）

### 5.1 资源清单（全部新建，既有 `dsh` ns 只读复用）

| 资源 | 名称 | 说明 |
|---|---|---|
| Namespace | `dsh-engine` | 本任务与暖池共用，见契约 §6 |
| PVC | `dsh-engine-data` | 2Gi local-path，挂 `/root/.dsh` |
| Deployment | `dsh-engine-test` | replicas=1，镜像 `dsh-engine:phase1-v1`，容器端口 8100 |
| Secret | `dsh-engine-secret` | Opaque，key `doubaoApiKey`，经 `secretKeyRef` 注入 `DOUBAO_API_KEY` |
| Service | `dsh-engine-test` | NodePort，selector `app=dsh-engine-test` |

- 探针：readiness `/healthz`（initialDelay 3s / period 3s / fail 10）；liveness `/healthz`（initialDelay 10s / period 10s / fail 3）。
- 资源：request 50m CPU / 64Mi 内存；limit 500m CPU / 512Mi 内存（Burstable）。
- Pod 模板注解 `dsh/revision: phase1-v1`：调度线对账按 revision 判定 draining，标注当前修订避免被误判为旧版本实例回收。

### 5.2 凭据注入

- **Secret（本阶段落地方式）**：命名空间 `dsh-engine` 内创建 Secret `dsh-engine-secret`，key `doubaoApiKey`；Deployment 经 `secretKeyRef` 映射为容器环境变量 `DOUBAO_API_KEY`（`optional: true`）：

  ```yaml
  env:
    - name: DOUBAO_API_KEY
      valueFrom:
        secretKeyRef:
          name: dsh-engine-secret
          key: doubaoApiKey
          optional: true
  ```

- **创建命令**（`scripts/engine/inject_secret.py`）：从既有 `dsh` ns Running Pod 的 `/root/.dsh/.credentials.yaml` **只读**抽取 `DOUBAO_API_KEY`，经 SSH stdin 写入 `kubectl apply -f -`；key 不写仓库、不写 VM 文件、不进日志/证据，证据清单替换为 `<REDACTED>`，核验只打印变量名与长度。

  ```bash
  python scripts/engine/inject_secret.py create   # 抽取 -> 建 Secret -> 核验
  python scripts/engine/inject_secret.py verify   # 仅核验 Secret 与 Pod env（长度，不回显值）
  ```

- **Pod 重建才生效**：`secretKeyRef` 在 Pod 创建时解析；Secret 创建前已存在的 Pod 不会自动拿到环境变量，必须重建（测试 Deployment 删 Pod 由 ReplicaSet 重建；暖池实例由调度线滚动重建，见 §9.2）。
- **生产 / 正式环境**：Secret 应由凭据服务或部署流水线下发并轮换；禁止把 key 写进镜像、Manifest 明文或仓库。镜像内 patch 只以 `apiKeyEnv: DOUBAO_API_KEY` 引用环境变量，不含任何 key 值。

### 5.3 部署命令

```bash
# 应用（抽取既有 dsh Pod 内 key 只读注入 → 渲染清单 → apply → 等待 rollout）
python scripts/engine/deploy.py apply

# 查看 Deployment / Pod / Service 状态与 NodePort
python scripts/engine/deploy.py status

# 下线（保留 PVC；--purge-pvc 连 PVC 一并删除）
python scripts/engine/deploy.py down
python scripts/engine/deploy.py down --purge-pvc
```

---

## 6. 验证结果与命令

### 6.1 验证项（`scripts/engine/verify.py`）

1. `GET /healthz` → ok + dsh 版本。
2. `POST /v1/sessions` 建会话；首轮 turn「读 /tmp/x.txt 第一行」→ NDJSON 出现 `tool_call` → `tool_result` → `final`，顺序正确，final 带回答文本。
3. 第二轮 turn 运行期 `kill -9` dsh 子进程 → 流末下发异常/错误事件；磁盘会话文件保留。
4. 同 sessionId 第三轮续接 → 出现 `session` 事件、复用同一 DSH 会话、`final` 带回答文本（补做未完成任务）。
5. 并发采样桥 + dsh 进程 RSS 峰值。
6. `DELETE /v1/sessions/{sid}` → 204。

### 6.2 实测结果（2026-11-22，Secret 注入后 Pod `dsh-engine-test-6b4598f79b-h6f4s`）

| 验证项 | 结果 |
|---|---|
| 镜像内 patch.yml / 桥产物就位，`dsh --version` | PASS，0.2.1-rc.3 |
| Secret `dsh-engine-secret/doubaoApiKey` 注入 `DOUBAO_API_KEY` | PASS，Pod env 长度 46（值不回显），Deployment 无内联明文 |
| `/healthz` | PASS，`{"ok":true,"engine":"dsh","version":"0.2.1-rc.3"}` |
| 建会话 | PASS |
| 首轮 tool_call(read) / tool_result / final 透传，顺序正确 | PASS，final 答出 `PHASE1-ENGINE-OK`（真实正文，非 error 事件） |
| 首轮拿到 DSH 内部会话 id | PASS |
| RSS 采样 | PASS，峰值 RSS ≈ 202,748 KB（桥 node ≈ 57MB；dsh 子进程 ≈ 197MB） |
| 强杀后异常/错误事件 | PASS（`bridge.session` + `error`） |
| 强杀后磁盘会话文件保留 | PASS |
| 续接复用同一 DSH 会话 | PASS，resumed == real dshSid |
| 续接 final 带回答文本 | PASS，`PHASE1-ENGINE-OK` |
| DELETE 204 | PASS |

### 6.3 手动复跑

```bash
# 端到端验证（自动选 NodePort；Service 缺失时直连 podIP:8100 兜底）
python scripts/engine/verify.py
```

健康检查直连示例（在 VM 上）：

```bash
curl -s http://<podIP>:8100/healthz
curl -s -X POST http://<podIP>:8100/v1/sessions -H 'Content-Type: application/json' -d '{}'
```

---

## 7. 回滚方式

1. **下线引擎工作负载**（保留会话数据 PVC）：
   ```bash
   python scripts/engine/deploy.py down
   ```
2. **回退镜像 tag**：把 Deployment `image` 指回上一版本镜像（或重新 `apply` 旧 tag 的清单），`rollout status` 等待就绪。
3. **彻底清理**（含会话数据，谨慎）：
   ```bash
   python scripts/engine/deploy.py down --purge-pvc
   ```
4. 基线镜像、既有 `dsh` ns 资源在本任务中未被修改；回滚不影响 `dsh` ns 既有部署。

---

## 8. 供给调度器的固定引用

- 镜像：`192.168.66.10:30002/myapps/dsh-engine:phase1-v1`
- 桥端口：**8100**（容器端口 / targetPort 固定）
- 调度线暖池实例应按此镜像 + 端口引用；引擎地址形如 `http://<host>:<nodePort>` 或 `http://<podIP>:8100`。
- 镜像 ID：`sha256:baf41bd7836729ddf04ab28c0d68882ca2b928dcf29c1397f70b619a632d5b62`
- 镜像大小：1,163,700,038 字节（约 1.08 GiB）；arch=amd64，os=linux
- push digest：`sha256:9ead6ed46b4e50fff2250826ab50a6309a4b5bb12024ae8c0487991f33c4eace`

---

## 9. 遗留阻塞与已知问题

1. **调度控制器跨工作负载回收（调度线侧缺陷，我方边界内不可改）**：`dsh-scheduler` ns 的调度控制器每 10s 对账，曾把本任务引擎 Pod 判为 draining 回收（`drain-recycle`）、把本任务 Service 判为残留删除（`service-gone`）。
   - 已处置（我方边界内）：Pod 模板加 `dsh/revision: phase1-v1` 注解后，Pod 连续观察 110s+ 无重启、未再被 drain-recycle；`verify.py` 在 Service 缺失时直连 `podIP:8100` 兜底。
   - 未根治：Service 名不匹配 `warmpool-<pod后缀>` 命名，`service-gone` 判定不受 revision 注解影响，本任务 Service 仍可能被周期性删除；调度源码选择器与线上行为不一致属调度线问题，按文件边界禁止改 `packages/scheduler/**` / `deploy/scheduler/**`，需调度线修选择器隔离（只对账 `app=warmpool` 工作负载）。
2. **NodePort 不稳定**：本任务 Service 被删除后 NodePort 不固定；暖池实例 NodePort 由调度线分配。验证链路以 podIP:8100 为准。
3. **arm64 镜像**：测试环境为 x86，Phase 1 仅出 amd64。2026-11-23 段 2 已补调度器 arm64：`192.168.66.10:30002/myapps/dsh-scheduler:node24-arm64-v1`，manifest/config blob 证明 `architecture=arm64`、9 层；**未导入 containerd、未在 x86 运行**，需原生 arm64 节点验证。引擎基线 / 桥 arm64 仍未构建（生产鲲鹏 920 / 麒麟 V10 另立批次）。
4. **节点内存水位偏紧**：16Gi 节点已绑定 Pod 请求量约 15.4Gi；本镜像单 turn 峰值 RSS ≈ 193MB（dsh 子进程）+ 桥 ≈ 57MB；暖池并发上限需按生产节点内存重算。
5. **暖池需滚动重建才能拿到新 Secret**：`secretKeyRef` 在 Pod 创建时解析；Secret 创建前已运行的暖池 Pod 仍无 `DOUBAO_API_KEY`（抽查 NO_KEY）。暖池 Deployment 引用已正确指向 `dsh-engine-secret/doubaoApiKey`，**无需改引用**；需调度线触发暖池滚动重建（或等现有实例被回收后新副本拉起），新副本会自动注入。本任务边界不删除暖池 Pod。
6. **观察到一次 in-place 容器重启（根因未定位）**：验证期间我方 Pod 出现 1 次容器重启，`lastState.exitCode=255`、`reason=Unknown`；dmesg 无 OOM 记录、事件与 kubelet 日志无探针杀死记录、审计无针对我方 Pod 的 drain-recycle。重启后 Pod 自动恢复，复跑端到端验证全部 PASS。当前未复现；后续若再发，需抓桥进程 stderr / runtime 事件进一步定位（不影响本阶段验收结论）。
7. **正式环境凭据**：本阶段 Secret 由测试脚本从既有 dsh Pod 只读抽取创建；生产必须由凭据服务 / 部署流水线管理 Secret 并轮换，禁止 key 入镜像、Manifest 明文或仓库。
8. **磁盘压力下 kubelet image GC 会清掉 k3s containerd 本地镜像（2026-11-23 实测）**：VM 根盘打满触发 image GC 后，`dsh-engine:phase1-v1`、`dsh-scheduler:phase1-v1`、`warmpool-placeholder:phase1-v1` 从 containerd 被清掉；而 30002 Harbor 当时 Pending、`ss -ltn` 无监听，Pod 重建直接 `ImagePullBackOff`，表象像“暖池挂了”，实为本地镜像缺失。恢复命令：
   ```bash
   docker save <ref> | sudo k3s ctr -n k8s.io images import -
   ```
   **硬约束：镜像必须能在本地固化/离线导入，不能依赖 30002 可用**；任何一次 GC、Pod 重建或节点重启前，先确认 containerd 内目标 tag 仍在（`sudo k3s ctr -n k8s.io images ls -q | grep <name>`）。构建/导入后把镜像 ID 与 tag 记入发布清单，禁止只留 docker daemon 一份。
9. **vllm 大层看似删不掉（复盘）**：`vllm/vllm-openai` 与 `docker.m.daocloud.io/vllm/...` 两个 tag 指向同一 image ID，且一个 `Created` 状态容器 `pin` 钉住该层；只删 tag 不会归还空间。先 `docker inspect pin` 留证到 `VM:/home/raticat/pin-container-inspect.json`，再删容器，25G 才真正释放。清理大镜像前必须查 `docker ps -a` 与 `docker image inspect` 的共享层引用，不能只看 `docker images` 的 tag 数。


---

## 10. 证据索引

目录：`D:\DoubaoRepo\DSH产品化重构\_probe\phase1\engine\`

| 证据 | 文件 |
|---|---|
| 构建日志 | `build.log` |
| 镜像 ID / 大小 / 架构 / 磁盘前后 | `image-info.txt` |
| 部署清单（脱敏） | `deploy-manifest.redacted.yaml` |
| Secret 清单（脱敏）/ 核验记录 | `secret-manifest.redacted.yaml`、`secret-verify.txt` |
| 部署状态快照 | `deploy-status.txt`、`final-status.txt` |
| healthz 响应 | `healthz.json` |
| 会话创建 | `session.json` |
| 首轮工具调用流 | `turn1.ndjson` |
| 强杀轮流 | `turn2-killed.ndjson` |
| 续接轮流 | `turn3-resume.ndjson` |
| RSS 采样 | `rss.txt` |
| 验证报告汇总 | `verify-report.txt` |
| headless 默认插件配置 dump | `default-headless-config.yml` |
| 镜像内静态检查 | `image-inside.txt` |

### 源码与脚本落点

| 交付物 | 路径 |
|---|---|
| 桥包源码 / 单测 | `packages/engine-bridge/`（`src/config.ts`、`types.ts`、`runner.ts`、`http-server.ts`、`main.ts`、`bridge.test.ts`） |
| 引擎镜像 Dockerfile / patch | `deploy/engine/Dockerfile`、`deploy/engine/patch.yml` |
| 构建 / 部署 / 验证 / 凭据脚本 | `scripts/engine/engine_lib.py`、`build_image.py`、`deploy.py`、`verify.py`、`inject_secret.py` |

### 本地质量门

- `pnpm --filter @dsh/engine-bridge lint`：通过（0 warning）
- `pnpm --filter @dsh/engine-bridge test`：7 例全部通过（healthz、完整流 tool_call<tool_result<final、续接 argv 带 `--session-id`、crash ABNORMAL_EXIT+stderr、hang IDLE_TIMEOUT、DELETE 204、400/404）
- `pnpm --filter @dsh/engine-bridge build`：tsc 编译通过

---

## 11. Phase 2 待办（MCP 网关令牌增量，本期不实现）

> 来源：`prompts/Phase1-MCP用户令牌增量交接说明.md`。本期只做文档口径修正与两项低成本验证（§3.4），以下增量**均不在 Phase 1 交付内**；对适配器 facade、调度器暖池主流程、LibreChat 登录/SSE 链路、ARM64 构建链零影响。

### 11.1 增量清单（1–7）

| # | 增量 | 要点 | 影响线 | Phase 1 状态 |
|---|---|---|---|---|
| 1 | 门户新增「用户 MCP 令牌」服务 | 申请 / 查询 / 轮换（双活过渡）/ 吊销 / 审计导出；只存 hash 不存明文；claims 带 user_id / preset / scope | 门户、四库网关 | 未实现，无既有令牌逻辑 |
| 2 | 令牌分两层：用户主令牌 + 按插件派生受限令牌 | 主令牌只在门户侧，不下发 Pod / 不进浏览器；注入插件的是按 {插件 + 会话} 派生的受限令牌，scope 仅覆盖该插件声明的 server 与 allowedTools，TTL 跟会话走 | 门户、桥 | 未实现 |
| 3 | 插件包携带 MCP 声明片段 | 包内 `mcp.fragment.yml`：endpoint、tokenRef（引用名，不写字面值）、allowedTools、lazy 开关、timeout；随 tarball 分发并验签；新增供应链校验：endpoint 仅允许平台预置 MCPHub 域名/端口、tokenRef 仅允许预置命名空间 | 插件打包规范、桥、MCPHub | 未实现 |
| 4 | 桥新增「每 turn patch 合成器」（桥内部组件，不进对外契约） | spawn 时按 turn 设 `DSH_PATCH_PATH=/run/dsh/sessions/<sid>/patch.yml`（tmpfs，0600）；内容 = base patch + 已授权插件 mcp 片段 + tokenRef 解析为派生令牌；进程退出文件与令牌一起消失；不改 Pod 模板、不改 DSH 核心 | 桥（引擎镜像线） | 挂点已预留（§3.4 覆盖层已验证生效）；合成逻辑未实现 |
| 5 | 工具可用性三级取交集 | 实际可用工具 = 插件声明 allowedTools ∩ 派生令牌 scope ∩ MCPHub 服务端策略；任一级收窄即生效，服务端最后一票 | MCPHub、四库网关 | 未实现 |
| 6 | MCP 连接时机 | 设计意图：插件 activate 时才建连，deactivate / 进程退出即断。**基线实测（0.2.1-rc.3）为 eager**：插件激活 / 子进程启动阶段即建连并同步工具清单，非懒连接（证据见 §3.4）；懒连接是否支持待 DSH 版本升级后复验，本期按 eager 兜底 | 桥、DSH 基线 | 结论已取证；懒连接能力待验 |
| 7 | 审计主体细化 | 审计事件补 `mcpPrincipal`（user_id + plugin_id + token_id），MCP 调用可归到「人 + 哪个插件 + 哪把令牌」，不只归到 Pod | 审计线、四库网关 | 未实现 |

### 11.2 三项待上层拍板决策（团队不自行选择）

1. **令牌粒度**：每用户一把主令牌 + 按插件派生受限令牌（建议，爆炸半径锁单插件），还是每用户一把、插件直接引用（省事但等于把用户全权限交给第三方插件，风险高）。
2. **主令牌存放**：门户库存 hash（简单，明文仅内存短暂出现；内网交付建议先 hash），还是引入本地 KMS / 加密列（更安全，多一层运维）。
3. **插件是否允许声明自建 MCP 端点**：建议一律禁止，只能引用平台预置 MCPHub 端点；放开等于允许插件把数据外传到任意地址。

### 11.3 Phase 2 待补验证

- 多会话并发时 tmpfs 路径隔离：同机 5 个会话并发，确认各自 patch 与令牌互不可见。
- 每 turn 合成 + 插件加载耗时：测首 token 延迟增量，判断常用插件是否需打进镜像预热。
- 懒连接复验：DSH 后续版本若支持 lazy，再核对 §3.4 结论。
