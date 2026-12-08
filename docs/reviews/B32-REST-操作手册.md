# B32 REST 操作手册：全周期从零跑通（bootstrap → 删除）

- 批次：B32（`batch/32`）
- 适用对象：在测试环境（ns `dsh23`）按纯 REST 顺序跑完「引导 → 智能体 → 凭据 → 插件 / MCP → 预设 → 会话 → turn → 取消 → 回放 → 续接 → 删除」全周期。
- 口径限制：B32 为**单组织单次引导**；只配置运行时层已内置的插件 / MCP，不装包；不新增任何持久卷；组织 CRUD 不在本批（B33-C06）。
- 证据档位：本手册命令为仓内实现口径；真机窗口复跑结果归对应回执。标 **B** 的为 CI 四绿 / 单测覆盖，未标「真机已验证」。

## 0. 前提与环境变量

### 0.1 地址

| 入口 | 地址 | 说明 |
|---|---|---|
| platform-core（控制面 + 会话面） | 集群内 `platform-core:3100`；NodePort `30100` | 本手册 `$BASE` 取 `http://192.168.66.10:30100` |
| 引擎桥 | 集群内 `engine-bridge:8100` | 会话 turn 的内部实现归桥；本手册控制面 / 会话面走 platform-core |

从测试主机访问 NodePort 不通时，先做端口转发：

```bash
sudo k3s kubectl -n dsh23 port-forward svc/platform-core 13100:3100
# 再把 $BASE 指向 http://127.0.0.1:13100
```

### 0.2 令牌来源（先读后用，不回显值）

| 变量 | 来源 | 用于 |
|---|---|---|
| `$BOOTSTRAP_TOKEN` | 部署侧引导令牌（Secret，对应 `DSH__BOOTSTRAP__TOKEN`） | `POST /v1/bootstrap` |
| `$IDENTITY_TOKEN` | 静态令牌（`DSH__IDENTITY__TOKEN`） | 控制面 agents / credentials / presets / plugins / mcp 写读 |
| `$INTERNAL_TOKEN` | 内部令牌（`DSH__ARCHIVE__INTERNALTOKEN`） | 会话面 `/internal/sessions`、`/v1/sessions` |

> 鉴权头口径（与仓内守卫实况一致）：
> - **控制面**：`Authorization: Bearer $IDENTITY_TOKEN`（`staticAgentTokenAuth`，fail-closed；静态令牌为空则端点休眠）。
> - **会话面**：`X-Internal-Token: $INTERNAL_TOKEN`（`safeTokenEqual` + `config.archive.internalToken`，常量时间比较；**不是 Bearer**，用 Bearer 必 401）。
> - **引导**：`X-Bootstrap-Token: $BOOTSTRAP_TOKEN`。

### 0.3 通用错误信封

非 2xx 响应体：

```json
{ "error": { "code": "错误码", "message": "可读原因" } }
```

断言只落在解析后的 JSON 字段上，不在原始字符串上做子串否定（D14）。

---

## 1. 全链步骤

> 顺序不可颠倒：会话 `close` 之后再 `resume` 在进程内兜底会 404；删除必须在回放 / 续接之后。

### S1 · 引导（空库 → 首智能体 + 首把凭据）

```bash
curl -sS -X POST "$BASE/v1/bootstrap" \
  -H "X-Bootstrap-Token: $BOOTSTRAP_TOKEN" \
  -H "content-type: application/json" \
  -d '{"agentName":"e2e-agent","orgName":"e2e-org"}'
```

- 预期：`201`，响应体含 `agentId`、`orgId`、`credentialId`、`secret`、`orgCreated`、`orgName`、`createdAt`；`secret` 仅本次响应可见。
- 记下：`ORG_ID=<响应 orgId>`、`AGENT_ID=<响应 agentId>`。
- 常见错：
  - `401`：引导令牌缺 / 错；`403`：引导令牌未配置（fail-closed）。
  - `409 ALREADY_BOOTSTRAPPED`：智能体表已有活动智能体，引导只允许空库一次；不再重复引导。

### S2 · 建智能体

```bash
curl -sS -X POST "$BASE/v1/agents" \
  -H "Authorization: Bearer $IDENTITY_TOKEN" \
  -H "content-type: application/json" \
  -d '{"name":"e2e-second-agent","orgId":"'"$ORG_ID"'","presetId":null}'
```

- 预期：`201`，响应 `{ agentId, name, orgId, status:"active", createdAt, presetId }`；`orgId` 与引导组织一致；未绑定时 `presetId=null`。
- 记下：`AGENT2_ID=<响应 agentId>`。
- 常见错：`403 TOKEN_SCOPE_MISMATCH`（静态令牌 scope 不含写权限）；`400 INVALID_ARGUMENT`（`name` 空 / `orgId` 含空白或点号）。

### S3 · 取令牌（为第二智能体签发凭据）

```bash
curl -sS -X POST "$BASE/v1/agents/$AGENT2_ID/credentials" \
  -H "Authorization: Bearer $IDENTITY_TOKEN" \
  -H "content-type: application/json" \
  -d '{}'
```

- 预期：`201`，响应 `{ credentialId, agentId, status:"active", expiresAt, createdAt, secret }`；`secret` 仅本次响应可见，列表接口不回显。
- 常见错：`404`（智能体不存在）；`401`（令牌缺 / 错）。

### S4 · 建插件（清单命中 → 可进预设）

```bash
curl -sS -X POST "$BASE/v1/plugins" \
  -H "Authorization: Bearer $IDENTITY_TOKEN" \
  -H "content-type: application/json" \
  -d '{
    "name":"task-helper",
    "package":"@dsh/task-helper",
    "version":"1.0.0",
    "checksum":"sha256:0000000000000000000000000000000000000000000000000000000000000000"
  }'
```

- 预期：`201`，响应 `{ pluginId, name, package, version, checksum, builtin:true, status:"active", usableInPresets:true, createdAt, updatedAt }`。
- 判定口径：与桥侧只读清单 `GET /v1/runtime/catalog` 比对；清单扫不动（`scanned=false`）按「全部未内置」降级，空清单不当全部可用。
- 常见错：`409 PLUGIN_NOT_BUILTIN`（未内置插件被置 `active` / 要求进预设）；`409 PLUGIN_VERSION_MISMATCH` / `PLUGIN_CHECKSUM_MISMATCH`（verify 版本或校验值不符）；`400`（`checksum` 形状非法）。

### S5 · 建 MCP 连接（stdio，密钥走引用）

```bash
curl -sS -X POST "$BASE/v1/mcp/servers" \
  -H "Authorization: Bearer $IDENTITY_TOKEN" \
  -H "content-type: application/json" \
  -d '{
    "name":"e2e-mcp",
    "transport":"stdio",
    "stdio":{"command":"dsh-mcp","args":[],"env":{}},
    "secretRef":{"provider":"env","name":"E2E_MCP_TOKEN"}
  }'
```

- 预期：`201`，响应 `{ serverId/name, transport:"stdio", secretRef:{provider:"env",name}, ... }`。
- 明文密钥必须拒绝：`MCP_SECRET_INLINE_REJECTED`；只接受引用型 `secretRef`（`provider: env | secret`，`name`，可选 `key`）。
- 常见错：`400 MCP_SECRET_REF_INVALID`（引用形状非法）；运行期引用缺失 `MCP_SECRET_REF_MISSING`；`test` 超时 / 连接失败 / 协议错误码见 `MCP_TEST_*`。

### S6 · 发布预设（draft → published）

先建草稿：

```bash
curl -sS -X POST "$BASE/v1/presets" \
  -H "Authorization: Bearer $IDENTITY_TOKEN" \
  -H "content-type: application/json" \
  -d '{
    "name":"e2e-preset",
    "orgId":"'"$ORG_ID"'",
    "manifest":{
      "systemPrompt":"你是 E2E 演示管家。",
      "model":"qwen3-flash-next",
      "mcp":[{"server":"http://platform-core:8080/mcp","tools":["task.get"],"tokenRef":"mcp:butler:self"}]
    }
  }'
```

- 预期：`201`，响应 `{ presetId, name, version:1, status:"draft", digest, createdAt }`。
- 记下：`PRESET_ID=<响应 presetId>`。

再发布：

```bash
curl -sS -X POST "$BASE/v1/presets/$PRESET_ID/publish" \
  -H "Authorization: Bearer $IDENTITY_TOKEN"
```

- 预期：`200`，响应 `{ presetId, version:2, status:"published", digest, publishedAt }`。
- 常见错：`409 PRESET_STATE_CONFLICT`（重复发布已发布预设）；`403 ORG_MISMATCH / FORBIDDEN`（跨组织或非服务主体建平台通用预设）；发布门渲染失败归 `PRESET_RENDER_FAILED`（附原始 `originCode`）。
- 说明：`digest` 由服务端对规范化 manifest 算 SHA-256，客户端不得自己算。

### S7 · 建会话（open）

```bash
curl -sS -X POST "$BASE/internal/sessions" \
  -H "X-Internal-Token: $INTERNAL_TOKEN" \
  -H "content-type: application/json" \
  -d '{
    "userId":"e2e-user",
    "principalType":"user",
    "principalId":"e2e-user",
    "model":"qwen3-flash-next",
    "systemPrompt":"你是 E2E 演示管家。"
  }'
```

- 预期：返回句柄 `{ sessionId, engineRef, status:"ready", ... }`；`sessionId` 非空。
- 记下：`SESSION_ID=<响应 sessionId>`。
- 常见错：`401`（内部令牌缺 / 错，fail-closed）。

### S8 · 两轮 turn（NDJSON 事件回流）

第一轮：

```bash
curl -sS -X POST "$BASE/internal/sessions/$SESSION_ID/turns" \
  -H "X-Internal-Token: $INTERNAL_TOKEN" \
  -H "content-type: application/json" \
  -d '{
    "turnId":"turn-1",
    "messages":[{"role":"user","content":"第一轮：你好"}]
  }'
```

第二轮：

```bash
curl -sS -X POST "$BASE/internal/sessions/$SESSION_ID/turns" \
  -H "X-Internal-Token: $INTERNAL_TOKEN" \
  -H "content-type: application/json" \
  -d '{
    "turnId":"turn-2",
    "messages":[{"role":"user","content":"第二轮：再来一次"}]
  }'
```

- 预期：响应 `content-type: application/x-ndjson`，每行一个 `EngineEvent` JSON；两轮均出现 `stream.done`；首轮 `finishReason=tool_calls`。
- 事件体按行 `JSON.parse` 后断言；错误事件形状 `{ type:"error", sessionId, code, message, retryable }`。
- 常见错：会话不存在 404 `SESSION_NOT_FOUND`；在途事件回流的真机语义随装配补验。

### S9 · 取消

> 口径说明：平台侧**没有** turn 中途取消的 REST 端点。「取消」在仓内映射为引擎适配器可选原语 `cancelTurn(handle, turnId)` 的调用记录（与 `EngineAdapter` 接口一致）；取消后会话仍在册，后续回放 / 续接 / 删除按既有表面走。

- 仓内对应：`RecordingEngineAdapter.cancelTurn`（e2e 记录调用 1 次，`turnId` 一致）。
- 未覆盖：取消后在途事件回流的真机语义；随真机装配补验。

### S10 · 回放（台账列表 + 详情）

列表（分页 + 状态过滤）：

```bash
curl -sS "$BASE/v1/sessions?state=active&limit=50&offset=0" \
  -H "X-Internal-Token: $INTERNAL_TOKEN"
```

- 预期：`200`，响应 `{ items, limit, offset, total }`；`total≥1`，列表命中本会话；条目视图不含正文 / 消息体 / patch。

详情：

```bash
curl -sS "$BASE/v1/sessions/$SESSION_ID" \
  -H "X-Internal-Token: $INTERNAL_TOKEN"
```

- 预期：`200`，台账视图含 `sessionId`、归属、`presetVersion`、`state`、`lastSeq`；`state=active`。
- 常见错：`404 SESSION_NOT_FOUND`（会话不存在）；`400 INVALID_ARGUMENT`（`state` 非法）。

### S11 · 续接（resume）

```bash
curl -sS -X POST "$BASE/v1/sessions/$SESSION_ID/resume" \
  -H "X-Internal-Token: $INTERNAL_TOKEN"
```

- 预期：`200`，响应 `{ sessionId, engineRef, status, resumed:true }`；`sessionId/engineRef` 与句柄一致。
- 常见错：`409 AGENT_NOT_ACTIVE`（停用 / 退役智能体续接）；`404 SESSION_NOT_FOUND`（会话不存在）。

### S12 · 删除

```bash
curl -sS -X DELETE "$BASE/v1/sessions/$SESSION_ID" \
  -H "X-Internal-Token: $INTERNAL_TOKEN"
```

- 预期：`204` 无返回；关闭在途句柄并迁移绑定。
- 删除后再取详情：`404 SESSION_NOT_FOUND`。

---

## 2. 错误码速查

| HTTP | code | 触发 | 处置 |
|---|---|---|---|
| 401 | `UNAUTHORIZED` | 令牌缺 / 空串 / 错值 / 多段；内部令牌 fail-closed | 核对令牌来源与头名；会话面必须 `X-Internal-Token`，不用 Bearer |
| 403 | `TOKEN_SCOPE_MISMATCH` | 静态令牌 scope 不含所需写 / 读词 | 核对静态令牌绑定 scope；不自行放宽权限词 |
| 403 | `ORG_MISMATCH` / `FORBIDDEN` | 跨组织访问；非服务主体建平台通用预设（`orgId=null`） | 组织对齐令牌绑定组织；通用预设仅服务主体可建 |
| 404 | `SESSION_NOT_FOUND` | 会话详情 / 删除 / 续接找不到会话 | 核对 `sessionId`；删除后访问即此码 |
| 409 | `ALREADY_BOOTSTRAPPED` | 二次引导（智能体表已有活动智能体） | 空库才引导一次；不再重复 |
| 409 | `PRESET_STATE_CONFLICT` | 重复发布已发布预设 | 发布一次；改草稿走 `PUT` |
| 409 | `PLUGIN_NOT_BUILTIN` | 未内置插件被置 `active` / 进预设 | 仅内置插件可进预设；未内置保持 `disabled` |
| 409 | `PLUGIN_VERSION_MISMATCH` / `PLUGIN_CHECKSUM_MISMATCH` | verify 版本或校验值不符 | 核对包版本与 `package.json` 原始字节 sha256 |
| 409 | `AGENT_NOT_ACTIVE` | 停用 / 退役智能体续接 | 续接前先确认智能体 `active` |
| 400 | `INVALID_ARGUMENT` | body / 字段形状非法；`state` 非法；`checksum` 形状非法 | 按 message 字段修正请求体 |
| 400 | `MCP_SECRET_INLINE_REJECTED` | MCP 明文密钥内联 | 改 `secretRef` 引用型；不写明文 |
| 400 | `MCP_SECRET_REF_INVALID` | 密钥引用形状非法 | 核对 `provider/name/key` 形状 |
| 503 | `UPSTREAM_UNAVAILABLE` | 预设创建上游不可用 | 稍后重试；持续失败报批次头 |

## 3. 未验证项与边界

- **I15 真机段 blocked**：现网镜像窗口未投放前，`/v1/sessions` 四端点真机 404；004 增量迁移未在现网库执行。真机 200 + resume 命中 + 409 `AGENT_NOT_ACTIVE` 取证待镜像窗口复跑，不得记作已验证。
- **I08b 链 blocked**：后端包实例化 / peer 装配 / 事件体同构（BD30–BD36）整体排到 B33 之后独立批次；本手册不覆盖其装配步骤。
- **风险 7（两链合并）**：发布门固化的快照如何注入 SDK profile 补丁叠加位、注入与物化保护（`.materialized.json`）的交互，未在真机实证跑通；卡点与证据见 `B32-I14b-回执.md` §三 与 `assets/B32-I14b/`。
- **存储口径**：`DSH_HOME` 与 `/workspace` 均 emptyDir；本批不新增 per-user PVC、per-session 卷、对象存储物化卷、插件缓存卷。
- **红线**：不改 `dsh-runtime.Dockerfile`；不动 `DSH_SESSIONS` 配置；不装运行期插件包；PR 阶段不构建镜像；测试镜像只推 `-test` 仓库名，VM 只拉不构建。
