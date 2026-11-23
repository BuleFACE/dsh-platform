# LibreChat 门户线 Phase 1 交付说明（任务1 + 任务3 + 前置A）

- 日期：2026-11-22
- 范围：门户（LibreChat 二开部署、RBAC/SSO 边界、`librechat.yaml` 接 DSH 端点、config 三层 overlay）
- 不在本线范围：适配器 / 调度器 / 引擎镜像、`packages/engine-bridge/**`、`scripts/k8s/**`、`deploy/**`
- 配套文档：`docs/node-baseline-decision.md`（前置 A1）、`docs/phase1-interfaces.md`（接口与配置归属）、`Phase0-技术验证报告.md` §4.4/§5.2/§6.3

---

## 1. 交付清单

| 类别 | 路径 | 说明 |
|---|---|---|
| 基线决策 | `docs/node-baseline-decision.md` | Node 24 LTS 统一决策、理由、影响面、回退 |
| 根配置 | `package.json` | `engines.node` → `">=24 <25"` |
| 自研镜像参数 | `packages/platform-core/Dockerfile` | 三段 `ARG NODE_IMAGE` 默认值 → `node:24-alpine`，仍可构建参数覆盖 |
| 门户环境模板 | `packages/portal/env.phase1.example` | 全部地址/端口/凭据走环境变量，含 SSO 预留注释位 |
| 本机启动脚本 | `packages/portal/scripts/start-local.ps1` | 一键检查 Mongo、生成密钥、拉起 facade 与后端 |
| 端点配置 | `packages/portal/librechat/librechat.yaml` | custom endpoint「DSH 引擎」接 facade，模型 dsh-default/dsh-code |
| 配置 overlay | `config/base.yaml`（未改）、`config/local.yaml`（未改）、`config/test.yaml`（新）、`config/prod.yaml`（新） | 同一份代码只换配置切环境 |
| 本说明 | `docs/librechat-phase1.md` | 部署、RBAC、SSO 边界、分层、启动手册、证据索引 |

---

## 2. 前置 A1：Node 基线（已完成）

结论：**升级 Node 24 LTS 并统一**，基线 `>=24 <25`。证据与理由见 `docs/node-baseline-decision.md`。

- 本机工具链：`D:\DoubaoRepo\tools\node24\node-v24.22.3-win-x64\`（Node `v24.22.3` / npm `11.19.1`），未改动系统 PATH；会话内将该目录前置到 `$env:Path` 即可使用。
- 上游硬要求：`@librechat/agents@4.2.12` 要求 `node >=24.0.0`，`@librechat/channel-gateway@0.1.0` 要求 `node >=24`（Phase 0 原始 EBADENGINE 日志：`_probe/librechat-npm-ci-2.log`）。
- 过渡说明：当前系统默认 `node v22.23.2`，本机 pnpm 跑测试时会出现 engines 警告（不阻塞）；新提交代码不得以 Node 22 独有行为为前提。

## 3. 前置 A2：LibreChat 冒烟补证（mock 段通过；真实链路端到端通过，工具外显边界已用 suppress 收敛）

验收硬门槛：服务启动成功 → 本地账号登录 → 模型列表出现「DSH 引擎」的 `dsh-default` → 发消息得到 SSE 流式回答。

取证分两段：**mock 段**验证门户二开与 custom endpoint 配置正确；**真实链路段**（`DSH_ENV=test`，facade → VM 调度器 192.168.66.10:30820 → 暖池引擎）做端到端验收。

### 3.1 mock 段证据（已通过）

| 检查项 | 结果 | 证据 |
|---|---|---|
| 门户后端 :3080 启动 | 监听就绪，`backend.err` 为空 | `_probe/phase1/librechat/backend.out`、`backend.err` |
| 本地账号登录 | `smoke@local.dev` / `admin@local.dev` 登录返回 `{token,user}` | `auth-rbac.txt` |
| 端点/模型清单 | `GET /api/endpoints` 出现「DSH 引擎」（type=custom）；`GET /api/models` 出现 `dsh-default`、`dsh-code` | `models-endpoints.txt` |
| 门户一轮对话（mock facade） | 受理 ack `status:started`；助手消息持久化，`content[]` 含 text 部件与 `tool_call` 部件，状态 active→false | `chat-sse-mock.txt`、`chat-messages-mock.json`、`chat-status-mock.txt` |
| facade 直连 SSE（mock） | HTTP 201，33 行 SSE 帧，首帧 `delta.role=assistant`，增量内容，末帧 `data: [DONE]` | `facade-direct-smoke.txt` |

> 浏览器守护进程在本会话两次绑定超时不可用，页面截图类证据无法取得；本段口径为 API 复现 + 后端/facade 日志取证，替代页面截图。

### 3.2 真实链路段（终验通过：suppress 收敛工具外显边界）

调度器恢复稳定后（`ready=8`、healthz 200、会话粒度/忙锁已上线），按启动顺序 Mongo(27017) → facade(3100, `DSH_ENV=test`, dsh-bridge+scheduler) → 门户后端(3080) 独立进程重起，facade PID `19836`，`facade-suppress.err.log` 为空、无未捕获异常。终验证据目录 `_probe/phase1/librechat/real-e2e-final/`。

**归因更正**：前一轮观测到的 `Tool "bash" not found` **不是暖池实例工具注册不一致**；根因是 LibreChat 的 `ToolService.js` 把 custom endpoint 返回的 `tool_calls` 当本地工具表去执行，查不到引擎内部工具（bash/read）即报错并重试。适配器侧已加 `facade.toolCallMode` 开关：`passthrough`（base 默认，API/Agent 直连消费 tool_calls）/ `suppress`（门户模式不向外暴露 `delta.tool_calls` 与 `finish_reason=tool_calls`，工具仍在引擎内部执行、正文照常流式，最终 finish 归一为 `stop`）。`config/base.yaml` 保持 `passthrough`，`config/test.yaml`、`config/prod.yaml` 的 facade 段均设 `suppress`。该模式为配置层开关、按实例生效，不支持按请求回退；test 环境下直连 facade 同样落在 suppress 口径（见 §3.2 出站帧）。

**门户侧端到端：通过。**
- 受理 ack `status:started`；单会话 `s-5sa7y45u` → 暖池 Pod `warmpool-...-gd4nb`，审计 allocate → 加忙锁 → 解忙锁 → release 一次完成，结束后 sessions 清空、pool `ready=8`；无反复重试、无 `Tool not found`。
- 助手消息持久化：`error=false`，`content[0].type=text`，正文读回 `hello-phase1`（写入 `/tmp/phase1_portal.txt` 后读回）；门户消息内 `toolCount=0`、无 tool_call 部件（符合 suppress 设计）。证据：`chat-messages-suppress-final.json`、`chat-suppress-final.summary.json`、`scheduler-status-mid-suppress.json`、`scheduler-status-after-suppress.json`、`scheduler-samples-suppress.json`。

**facade 出站帧（suppress 下）**：HTTP 201 / SSE，`delta.content` 递增、`finish_reason=stop`、`data: [DONE]`、**无 tool_calls 帧、无 error 帧**。证据：`facade-direct-sse-suppress.txt` / `.summary.json`。

**引擎侧工具执行证据**：suppress 之前的 passthrough 直连帧 `real-e2e/facade-direct-sse.txt` 记录了引擎内部 `read` / `bash` 的 `delta.tool_calls`（含工具名与参数）与 `finish_reason=tool_calls`，证明工具在引擎侧正常注册并执行；本轮 suppress 直连帧正文已读回 `hello-phase1`（`facade-direct-sse-suppress.txt`），写/读动作在引擎内部完成、未向外暴露工具帧。

### 3.3 xlsx 供应链解除记录（vendor 0.20.3，未启用 0.18.5 锁定）

**最终采用方案：vendor 本地 tarball（`vendor/sheetjs-ce-0.20.3.tgz`，SheetJS CE 0.20.3 原样透明重发布）。** 备选 `xlsx@0.18.5` registry 锁定方案未启用；vendor 方案装通后保持现状，未回退。

- 原始阻塞：上游 `xlsx@0.20.3` resolved 指向 `https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz`；该 CDN 在本机与测试 VM 均被限速/超时（2.4MB 仅到约 65%，约 1KB/s，npm 报 `EIDLETIMEOUT ... cdn.sheetjs.com:443`）；华为云/腾讯云/npmmirror/npmjs 公共源均只收录 ≤0.18.5，无 0.20.3。
- 落地方式：两处子包 `package.json` 依赖改为 `file:` 本地 vendor tgz（路径见 `vendor/README.md`「接入位置」）；在 `packages/portal/librechat` 内用华为云源 `npm install`（非 `npm ci`，未加 `--frozen`；lock 仅更新 xlsx 一条，属预期）。
- lock 核实（`packages/portal/librechat/package-lock.json`）：
  - 版本：`0.20.3`；包内 name `@oleg_tarasov/sheetjs-ce`；
  - resolved：`file:../../../vendor/sheetjs-ce-0.20.3.tgz`；
  - integrity：`sha512-TwITHKmFghuPiC8OC7yhhx6rmuV90rqB3Z4R8g+7FbxnCHKCFXGtuCVMuNuB1crjZ699KYhZ823PWKKs7EjTzg==`；
  - lock 中 `cdn.sheetjs.com` 引用计数为 0。
- 兼容性核对：门户后端 :3080 启动成功、`backend.err` 为空；`require('xlsx')` 返回 `version 0.20.3`，`read`/`write` 均为 function；xlsx 相关文件导入/表格 worker 路由未在启动期报错（后端日志无 xlsx 异常）。
- 资产双哈希与获取命令、残包警示：见 `vendor/README.md`。

> 备选方案（仅记录，未执行）：若 vendor 0.20.3 不可用，可改 registry 锁定 `xlsx@0.18.5`（迁移 CDN 前最后稳定版），并在文档登记为受控例外；兼容性核对口径同为门户启动 + 文件导入相关路由不崩。

---

## 4. 任务1：二开部署

### 4.1 拓扑与端口（本机联调）

```
浏览器 → LibreChat 后端 :3080 ──→ platform-core facade :3100（OpenAI 兼容 /v1）
                                  └─→ MongoDB 127.0.0.1:27017（库 LibreChat，复用本机便携版 7.0.14）
```

- 监听地址、端口、数据库连接、密钥、facade 地址全部来自环境变量；仓库内不写死内网地址。
- `.env` 不纳入版本管理（fork `.gitignore` 已忽略 `.env*`）；可跟踪模板为 `packages/portal/env.phase1.example`。

### 4.2 环境变量模板（`packages/portal/env.phase1.example`）

| 变量 | 用途 | 默认/占位 |
|---|---|---|
| `HOST` / `PORT` | 后端监听 | `127.0.0.1` / `3080` |
| `DOMAIN_CLIENT` / `DOMAIN_SERVER` | 前后端域名 | `http://127.0.0.1:3080` |
| `MONGO_URI` | MongoDB 连接串 | `mongodb://127.0.0.1:27017/LibreChat` |
| `ALLOW_EMAIL_LOGIN` / `ALLOW_REGISTRATION` / `ALLOW_SOCIAL_LOGIN` / `ALLOW_SOCIAL_REGISTRATION` / `ALLOW_UNVERIFIED_EMAIL_LOGIN` / `ALLOW_PASSWORD_RESET` | 注册登录开关 | 本地邮箱登录开、注册开、社交登录关 |
| `CREDS_KEY` / `CREDS_IV` / `JWT_SECRET` / `JWT_REFRESH_SECRET` | 凭据与会话密钥 | 占位符由启动脚本随机生成（64/32/96 hex），禁止入库 |
| `DSH_FACADE_BASEURL` / `DSH_FACADE_APIKEY` | 指向 facade | `http://127.0.0.1:3100/v1` / 占位密钥 |
| `CONFIG_PATH` / `NO_INDEX` / `TRANSPORT_PLUGINS` | 配置加载 | 见模板注释 |

### 4.3 一键启动脚本（`packages/portal/scripts/start-local.ps1`）

职责：

1. 解析 Node ≥24（PATH 优先，其次本机工具链解压目录）；
2. 检查 MongoDB 27017 可达（只检查，不负责拉起 mongod）；
3. 首次运行由模板生成 `.env`，仅替换未生成的密钥占位符，已有真实值不动；
4. facade 未监听 3100 时后台拉起 `packages/platform-core/dist/main.js`（`-SkipFacade` 可跳过）；
5. 可选构建内部包（`-SkipBuildPackages` 跳过），随后后台启动后端 `api/server/index.js`；
6. 等待 3080 就绪，输出入口地址与验收入口；后端日志落 `_probe/phase1/librechat/backend.out` / `backend.err`。

参数：`-SkipFacade`、`-SkipBuildPackages`。

### 4.4 本地账号与 RBAC

#### 角色模型

LibreChat 系统角色（`SystemRoles`，`packages/data-provider/src/roles.ts`）：

| 角色 | 取值 | 说明 |
|---|---|---|
| 普通用户 | `USER`（默认） | 会话、模型选择、个人会话管理 |
| 管理员 | `ADMIN` | 用户管理、配置面板、管理员接口 |

#### 初始化步骤

1. **建号**（二选一）：
   - 门户注册页自助注册（`ALLOW_REGISTRATION=true`）；
   - 或脚本建号：在 `packages/portal/librechat` 下执行
     `npm run create-user -- <email> <name> <username> [password]`（第 4 个密码参数可选，不传则交互生成；用法见 `config/create-user.js`）。
2. **提权 ADMIN**（首批管理员无现有 admin 可在面板操作，走数据库直改）：
   ```js
   // mongosh 连接 LibreChat 库
   db.users.updateOne({ email: "<admin 邮箱>" }, { $set: { role: "ADMIN" } })
   ```
   后续已有 admin 后，可在管理面板「用户管理」中调整角色。
3. **验证**：
   - 登录后 `GET /api/user` 返回体中 `role` 应为 `ADMIN`（普通用户为 `USER`）；
   - 管理员专属接口/面板入口仅对 `ADMIN` 可见。

> 运行时证据已取得：`smoke@local.dev` 登录后 `GET /api/user` 返回 `role=USER`；`admin@local.dev` 提权后返回 `role=ADMIN`。证据：`_probe/phase1/librechat/auth-rbac.txt`。管理面板入口的浏览器渲染截图受浏览器守护不可用影响未取，角色守卫在服务端已验证。

#### LibreChat 侧角色配置方式

- 角色判定在服务端鉴权层（`SystemRoles.ADMIN` 守卫），前端按角色渲染入口；
- SSO 场景下的角色映射见 §5.2（`OPENID_ADMIN_ROLE` / `OPENID_ROLE_SYNC_*`）；
- 本线不新增角色枚举；如需 `MANAGER` 等中间角色，属上游 schema 变更，另立项评估。

### 4.5 管理面板

- 环境变量：`ADMIN_PANEL_URL`、`ADMIN_PANEL_SESSION_SECRET`、`ADMIN_PANEL_PORT`（可选，默认 3000）。
- 面板与主站会话隔离；生产部署时面板地址同样经环境变量注入，不写死。

---

## 5. SSO 边界（本阶段不实接）

### 5.1 选型边界

| 方式 | 上游支持 | 本阶段处置 | 适用场景预判 |
|---|---|---|---|
| OIDC / OpenID Connect | 内置 OpenID 策略 | 配置位预留，**不接现网端点** | 内网统一身份（Keycloak / 企业 IdP）首选，角色/组声明映射成熟 |
| SAML 2.0 | 内置 SAML 策略 | 配置位预留，不实接 | 对接已有 SAML IdP（老体系） |
| LDAP | 内置 LDAP 策略（ldapjs） | 配置位预留，不实接 | 目录账号登录；TLS/CA 证书路径需部署阶段补齐 |
| 社交登录 GitHub / Google | 内置 | 关闭（`ALLOW_SOCIAL_LOGIN=false`） | 内网环境不使用 |

### 5.2 配置字段（变量名级别，模板内已留注释位）

**OIDC（OpenID）**

- 连接：`OPENID_CLIENT_ID`、`OPENID_CLIENT_SECRET`、`OPENID_ISSUER`、`OPENID_SCOPE`、`OPENID_CALLBACK_URL`、`OPENID_SESSION_SECRET`、`OPENID_USE_PKCE`
- 声明映射：`OPENID_USERNAME_CLAIM`、`OPENID_NAME_CLAIM`、`OPENID_EMAIL_CLAIM`、`OPENID_AUDIENCE`
- 角色同步：`OPENID_ROLE_SYNC_ENABLED`、`OPENID_ROLE_SYNC_SOURCE`、`OPENID_ROLE_SYNC_CLAIM`、`OPENID_ROLE_SYNC_ROLE_PRIORITY`、`OPENID_ROLE_SYNC_FALLBACK_ROLE`
- 管理员提权：`OPENID_ADMIN_ROLE`、`OPENID_ADMIN_ROLE_PARAMETER_PATH`、`OPENID_ADMIN_ROLE_TOKEN_KIND`（注意：管理员角色不能走通用角色同步，必须用专用 `OPENID_ADMIN_ROLE`）
- 准入：`OPENID_REQUIRED_ROLE`、`OPENID_REQUIRED_ROLE_PARAMETER_PATH`、`OPENID_REQUIRED_ROLE_TOKEN_KIND`
- 会话/登出：`OPENID_REUSE_TOKENS`、`OPENID_REUSE_MAX_SESSION_AGE_MS`、`OPENID_USE_END_SESSION_ENDPOINT`、`OPENID_POST_LOGOUT_REDIRECT_URI`

**SAML**

- `SAML_ENTRY_POINT`、`SAML_ISSUER`、`SAML_IDP_ISSUER`、`SAML_CERT`、`SAML_CALLBACK_URL`、`SAML_SESSION_SECRET`
- 声明：`SAML_EMAIL_CLAIM`、`SAML_USERNAME_CLAIM`、`SAML_GIVEN_NAME_CLAIM`、`SAML_FAMILY_NAME_CLAIM`、`SAML_NAME_CLAIM`、`SAML_PICTURE_CLAIM`

**LDAP**

- `LDAP_URL`、`LDAP_BIND_DN`、`LDAP_BIND_CREDENTIALS`、`LDAP_USER_SEARCH_BASE`、`LDAP_SEARCH_FILTER`、`LDAP_CA_CERT_PATH`、`LDAP_STARTTLS`、`LDAP_TLS_REJECT_UNAUTHORIZED`
- 属性映射：`LDAP_ID`、`LDAP_USERNAME`、`LDAP_EMAIL`、`LDAP_FULL_NAME`、`LDAP_LOGIN_USES_USERNAME`

### 5.3 风险与遗留（如实记录）

1. **账号绑定策略未定**：首次 SSO 登录是否自动建号、与本地同名账号如何合并，需在内网部署阶段结合身份目录策略确定。
2. **角色映射口径**：IdP 组/角色声明 → `USER`/`ADMIN` 的映射表需与业务方确认；`OPENID_ROLE_SYNC_*` 与 `OPENID_ADMIN_ROLE` 的优先级按上游规则处理，管理员提权不走通用同步。
3. **会话与审计**：SSO 登出跳转、刷新令牌复用、会话超时需与平台统一会话策略对齐；登录/提权事件需进审计线（属适配器/审计线范围）。
4. **证书与网络**：LDAP/LDAPS 内网 CA 证书路径、IdP 发现地址可达性，均为部署阶段事项；本阶段不预置任何现网端点。
5. **未实接验证**：本阶段未对任何 SSO 策略做连通性或登录回跳验证；上述字段来自上游 `.env.example` 与策略实现，接入时需按上游文档复核默认值。

---

## 6. 任务3：端点接入与配置分层

### 6.1 `librechat.yaml` 端点配置

`packages/portal/librechat/librechat.yaml`（基准版本 1.3.19）只挂一个 custom endpoint：

```yaml
endpoints:
  custom:
    - name: "DSH 引擎"
      apiKey: "${DSH_FACADE_APIKEY}"
      baseURL: "${DSH_FACADE_BASEURL}"
      models:
        default:
          - dsh-default
          - dsh-code
        fetch: true
      titleConvo: true
      titleModel: "dsh-default"
      modelDisplayLabel: "DSH"
```

- 地址/密钥经环境变量插值（上游 custom endpoint 支持 `${ENV_VAR}` 替换，见 `api/server/services/Config/loadConfigModels.spec.js` 用例）。
- 模型清单与 platform-core `config/base.yaml` 的 `facade.models` 对齐：

| 模型 ID | 上下文 | 用途映射 |
|---|---|---|
| `dsh-default` | 32768 | 通用默认模型；同时作为会话标题模型 `titleModel` |
| `dsh-code` | 65536 | 代码引擎模型 |

- `models.fetch: true`：门户启动时向后端 `GET {baseURL}/models` 拉取清单，与静态 `default` 互为兜底。

### 6.2 config 三层 overlay

加载规则（`packages/platform-core/src/config/config.loader.ts`）：`base.yaml` 为无环境基线 → 合并 `config/<DSH_ENV>.yaml` 差异键 → 环境变量 `DSH__<SECTION>__<KEY>` 最高优先级。

| 文件 | 归属与内容 |
|---|---|
`config/base.yaml` | 基线，**本线未改动**（含其他线并发补充的 engine/scheduler/audit 段，归属对应线） |
`config/local.yaml` | 本地覆盖层，**本线未改动** |
`config/test.yaml` | 测试环境覆盖层（新增）：仅 `app.env=test`、`logging.level=info`、`server.port` 占位；地址/端口/凭据由环境变量注入 |
`config/prod.yaml` | 生产覆盖层（新增）：仅 `app.env=prod`、`logging.level=info`、`server.port` 占位；**不含任何 192.168.11.x 真实生产地址** |

归属边界（见 `docs/phase1-interfaces.md` §5）：`app/server/logging/facade/portal` 归本线；`engine/audit` 归适配器线；`scheduler` 归调度线；`storage` 冻结。test/prod 两层只写本线归属段。

### 6.3 分层加载验证（node 直调证据）

脚本：`_probe/phase1/librechat/verify-config-overlay.cjs`；输出：`_probe/phase1/librechat/config-overlay-verify.txt`。

结果要点：

- `local` / `test` / `prod` 三层均能被 `loadConfig` 正确加载，`app.env` 与覆盖层一致；
- 未覆盖段正确继承 `base.yaml`（如 `facade.models` 三环境一致）；
- 环境变量覆盖生效：`DSH__SERVER__PORT=3210`、`DSH__LOGGING__LEVEL=debug` 可覆盖配置值。

### 6.4 硬编码抽查记录

抽查范围：本线新增/改动文件（`packages/portal/**`、`config/test.yaml`、`config/prod.yaml`、启动脚本、模板）。

- 未发现生产内网地址（`192.168.11.x`）、Harbor 地址、私钥/固定口令硬编码；
- 模板中的 `127.0.0.1:3080` / `127.0.0.1:3100` 为本地回环默认占位，均可被环境变量覆盖，非生产地址；
- 整改项：移除了 `librechat.yaml` 中原先指向 `raw.githubusercontent.com` 的外部 `iconURL`（内网物理隔离环境不可达，且属外部主机硬编码）；
- fork 上游自带的 `.env.example` 示例域名（`*.example.com`）为上游注释样例，未改动。

---

## 7. 启动手册（命令级，供集成验收复核）

> 前置：Node 24 工具链在 PATH 中（或前置 `D:\DoubaoRepo\tools\node24\node-v24.22.3-win-x64`）；MongoDB 27017 已监听。

### 7.1 启动 MongoDB（本机便携版，如未运行）

```powershell
& "D:\DoubaoRepo\tools\mongodb\mongodb-win32-x86_64-windows-7.0.14\bin\mongod.exe" `
  --dbpath "D:\DoubaoRepo\tools\mongodb-data" --port 27017 --bind_ip 127.0.0.1
```

### 7.2 构建并启动 facade（mock 模式）

```powershell
cd D:\DoubaoRepo\DSH产品化重构
pnpm -F @dsh/platform-core build
node packages\platform-core\dist\main.js
# 健康检查：http://127.0.0.1:3100/healthz ；模型：http://127.0.0.1:3100/v1/models
```

### 7.3 启动门户

```powershell
# 依赖安装（xlsx 走仓库内 vendor tgz；用 npm install，不要用 npm ci / --frozen）
cd packages\portal\librechat
npm install --registry=https://repo.huaweicloud.com/repository/npm/ --fetch-timeout=60000

# 一键启动（脚本自检 Mongo、生成 .env 密钥、拉起后端）
pwsh ..\..\packages\portal\scripts\start-local.ps1
# 门户入口：http://127.0.0.1:3080
```

### 7.4 验收步骤

1. 浏览器打开 `http://127.0.0.1:3080`，注册/登录本地账号；
2. 端点下拉应出现「DSH 引擎」，模型下拉出现 `dsh-default` / `dsh-code`（`fetch:true` 从 facade 拉取）；
3. 发送一条消息，界面应逐字增量返回流式回答；
4. 管理员验证：提权后 `GET /api/user` 返回 `role: "ADMIN"`，管理面板入口可见；
5. 旁路核对：facade 日志（`facade.out`）应收到对应 `/v1/chat/completions` 请求并返回 2xx SSE。

### 7.5 配置分层切换示例

```powershell
# 同一代码，切换环境只改 DSH_ENV
$env:DSH_ENV="test";  node packages\platform-core\dist\main.js
$env:DSH_ENV="prod";  node packages\platform-core\dist\main.js
# 环境变量覆盖：$env:DSH__SERVER__PORT="3210"
```

---

## 8. 证据索引（绝对路径）

| 证据 | 路径 |
|---|---|
| Node 24 版本输出 | `D:\DoubaoRepo\DSH产品化重构\_probe\phase1\librechat\node24-version.txt` |
| facade 启动日志 | `D:\DoubaoRepo\DSH产品化重构\_probe\phase1\librechat\facade.out`（`facade.err` 为空） |
| facade 直连 SSE 冒烟记录 | `D:\DoubaoRepo\DSH产品化重构\_probe\phase1\librechat\facade-direct-smoke.txt` |
| 配置分层加载直调脚本 | `D:\DoubaoRepo\DSH产品化重构\_probe\phase1\librechat\verify-config-overlay.cjs` |
| 配置分层加载输出 | `D:\DoubaoRepo\DSH产品化重构\_probe\phase1\librechat\config-overlay-verify.txt` |
| 包级 lint/test 结果 | `D:\DoubaoRepo\DSH产品化重构\_probe\phase1\librechat\lint-test-result.txt`；suppress 终验轮复跑原始日志 `lint-test-final2.log`（测试 99 例）、`lint-final2.log`（lint） |
| RBAC 角色证据（USER/ADMIN） | `D:\DoubaoRepo\DSH产品化重构\_probe\phase1\librechat\auth-rbac.txt` |
| 端点/模型清单证据 | `D:\DoubaoRepo\DSH产品化重构\_probe\phase1\librechat\models-endpoints.txt` |
| mock 段对话证据 | `chat-sse-mock.txt`、`chat-messages-mock.json`、`chat-status-mock.txt`（同目录） |
| 真实链路直连 facade SSE 帧 | `D:\DoubaoRepo\DSH产品化重构\_probe\phase1\librechat\real-e2e\facade-direct-sse.txt` |
| 真实链路门户转发体/落库消息 | `real-e2e\portal-facade-body.last.json`、`real-e2e\chat-messages-real3.json` |
| VM 调度器崩溃循环阻塞记录 | `D:\DoubaoRepo\DSH产品化重构\_probe\phase1\librechat\real-e2e\vm-scheduler-blocker.txt` |
| 调度器基线/会话登记状态 | `real-e2e\scheduler-status-baseline.json`、`real-e2e\scheduler-status-after.json` |
| **终验记录（real-e2e-final）** | `D:\DoubaoRepo\DSH产品化重构\_probe\phase1\librechat\real-e2e-final\ACCEPTANCE-NOTE.md` |
| 阻塞轮直连 facade SSE（留档文件名；内容已被 suppress 复测帧覆盖，passthrough 工具帧证据见上一行 `real-e2e\facade-direct-sse.txt`） | `real-e2e-final\facade-direct-sse-final.txt`、`facade-direct-sse-final.summary.json` |
| 终验门户聚合流/落库/调度器状态 | `real-e2e-final\status-raw.txt`、`aggregated-content-snapshot.json`、`chat-messages-final.json`、`scheduler-status-mid.json`、`scheduler-status-after.json`、`scheduler-samples.json` |
| 终验 facade 启动日志/PID（阻塞轮） | `real-e2e-final\facade.out.log`、`facade.err.log`、`facade.pid` |
| **suppress 终验轮：facade 启动日志/PID** | `real-e2e-final\facade-suppress.out.log`、`facade-suppress.err.log`、`facade-suppress.pid` |
| **suppress 终验轮：门户落库消息/摘要** | `real-e2e-final\chat-messages-suppress-final.json`、`chat-suppress-final.summary.json` |
| **suppress 终验轮：调度器基线/忙锁/释放/采样** | `real-e2e-final\scheduler-status-baseline-suppress.json`、`scheduler-status-mid-suppress.json`、`scheduler-status-after-suppress.json`、`scheduler-samples-suppress.json` |
| **suppress 终验轮：facade 出站 SSE 帧/摘要** | `real-e2e-final\facade-direct-sse-suppress.txt`、`facade-direct-sse-suppress.summary.json` |
| vendor 资产说明与双哈希 | `D:\DoubaoRepo\DSH产品化重构\vendor\README.md` |
| 历史失败日志（sheetjs CDN 超时） | `D:\DoubaoRepo\DSH产品化重构\_probe\phase1\librechat\npm-ci-huawei3.log` |
| VM 网络/磁盘/镜像探测脚本 | `_probe\phase1\librechat\vm-probe.py`、`vm-images.py`、`vm-net.py`、`vm-to-host.py`、`vm-pull-image.py`、`vm-pull-mirror.py`、`vm-check-xlsx.py`、`vm-mirror-probe.py`、`vm-df.py` |
| Phase 0 上游引擎要求原始日志 | `D:\DoubaoRepo\DSH产品化重构\_probe\librechat-npm-ci-2.log` |

---

## 9. 遗留阻塞、风险与上报

### 9.1 剩余阻塞项

1. **【未实接，边界内事项】SSO**：本阶段即不实接任何 IdP；字段位已预留（§5.2），接入时需按上游文档复核默认值。
2. **【待后续阶段】门户镜像供应链**：LibreChat 官方镜像（ghcr）离线导入尚未打通；当前本机联调以 fork 源码 + 本机 Node 运行，生产镜像构建/导出留待 Phase 2。

**已解除，留档：**

- **LibreChat custom endpoint 工具执行边界（已用 suppress 收敛）**：初判误记为「暖池实例工具注册不一致」，实际根因是门户 `ToolService.js` 把端点返回的 `tool_calls` 当本地工具表执行、查不到引擎内部工具即报 `Tool not found` 并重试。适配器侧落地 `facade.toolCallMode`（`passthrough`/`suppress`）；test/prod 覆盖层设 `suppress`，base 保持 `passthrough`。终验门户端到端通过（§3.2）。早期误判证据保留于 `real-e2e-final/ACCEPTANCE-NOTE.md`、`status-raw.txt`、`aggregated-content-snapshot.json`、`scheduler-samples.json`，归因以本节与 §3.2 为准。
- **VM 调度器崩溃循环（已恢复）**：前一轮次 k3s `dsh-scheduler` Deployment 崩溃循环（0/1、11+ 重启、8200 拒绝/超时、容器无日志）已由调度线恢复；历史排查记录见 `real-e2e/vm-scheduler-blocker.txt`。
- **xlsx CDN 依赖阻塞（已解除）**：原 `cdn.sheetjs.com` 不可达问题已由 vendor 0.20.3 解除（§3.3），不再是阻塞项。

### 9.2 内网交付风险（**生产交付关键风险**）

> 本节为集成报告必须带过的关键风险条目。

- **风险成因**：上游将 `xlsx` 依赖 CDN 化（`cdn.sheetjs.com`），SheetJS 0.19+ 仅在官方 CDN 发布，公共 npm 镜像（华为云/腾讯云/npmmirror/npmjs）均不收录；**生产网与互联网物理隔离，离线构建期无法拉取该 CDN tarball**，与本机/联调环境观测到的限速/超时现象一致。
- **Phase 1 处置（现状）**：仅以仓库内 `vendor/sheetjs-ce-0.20.3.tgz` + `file:` 依赖绕过；该包为第三方透明重发布，供应链合法性需上线前由安全/架构评审留档（见 `vendor/README.md`）。
- **Phase 2 必办待办**：
  1. 将该 tarball（或受控降级的 `xlsx@0.18.5`）纳入内部 npm 源 / 制品库（Harbor npm 或 Verdaccio），锁定坐标与哈希；
  2. 离线构建流水线预置该制品，构建期不访问任何公网 CDN；
  3. 制品入库复核 SHA-512；若用 0.18.5，补跑门户启动与文件导入/表格路由兼容性核对；
  4. 评审重发布包供应链合法性，留存比对记录。

### 9.3 未完成项

- SSO 任一路径的实接连通性验证（本阶段边界即不实接，字段位已预留）。
- 页面截图类证据：浏览器守护进程在本会话两次绑定超时不可用；终验口径为 API 复现 + 后端/facade 日志 + SSE 原始帧，后续浏览器环境恢复后可补页面截图。
- 多轮会话粘滞/跨轮重试上限属引擎运行时观察项：本轮单轮终验一次通过；多轮往返的会话复用与重试收敛上限留待引擎/适配器线在真实多轮场景复核。

### 9.4 已完成项

- Node 24 基线决策落地（A1）：文档、根 engines、Dockerfile 默认镜像、本机工具链；
- 端点接入配置：`librechat.yaml` 环境变量化、模型映射、`fetch:true`；
- config 三层 overlay：test/prod 新建、加载验证通过、无生产地址硬编码；
- 部署模板与一键启动脚本、RBAC 初始化步骤与角色配置说明、SSO 字段边界与风险记录；
- xlsx 供应链解除：vendor 0.20.3 落盘、两处 `file:` 依赖、lock 无 CDN 残留、兼容性核对通过；
- mock 段门户冒烟：登录、端点/模型清单、一轮对话 SSE/落库证据齐全；
- 真实链路端到端通过：facade（test，dsh-bridge+scheduler）→ VM 暖池引擎，门户内流式正文落库读回 `hello-phase1`；调度器单会话 allocate→busy→release 一次完成；
- 工具外显边界收敛：`facade.toolCallMode` 落地（base passthrough / test·prod suppress），门户不再把引擎内部工具名查本地工具表；
- 包级 test 全绿（2026-11-22 suppress 终验轮复跑）：platform-core 46、scheduler 21、shared 23、engine-bridge 7、desktop 2，合计 5 包 99 测试通过；platform-core/scheduler/shared/engine-bridge/desktop lint `--max-warnings=0` 通过。`dsh-plugin-agent-memory` 为并行线 WIP 包，本线未改、未纳入校验；仓库内无测试文件，其既有 lint error 属插件线债务（详见 `lint-test-final2.log`、`lint-final2.log`）。
