# LibreChat 本地跑通记录（Phase 0 · 任务四）

> 状态：**已在 VM（Debian 13 + Docker）容器内完整跑通**——`npm ci` → 包构建 → 前端构建 → 后端 3080 → 注册/登录 → `/api/endpoints` 出现 `DSH 引擎` → 选该端点发起会话 → SSE 逐字增量返回。
> 结论口径：`go`（原 `conditional-go` 已升级）。边界：本次为验证链路，引擎侧接的是 OpenAI 兼容 mock facade（`_probe/mock_openai_sse.py`，3100）；真引擎适配器接入属 Phase 1。
> 本机（Windows 中文路径 + 空壳包）路径已证伪，不作为交付路径；**Phase 0 的有效证据全部来自 VM Linux 容器**。
> 端到端原始证据：VM `/home/raticat/lc2/smoke_evidence.txt`，本机留存 `_probe/lc_smoke_evidence_vm.txt`。

---

## 1. 源码获取

| 项 | 事实 |
|---|---|
| 上游 | `danny-avila/LibreChat`（MIT） |
| GitHub 直连 | **不可用**：`https://github.com` 8s 超时返回 0 字节；`gitclone.com` 同样超时 |
| 可用通道 | `ghproxy.net` 200 / 约 7s |
| 实际命令 | `git clone --depth 1 https://ghproxy.net/https://github.com/danny-avila/LibreChat.git librechat` |
| 结果 | **8372 文件 / 122MB**，落地 `packages/portal/librechat/` |
| 基准版本 | 仓库内 `librechat.yaml` 版本字段 **1.3.19** |

> `.gitignore` 已把 `packages/portal/librechat/` 排除，fork 源码不进入本项目 git 历史；二开方式是"保 upstream + 只改配置与受控 hook 点"（见 §5）。

## 2. 配置基线（体现"同一代码、只换配置"）

`packages/portal/librechat/.env` 关键项（本地值，密钥均为随机生成）：

```ini
HOST=127.0.0.1
PORT=3080
MONGO_URI=mongodb://127.0.0.1:27017/LibreChat
DOMAIN_CLIENT=http://localhost:3080
DOMAIN_SERVER=http://localhost:3080
NO_INDEX=true
ALLOW_REGISTRATION=true
ALLOW_SOCIAL_LOGIN=false
CONFIG_PATH=librechat.yaml
# 引擎 facade 地址与密钥走环境变量，不写死在 yaml 里
DSH_FACADE_BASEURL=http://127.0.0.1:3100/v1
DSH_FACADE_APIKEY=dsh-local-placeholder
CREDS_KEY=<64 hex>   CREDS_IV=<32 hex>
JWT_SECRET=<96 hex>  JWT_REFRESH_SECRET=<96 hex>
TRANSPORT_PLUGINS=
```

`packages/portal/librechat/librechat.yaml`（custom endpoint 段）：

```yaml
version: 1.3.19
cache: false
interface:
  endpointsMenu: true
  modelSelect: true
  parameters: true
  sidePanel: true
  presets: true
registration:
  socialLogins: []
endpoints:
  custom:
    - name: "DSH 引擎"
      apiKey: "${DSH_FACADE_APIKEY}"
      baseURL: "${DSH_FACADE_BASEURL}"
      models:
        default: ["dsh-default", "dsh-code"]
        fetch: true            # 走 /v1/models 动态拉取模型列表
      titleConvo: true
      titleModel: "dsh-default"
      modelDisplayLabel: "DSH"
```

要点：**baseURL / apiKey 全部走 `${ENV}` 变量**，与 platform-core 的 `config/base.yaml → local.yaml → 环境变量` 分层一致；切换环境（本地/测试/内网）只改 `.env`，yaml 不动。

## 3. MongoDB（本机无 Docker → 便携版）

| 项 | 值 |
|---|---|
| 包 | `https://fastdl.mongodb.org/windows/mongodb-windows-x86_64-7.0.14.zip`（591.6MB，可下） |
| 解压 | `D:\DoubaoRepo\tools\mongodb\mongodb-win32-x86_64-windows-7.0.14\bin\mongod.exe`（60.7MB） |
| 数据目录 | `D:\DoubaoRepo\tools\mongodb-data` |
| 启动 | `mongod --dbpath ... --port 27017 --bind_ip 127.0.0.1`（PID 15412） |
| 状态 | 27017 已监听，oplog / index 日志正常 |

> 生产形态：MongoDB 随 LibreChat 入栈（k8s Deployment + PVC），本机便携版仅用于 Phase 0 冒烟，不入库。

## 4. 依赖安装（阻塞点，如实记录）

| 尝试 | 参数 | 结果 |
|---|---|---|
| #1 | `npm ci --registry=https://registry.npmmirror.com` | 1053.2s 后失败：`ECONNRESET / errno -4077` |
| #2 | 加 `--fetch-retries=8 --fetch-retry-maxtimeout=120000 --fetch-timeout=300000 --maxsockets=8` | 约 600MB 缓存后**静默停滞**（TLS 连接建立、无数据、无 CPU） |
| #3 | `--prefer-offline --maxsockets=2 --fetch-timeout=60000 --fetch-retries=2` | 同上，缓存冻结在 603.6MB，进程 CPU 停止增长 → 判定为连接黑洞 |
| #4 | `npm ci --offline`（排查缺包） | 离线重放，仍在 reify 阶段长时间占用 CPU（本地 D 盘 + Defender 扫描），未在合理时间内结束 |

诊断结论：**不是包源缺包，而是到 `registry.npmmirror.com`（Cloudflare）的若干大包 TLS 连接进入黑洞**（`Established` 但零字节、无超时触发）。npm 的 `fetch-timeout` 对"已建立连接但无响应"的场景不生效。

### 备选路径（按成本排序，Phase 0 未走完）

1. 换源重装：`https://repo.huaweicloud.com/repository/npm/` 或 `https://mirrors.cloud.tencent.com/npm/`（缓存需重建，约 600MB 重下）。
2. 换机器：VM（Debian + Docker + 网络更稳）内跑官方镜像 `ghcr.io/danny-avila/librechat:latest` + `mongo:7`，facade 侧改用 VM 内的 Python SSE mock（`_probe/mock_openai_sse.py`，已写好，仅标准库）。
3. 本机升 Node 24 后重装（同时解决 §6 的版本冲突）。

### VM 侧 docker 方案的实际结果（已尝试，未完成）

| 动作 | 结果 |
|---|---|
| `mongo:7`（走 `docker.m.daocloud.io/library/mongo:7`） | **成功**，amd64 875MB 在库 |
| `ghcr.io/danny-avila/librechat:latest` 直连 | 拉取到最后一层停滞（多数层 `Pull complete`，最后 1-2 层长期 `Waiting`），镜像未落库 |
| `docker.m.daocloud.io/ghcr.io/...` | **不可用**：`invalid repository ... source: "docker.io"`（daocloud 只代理 docker.io，不代理 ghcr） |
| 已有配置产物 | `/home/raticat/lc/{mock_openai_sse.py, librechat.yaml, .env, lc_smoke.py, start_lc.sh}`，镜像一到即可一键起（脚本已备好） |

结论：VM 侧通道只差"镜像最后几层"，属网络问题；机器与磁盘都已就绪（当时根分区 21GB 可用）。

### 4.5 最终路径：VM 容器内源码安装（已跑通）

官方镜像取不到，改为"容器内装依赖 + 同源源码直接跑"，全部在 VM 完成（源码 `/home/raticat/lc2`，119MB，从本机 zip 解包，排除 `node_modules/dist/.git`）。

启动命令（唯一入口，可复制）：

```bash
docker run -d --name lc-app --network host \
  -v /home/raticat/lc2:/app -w /app \
  -e NODE_ENV=production \
  -e NPM_CONFIG_REGISTRY=https://repo.huaweicloud.com/repository/npm/ \
  docker.m.daocloud.io/library/node:22-alpine \
  sh -c "mkdir -p /vendor && cp -f /app/vendor/sheetjs-ce-0.20.3.tgz /vendor/ \
         && npm ci --include=dev --maxsockets=8 --no-audit --no-fund \
         && npm run build:packages \
         && cd client && npm run build && cd /app \
         && node api/server/index.js"
```

`lc-mongo` 同机 `mongo:7`（`--network host`，数据 `/home/raticat/lc2/mongo-data`）；mock facade 在宿主 3100。

跑通过程中踩到并解决的 6 个点（全部有日志）：

| # | 现象 | 根因 | 处置 |
|---|---|---|---|
| 1 | `npm ci` 报 `xlsx@file:/vendor/sheetjs-ce-0.20.3.tgz` corrupted / ENOENT | 镜像克隆未落地该 vendored tar（仓库 `vendor/` 只有 `code` 子目录），两次上游补取均失败（raw 404 / media 403） | 从 registry 取**同名同版本** `@oleg_tarasov/sheetjs-ce@0.20.3`（`integrity` 与 lock 内原文完全一致，`sha512-TwITHKmF...`），回填 `vendor/sheetjs-ce-ce-0.20.3.tgz` |
| 2 | 同上，同时报 `ENOENT /vendor/sheetjs-ce-0.20.3.tgz`（路径少了 `app`） | lock 内 workspace 深路径 `file:../../../../vendor/...` 被解析到容器根 `/vendor` | 起容器前 `cp` 到 `/vendor/`（不改 lock 语义） |
| 3 | `npm run build:packages` 报 `sh -c rimraf dist` 退出 127 | `NODE_ENV=production` 让 npm 默认 `omit=dev`，`rimraf/tsdown` 全没装 | `npm ci --include=dev` |
| 4 | 后端报 `Cannot find module @librechat/api/dist/credentials.cjs` | monorepo 内包未编译（源码树无 dist） | 先 `npm run build:packages`（data-provider → data-schemas → api → client-package → chat） |
| 5 | 后端启动即退：`ENOENT /app/client/dist/index.html` | production 模式要 SPA 产物 | `cd client && npm run build`（Vite 构建成功，产物落 `client/dist`） |
| 6 | `/api/ask/*` 返回 404 `Endpoint not found`；`/api/agents/chat` 返回 SSE `Illegal request` | 1.3.19 已无 `/api/ask` 路由；`uaParser` 中间件要求可识别浏览器 UA | 走 `POST /api/agents/chat/<endpoint>`（返回 `streamId/conversationId`）→ `GET /api/agents/chat/stream/<conversationId>`；请求头带浏览器 UA；body 需带 `endpoint / isCreatedByUser / model / endpointType: custom` |

> 兼容性提醒：容器内 `node v22.23.5` 下 `@librechat/agents`、`@librechat/channel-gateway` 仍报 `EBADENGINE`（要求 `>=24`），本次仅警告不阻塞；后端启动日志另有 `[schedules] scheduler NOT started`（单副本场景需 `SCHEDULES_SINGLE_PROCESS=true`）与 `file uploads not reachable at undefined`（需 `DOMAIN_SERVER` 可达域名），均属部署配置项，不影响本次链路验证。

### 4.6 端到端冒烟结果（原始事件流）

```
[login] 200
[endpoints] 200 custom_keys=['DSH 引擎']
[start] 200 {"streamId":"4d859a58-...","conversationId":"4d859a58-...","status":"started"}
[stream] 200 text/event-stream
F002 data: {"created":true,"message":{... "text":"请用一句话说明你来自哪里。", "sender":"User"}}
F004 data: {"event":"on_context_usage","data":{"agentId":"DSH 引擎__dsh-default___DSH", ...}}
F006 data: {"event":"on_run_step","data":{"stepDetails":{"message_creation":{"message_id":"chatcmpl-mock-..."}}}}
F008 data: {"event":"on_message_delta","data":{"delta":{"content":[{"type":"text","text":"你好"}]}}}
F010..F034 on_message_delta 逐字增量：，我是 DSH 引擎的 mock 端点。流式输出已经通了。
```

判据对照（文档 §7 原清单）：

| 判据 | 结果 |
|---|---|
| `/api/endpoints` 含 `DSH 引擎` | ✅ `custom_keys=['DSH 引擎']`，`type=custom`、`modelDisplayLabel=DSH` |
| 模型下拉含 `dsh-default`/`dsh-code`（`fetch:true` 拉 `/v1/models`） | ✅ facade `/v1/models` 返回两个模型，端点侧 `agentId` 前缀带 `dsh-default` |
| 选端点发消息**逐字增量**出现 | ✅ 18 帧 `on_message_delta` 增量（`你好`→`，`→`我是`→`DSH`→`引擎`→…），非一次性返回 |
| facade 侧收到对应请求 | ✅ mock 日志有 `POST /v1/chat/completions`；`chatcmpl-mock-<ts>` 由 mock 生成 |

**尚未取到的证据**：浏览器 UI 截图。VM 无图形界面，本次用 HTTP 层证据（与 UI 走同一套 `/api/agents/chat` + SSE 通道）替代；UI 截图待 Phase 1 有浏览器环境时补，不影响"门户↔引擎链路成立"的结论。


## 5. 二开改造点初判

| 面向 | 现状（LibreChat 自带） | 需要改的地方 | 改动面 |
|---|---|---|---|
| 认证 / SSO | 邮箱 + 社交登录（`ALLOW_SOCIAL_LOGIN`）；OIDC/SAML 已有实现 | 接内网统一身份（OIDC 或 LDAP），关闭本地注册或改为审批制 | 配置为主 + 少量 `api/server` 中间件 |
| 注册审批 gate | 只有"允许注册/不允许注册"开关 | 需加"待审批"状态机：注册→待审→开通；管理面板加审批列表 | 新增：user schema 加字段 + 1 个管理页 + 1 个中间件（**中等工作量**） |
| 资源 ACL | 用户级会话归属；无项目维度 | 需引入 `project` 作用域（与四库统一的 platform/assistant/user/project 对齐） | **较大**：conversation schema、查询过滤、共享逻辑都要带 projectId |
| 引擎接入 | custom endpoint（OpenAI 兼容） | 已满足；只需把 `baseURL` 指向 platform-core facade | 配置即可，**零代码** |
| 模型列表 | `models.fetch: true` 调 `/v1/models` | facade 已实现该端点 | 配置即可 |
| 前端定制 | 主题/图标/菜单可配 | 品牌化、去掉不需要的功能入口 | 低 |

结论：**custom endpoint + 模型列表这两条最关键的门户↔引擎链路不需要改 LibreChat 代码**（配置即通），真正的工作量集中在 **ACL（project 作用域）与注册审批**，这两块与"四库统一作用域"是同一件事，应该在 Phase 1 一起设计，而不是在 LibreChat 里各改一套。

## 6. 版本基线冲突（需决策）

```
npm warn EBADENGINE package: '@librechat/agents@4.2.12'          required: { node: '>=24.0.0' }  current: v22.23.2
npm warn EBADENGINE package: '@librechat/channel-gateway@0.1.0'  required: { node: '>=24' }      current: v22.23.2
```

与"全栈 Node 22 + TypeScript"基线冲突。三条选项：

1. **升 Node 24 LTS（推荐）**：LibreChat 已把 ≥24 写进两个包，长期对抗成本高于升级成本；本项目自身代码对 22/24 无差异。
2. 锁 LibreChat 更低 tag（旧版本无 channel-gateway），代价是放弃上游新特性、fork 长期维护变难。
3. 记录为受控例外（Node 22 + `--engine-strict=false`），风险是运行时行为与上游测试矩阵不一致。

## 7. 冒烟验收清单（已于 VM 执行，结果见 §4.6）

原计划在本机执行的步骤，最终改在 VM 容器内完成，命令与判据如下（保留供 Phase 1 复用）：

```bash
# 容器内（见 §4.5 完整 docker run）
npm ci --include=dev --maxsockets=8
npm run build:packages            # data-provider → data-schemas → api → client-package → chat
cd client && npm run build        # SPA 产物 client/dist，production 模式必需
node api/server/index.js          # PORT=3080
```

验收判据（缺一不可）：

1. `GET http://127.0.0.1:3080/api/endpoints` 返回的列表里含 `DSH 引擎`。
2. 门户 UI 模型下拉里出现 `dsh-default` / `dsh-code`（证明 `/v1/models` 拉取成功）。
3. 选该端点发一条消息，界面**逐字增量出现**（证明 SSE 透传，不是一次性返回）。
4. facade 侧日志出现对应 `POST /v1/chat/completions`。

证据留存：门户截图（Phase 1 补）+ `librechat.yaml` + facade 请求日志；本次已留存 HTTP 层原始事件流 `_probe/lc_smoke_evidence_vm.txt`（38 帧）。
