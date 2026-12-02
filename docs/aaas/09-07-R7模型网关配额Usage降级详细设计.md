# R7 外部模型端点接入与调用策略详细设计

> 文档编号：09-07
> 所属评审：AaaS 大评审 · 全量目标态详细设计
> 版本：v1.0（按 P-05 已确认决策修订；R7 决策号统一为 D-63～D-66）
> 日期：2026-11-30
> 作者：DSH Agent专家团 · AaaS专家（P-05 修订）
> 适用基线：DSH `0.2.3-alpha.3`；Node `24.22.3`；Debian 13 x86 PoC；Kylin V10 ARM64 生产目标
> 上游依据：`04-AaaS前沿对齐的重新设计方案.md`（R7、D-18（04 既有）；D-13（04 既有，已由 P-05 取代））；`09-08-R8...`；`09-09-R9...`；P-05 已确认决策
> 重要边界：P-01～P-05 已于 2026-11-30 拍板，本文按已拍板执行；本文只修订模型侧接入，不修改 R6 插件签名。

---

## 0. 文档信息、版本基线与证据口径

### 0.1 文档信息

| 项 | 内容 |
| --- | --- |
| 文档名称 | R7 外部模型端点接入与调用策略详细设计 |
| 文件路径 | 保留原路径，便于追溯旧版平台代理设计 |
| 版本 | v1.0（P-05 修订；取代 v0.1 的平台自建代理方案） |
| 状态 | 设计基线，待评审；实现状态见 §14 |
| 责任角色 | 架构负责人（模型接入）、后端/引擎、安全、运维、财务（R8 接口） |
| 不在本文 | 模型训练/微调、模型供应商管理、平台侧模型代理、模型密钥托管、组织预算账本、插件签名 |

### 0.2 一页结论（先读这段）

1. **模型侧不由本项目自建或管理**。生产/试点使用**外部提供的模型端点**；本项目只通过部署配置消费该端点。
2. **取消平台自建模型代理**。引擎模型客户端直接访问外部端点；平台不提供模型代理、模型注册表、模型别名、模型管理 API。
3. **R7 只保留调用策略**：超时、重试、熔断、并发、单请求/窗口 token 上限、usage 采集、失败降级、trace/audit 关联。
4. **R8 是 usage 账本、价格、组织预算、showback 的唯一 owner**。R7 不建 budget 表、不写 usage_ledger、不计算最终成本。
5. **没有 usage 就标 `estimated` 或 `unknown`**。不得伪造精确 token/成本；成本字段可为空，只有存在 usage 且价格簿命中时才由 R8 计算。
6. **不做按质量/成本选模型、不做自动跨端点切换、不做供应商适配层**。备用端点只能通过显式配置变更；不自动 fallback。
7. **凭据只通过 Secret/环境变量引用注入**。R7 不托管模型密钥；R9 只负责部署系统注入引用；凭据不进 Git/日志/审计。
8. **`model_call` 只是调用遥测/审计记录**，不是 canonical 会话事件；`usage.recorded` 只是通知/传输，不是账本真相。

### 0.3 状态定义

| 标签 | 含义 |
| --- | --- |
| `已定案` | P-05 或 04 已明确，本文直接执行 |
| `工程默认` | 本文给出可实施默认值，负责人可在最晚决策点前否决 |
| `待验证` | 方向明确，需真实端点/PoC/压测/财务确认 |
| `已取消` | 旧版设计或旧假设，仅保留追溯，不得作为目标态 |

### 0.4 证据来源

- `deploy/engine/patch.yml:14`：当前 `baseURL` 指向公网 Ark；`:16` 模型写死。
- `deploy/engine/01-secret.yaml`：模型/内部 token 以占位 Secret 管理。
- `config/engine.local.env`：本地以环境变量承载模型凭据（本文不引用任何密钥值）。
- `packages/engine-bridge/src/runner.ts`：引擎侧模型调用/usage 原始数据位置（实现细节以代码为准）。
- `packages/shared/src/events/types.ts`：canonical 类型中没有 `model.*`；本文不新增 canonical 类型。
- `09-08-R8...`：`usage_ledger/price_book/budget` 契约。
- `09-09-R9...`：Secret 注入、NetworkPolicy、外部端点 allowlist。

### 0.5 与旧版/P-05 的差异（历史项，明确标记）

| 旧版/旧假设 | 当前口径 | 处理 |
| --- | --- | --- |
| 薄自建模型网关 | **已取消**。本项目不自建/不自管模型网关 | 不作为目标态；旧章节仅追溯 |
| 内网 Qwen 假设 | **已取消**。模型端点由项目外提供，具体端点/型号/协议由部署配置给出 | 不在本文猜值 |
| 模型三键作为平台配置体系 | **已取消**。不使用全局三键；连接参数属于部署配置 profile | 见 §5 |
| 模型密钥 KMS/Vault 托管 | **已取消**。R7 不托管模型密钥；只引用 Secret/env | 见 §5/§10 |
| model_endpoint/model_alias 注册表 | **已取消**。不建模型注册表/别名 | 见 §4/§7 |
| `/v1/chat/completions`、`/v1/models`、`/admin/models` 等网关 API | **已取消**。R7 不提供模型代理/管理 API | 见 §7.1 |
| 模型路由/自动跨端点切换 | **已取消**。禁止自动 fallback；只允许显式配置变更 | 见 §5.4/§9.9 |
| R7 budget 表/预算状态机 | **已取消**。组织预算/价格/账本归 R8 | 见 §4/§14 |
| 插件 Ed25519 与模型侧绑定 | **已取消**。插件签名如保留，只作为 R6 独立供应链事项 | 本文不涉及 R6 |

> 以上旧词只在历史对照、负向拒绝用例或决策说明中出现，均明确标注“已取消”或“不做”；正文目标态不使用。

---

## 1. 问题与后果

### 1.1 问题

当前是“引擎直连公网 Ark”的 PoC 形态：

1. `deploy/engine/patch.yml` 写死公网 `baseURL` 和模型名，无法通过部署配置切换外部端点。
2. 没有调用策略：超时、重试、熔断、并发、token 上限都依赖上游或调用方临时实现。
3. 没有 usage 采集与归因：模型成本不可见，无法交给 R8 对账。
4. 没有统一的失败降级：上游 429/超时/认证失败会直接冒泡到用户。
5. 凭据在 Secret/env 中，缺少“只引用、不落盘、不进日志/审计”的契约。
6. 旧版设计把模型代理、注册表、预算、密钥托管都放进 R7，形成第二套控制面和第二套账本的风险。

### 1.2 不解决的后果

| 后果 | 说明 |
| --- | --- |
| 无法切换外部端点 | 每次换端点都要改镜像/补丁，无法审计 |
| 成本盲区 | 没有 usage 记录，R8 无法出账/showback |
| 重试风暴 | 429/超时无预算，可能放大上游压力 |
| 凭据泄露 | 日志/审计/事件带 Authorization，或凭据进 Git |
| 故障不可控 | 无熔断/并发限制，单端点故障拖垮引擎 |
| 双账本 | R7 与 R8 各记一套 usage/budget，对账无法收敛 |
| 虚假精确 | 没有 usage 却写精确 token/成本，财务/审计不可信 |

### 1.3 本文解决什么、不解决什么

**解决**：外部端点配置契约、调用策略、usage 采集与提交、失败降级、trace/audit 关联、迁移与验收。

**不解决**：模型能力/质量、模型训练、供应商采购、平台侧模型代理、模型密钥托管、组织预算/价格账本、插件签名。

---

## 2. 目标、非目标、范围与硬约束

### 2.1 目标

| 编号 | 目标 | 可验收结果 |
| --- | --- | --- |
| G-01 | 外部端点配置化 | 只改部署配置即可切换 `base_url/model/client_protocol/credential_ref`，无需改镜像 |
| G-02 | 调用策略 | 每次调用有超时、重试预算、熔断、并发上限、token 上限 |
| G-03 | usage 采集 | 有 usage 记 `provider`；无 usage 记 `estimated/unknown`；不伪造精确值 |
| G-04 | 单一账本 | usage 提交 R8 `usage_ledger`；R7 不写账本/不建预算表 |
| G-05 | 失败降级 | 端点不可用/限流/超时/认证失败有明确错误码和降级行为 |
| G-06 | 可观测/审计 | 每次调用有 trace/metric；配置/凭据/异常有审计关联 |
| G-07 | 无自动切换 | 备用端点只通过显式配置变更；运行时不自动 fallback |
| G-08 | 凭据卫生 | 凭据只在 Secret/env；日志/审计/事件/配置样例不含明文 |

### 2.2 非目标

- 不自建平台侧模型代理、模型注册表、模型别名、模型管理 API。
- 不做按质量/成本选模型、自动跨端点切换。
- 不做模型供应商管理、采购、配额谈判。
- 不做模型密钥托管（KMS/Vault/HSM 均不是 R7 的模型密钥职责）。
- 不做供应商协议适配层；只做客户端协议枚举与兼容性声明。
- 不做组织预算、价格、账本、预留/结算、showback（R8）。
- 不做模型训练/微调/评测（评估在 R8）。
- 不做插件签名/供应链（R6 独立事项）。

### 2.3 范围

**纳入**：

- 引擎模型客户端的配置契约与启动校验。
- 单次调用的超时/重试/熔断/并发/token 限制。
- usage 四元组提取、`usage_source` 标记、向 R8 提交。
- 失败降级、错误码、trace/metric/audit 关联。
- 从当前公网直连迁移到外部端点配置的步骤与回滚。

**不纳入**：

- 平台对外模型 API、模型管理 UI、模型市场。
- R8 账本/价格/预算实现（只定义接口依赖）。
- R9 Secret/NetworkPolicy 实现（只定义引用契约）。

### 2.4 硬约束

| 编号 | 约束 | 说明 |
| --- | --- | --- |
| C-01 | 外部端点由项目外提供 | 本项目不部署/不管理模型服务 |
| C-02 | 只配置消费 | 不在代码中写死端点/模型/凭据 |
| C-03 | 单一账本 | `usage_ledger` 唯一归 R8；R7 不写 |
| C-04 | 不伪造 | 无 usage 不得写精确 token/成本 |
| C-05 | 无自动 fallback | 备用端点只通过显式配置变更 |
| C-06 | 凭据不落盘 | 不进 Git/日志/审计/事件/错误信息 |
| C-07 | 不做模型代理 | 不提供模型代理/注册表/管理 API |
| C-08 | 版本基线 | 设计按 alpha.3；真实端点行为待 PoC |
| C-09 | 已拍板事项不再代决 | P-01～P-05 已于 2026-11-30 拍板；R7 按已拍板执行，不再引入待定项 |

---

## 3. 现状与设计对照

### 3.1 总体现状

| 能力 | 当前证据 | 状态 | 目标 |
| --- | --- | --- | --- |
| 端点配置 | `patch.yml:14` 写死公网 Ark；`:16` 模型写死 | `未实现` | 部署配置 profile |
| 凭据 | Secret/env 注入；本地 env 存在模型凭据 | `部分实现` | `credential_ref`/env 引用；不落盘 |
| 超时/重试 | 依赖调用方/上游默认 | `未实现` | 客户端策略 |
| 熔断 | 无 | `未实现` | 按 profile 熔断 |
| 并发/token 限制 | 无统一实现 | `未实现` | 每 profile 信号量/token 窗口 |
| usage 采集 | runner 有 `raw.usage` 但未形成 R8 账本 | `部分实现` | 四元组 + source |
| usage 提交 R8 | 无 | `未实现` | `POST /internal/usage/records` |
| 失败降级 | 直接冒泡 | `未实现` | 明确错误码/降级 |
| trace/audit | `traceId=runId`，无模型 span | `未实现` | `model.call` span + 审计关联 |
| 模型代理/注册表 | 无实现；旧设计有 | `已取消` | 不建 |

### 3.2 关键差距

1. 配置未外置：端点/模型写死在部署补丁，无法按环境切换。
2. 策略缺失：没有超时/重试/熔断/并发/token 上限，无法控制故障半径和成本。
3. usage 断链：有原始 usage 但没有统一四元组、来源标记、R8 提交。
4. 凭据边界不清：Secret/env 可用，但缺少“只引用、不记录”的强制契约。
5. 旧设计膨胀：把平台代理、注册表、预算、密钥托管放进 R7，必须收回。

---

## 4. 组件职责、数据归属与单一真相源

### 4.1 组件职责

| 组件 | 职责 | 不做什么 | 故障边界 |
| --- | --- | --- | --- |
| 外部模型端点 | 提供模型推理 API；返回响应/usage（可选） | 不由本项目部署/管理 | 不可用时 R7 报错/降级，不自动切换 |
| 部署配置（`model-access`） | 提供 profile、端点、模型、协议、凭据引用、限额 | 不是运行时注册表；不提供管理 API | 配置无效则启动失败 |
| 引擎模型客户端 | 读取配置、发起调用、执行超时/重试/熔断/并发/token 限制、提取 usage | 不代理其他组件；不写账本；不做路由 | 失败按 §9 降级 |
| R8 Metering | 接收 usage、写 `usage_ledger`、计价、预算、showback | 不调用模型 | 不可用时 R7 缓冲/标 pending，不伪造 |
| R9 部署 | 注入 Secret、NetworkPolicy、allowlist、TLS | 不托管模型密钥；不管理模型 | 配置/网络失败则启动/调用失败 |
| 审计/遥测 | 记录配置变更、认证失败、调用元数据 | 不记录 prompt/响应/凭据 | 遥测可降级；安全审计按 R8 |

### 4.2 数据归属与单一真相源

| 数据 | 唯一真相源 | 写者 | 说明 |
| --- | --- | --- | --- |
| 模型接入配置 | Git 中的 `model-access` + `release-manifest.json` | 运维/CI | 配置即代码；无运行时注册表 |
| 模型凭据 | 外部 Secret 管理系统/K8s Secret | R9 注入 | R7 只持引用；不备份明文 |
| `model_call` 遥测 | R7 调用记录（日志/trace/可选表） | 引擎模型客户端 | 不是 canonical；不是账本 |
| usage 流水 | R8 `usage_ledger` | R8 Metering | 唯一账本；R7 只提交 |
| 价格/预算 | R8 `price_book`/`budget` | R8/财务 | R7 不写、不建表 |
| 配置变更审计 | R8 `audit_events` | 部署/审计 | 记录谁改了哪个 profile/hash |

### 4.3 调用数据流

```text
[UI/Agent]
   │
   ▼
[Engine] --读取部署配置--> [model-access profile]
   │                           │
   │                           ├─ base_url/model/client_protocol
   │                           └─ credential_ref -> [Secret/env]（R9 注入）
   │
   ├─ 本地策略：超时/重试/熔断/并发/token 上限
   │
   ▼
[外部模型端点] --响应/usage--> [Engine 模型客户端]
                                   │
                                   ├─ trace/metric（无 prompt/凭据）
                                   ├─ model_call 遥测（元数据）
                                   └─ usage 提交 --> [R8 /internal/usage/records]
                                                        │
                                                        ▼
                                                  [usage_ledger]（唯一账本）
```

**没有平台模型代理节点**；引擎直连外部端点。平台只提供配置、审计和 R8 计量接口。

### 4.4 单一真相源规则

1. 模型接入配置只认 Git/部署配置；不接受运行时 `POST /admin/...` 改端点。
2. usage 只认 R8 `usage_ledger`；R7 的 spool/outbox 只是传输，不是账本。
3. `model_call` 只用于遥测/审计关联；不得作为计费或会话历史真相。
4. 价格/预算只认 R8；R7 不建 `budget`/`usage_event` 表。
5. 端点可用性只由本地熔断状态表达；不建全局健康注册表。
6. 凭据只认 Secret/env 引用；配置文件不得出现明文。

---

## 5. 配置契约：`model-access`

### 5.1 `model_access_profile` 字段

| 字段 | 类型 | 必填 | 语义 | 约束 |
| --- | --- | --- | --- | --- |
| `profile_id` | string | 是 | 配置 profile 标识 | 稳定；如 `ext-prod` |
| `base_url` | string | 是 | 外部端点根地址 | `https://`；不含用户名/密码/query 凭据 |
| `model` | string | 是 | 端点要求的模型标识 | 由端点提供方给出；不猜 |
| `client_protocol` | enum | 是 | 客户端协议 | `openai_chat`/`anthropic_messages`；仅两种 |
| `compatibility` | object | 否 | 能力声明 | `stream/tool_calls/usage/max_context_tokens`；不做自动探测 |
| `credential_ref` | string | 条件 | Secret 引用 | 与 `credential_env` 二选一；不含明文 |
| `credential_env` | string | 条件 | 环境变量名 | 与 `credential_ref` 二选一；由 R9 注入 |
| `timeout` | object | 是 | 连接/首包/总超时/流空闲 | 毫秒；总超时必须有 |
| `concurrency` | object | 是 | 最大并发/排队超时 | 正整数 |
| `token_limits` | object | 是 | 单请求/窗口 token 上限 | 窗口如 60s/1h；正整数 |
| `retry` | object | 是 | 最大次数/退避/抖动/可重试错误 | 仅调用前失败可重试 |
| `circuit_breaker` | object | 是 | 失败阈值/冷却/半开 | 按 profile |
| `degradation` | enum | 是 | `fail_closed`/`best_effort` | 模型不可用时行为 |
| `audit` | object | 否 | 审计标签/采样 | 不含正文 |

### 5.2 配置示例

```yaml
# deploy/config/model-access.yaml（示例，不含真实凭据）
model_access:
  active_profile_id: ext-prod
  profiles:
    ext-prod:
      base_url: ${DSH_MODEL_BASE_URL}
      model: ${DSH_MODEL_ID}
      client_protocol: openai_chat
      compatibility:
        stream: true
        tool_calls: true
        usage: true
        max_context_tokens: 32768
      credential_ref: secret://dsh-model/ext-prod#api_key
      timeout:
        connect_ms: 3000
        first_byte_ms: 15000
        total_ms: 120000
        stream_idle_ms: 60000
      concurrency:
        max_in_flight: 16
        queue_timeout_ms: 2000
      token_limits:
        max_input_tokens_per_request: 24000
        max_output_tokens_per_request: 4096
        window: 60s
        max_tokens_per_window: 200000
      retry:
        max_attempts: 2
        backoff_ms: [200, 800]
        jitter: true
        retry_on: [connect_error, 502, 503, 504, 429]
      circuit_breaker:
        failure_threshold: 5
        cooldown_s: 30
        half_open_max_calls: 1
      degradation: fail_closed
      audit:
        sample_rate: 0.1
```

> `credential_ref`/`credential_env` 只给引用；R9 负责把 Secret 以文件/环境注入。R7 不读取、不打印、不持久化明文。

### 5.3 启动校验

启动时 fail-fast，任一不满足即拒绝启动：

1. `active_profile_id` 必须存在且唯一；生产只允许一个 active profile。
2. `base_url` 必须是 `https://`；禁止 `http://`（loopback 调试除外，且不得用于生产）。
3. `base_url` 不得含用户名/密码/token/敏感 query。
4. `model` 非空；`client_protocol` 必须在枚举内。
5. `credential_ref` 与 `credential_env` 必须二选一；不能同时为空。
6. 超时/并发/token/重试/熔断字段必须为正数且在合理上限内。
7. 配置中不得出现 `api_key`、`token`、`password` 等明文字段；出现即拒绝。
8. `compatibility` 声明与请求能力一致；声明不支持的能力不得发送。

### 5.4 Profile 选择与备用端点

- **同一环境只允许一个 active profile**；不同环境（开发/试点/生产）各自配置。
- 不允许按请求内容、用户、健康状态、成本动态选择 profile。
- 备用端点**只能通过显式配置变更**（改 Git + 滚动重启/重新部署）启用；运行时不自动切换。
- 配置变更必须记录 `profile_id`、配置 hash、变更人、时间、审批单（若走审批）。
- 生产禁止“同时挂两个 profile 做负载均衡”；这不是 R7 的能力。

### 5.5 兼容性声明

- `client_protocol` 只决定请求/响应形状；不做供应商特定适配器。
- `compatibility.usage=false` 时，R7 不解析 usage，直接标 `unknown`（或本地估算 `estimated`，若启用 tokenizer）。
- `compatibility.stream=false` 时，禁止流式请求；否则启动/请求前拒绝。
- `compatibility.tool_calls=false` 时，工具调用请求必须被客户端拒绝，不得静默降级。
- `max_context_tokens` 仅用于本地预算/前置拒绝；不替代端点侧校验。
- 不做启动协议探测/能力协商；兼容性由配置显式声明，避免隐式行为。

---

## 6. 数据契约

### 6.1 `model_call` 遥测记录

> 仅用于调用追踪/审计关联；不是 canonical 会话事件，不是账本。

| 字段 | 类型 | 必填 | 语义 |
| --- | --- | --- | --- |
| `model_call_id` | string(ULID) | 是 | 单次调用 ID；重试生成新 ID，`retry_of` 指向原 ID |
| `trace_id` | string | 是 | W3C trace；与 R8 审计/日志关联 |
| `session_id` | string | 是 | 会话 |
| `run_id` | string | 否 | 引擎 run |
| `agent_id` | string | 否 | Agent |
| `profile_id` | string | 是 | 配置 profile |
| `model` | string | 是 | 请求模型 |
| `protocol` | enum | 是 | `openai_chat`/`anthropic_messages` |
| `started_at/ended_at` | timestamptz | 是 | 调用起止 |
| `status` | enum | 是 | `succeeded/failed/timed_out/cancelled/unknown` |
| `http_status` | int | 否 | 上游状态 |
| `error_code` | string | 否 | 稳定错误码 |
| `retry_count` | int | 是 | 本次 attempt 之前已重试次数 |
| `usage` | object | 否 | 四元组；无则空 |
| `usage_source` | enum | 是 | `provider/estimated/unknown` |
| `ttft_ms/latency_ms` | int | 否 | 性能 |
| `request_tokens_estimated` | int | 否 | 仅本地预算用；不冒充 provider |
| `audit_ref` | string | 否 | 关联审计事件 ID |

**约束**：

- `model_call` 不写 `cost_micros`、不写 `price_book_version`；成本归 R8。
- `usage_source=unknown` 时 `usage` 必须为空；`estimated` 时 `usage` 可含估算值并标 `estimated=true`。
- 日志/trace 不写 prompt、响应正文、Authorization、完整 URL query。

### 6.2 提交给 R8 的 `usage_record`

| 字段 | 类型 | 必填 | 语义 |
| --- | --- | --- | --- |
| `model_call_id` | string | 是 | 幂等键；与 R7 遥测一致 |
| `trace_id` | string | 否 | 关联 |
| `session_id` | string | 是 | 归因 |
| `org_id/user_id/agent_id/task_id` | string | 条件 | org/user/agent 必填；task 缺失用 `run_id` 并标 incomplete |
| `model_id/model_version` | string | 是 | 模型标识/版本 |
| `provider` | string | 是 | 外部端点标识（非 URL、非凭据） |
| `profile_id` | string | 否 | R7 内部关联；R8 可不落库 |
| `input_tokens/cached_input_tokens/cache_write_tokens/output_tokens` | int | 条件 | `provider/estimated` 时必填；`unknown` 时为空 |
| `usage_source` | enum | 是 | `provider/estimated/unknown` |
| `occurred_at` | timestamptz | 是 | 用量发生 |
| `raw_usage_ref` | string | 否 | 原始 usage 的受控引用；不存正文 |
| `idempotency_key` | string | 是 | 建议 `model_call_id` |

**约束**：

- 不提交 `cost_micros`/`currency`；R8 计价后写账本。
- `usage_source=unknown` 不得填 0 token 冒充“零用量”；R8 记 unknown，不计精确成本。
- `usage_source=estimated` 由 R8 保留 estimated 状态，可后续 `confirmed/reconciled`。
- R7 不提交 `status`/`cost_micros`/`currency`；状态与计价由 R8 派生。
- 重复提交同 `model_call_id` 幂等；不同内容 → R8 409，进入人工对账。

### 6.3 不建的表/事件

| 对象 | 处理 |
| --- | --- |
| 模型端点注册表/别名 | 不建；配置在 Git |
| `budget`/`budget_reservation` | 不建；归 R8 |
| `usage_event` 作为 R7 真相 | 不建；R8 `usage_ledger` 唯一 |
| `model.call.*` canonical 会话事件 | 不新增；`model_call` 仅遥测 |
| `usage.recorded` 作为账本真相 | 不是；仅可选通知/传输 |

### 6.4 与 R8 的接口

- 正常：R7 调 `POST /internal/usage/records`（R8），批量≤500，幂等。
- 异步（可选）：R7 可发 `usage.recorded.v1` 到独立 `DSH_USAGE`，仅作传输；R8 写账本后才算入账。
- 预算：需要组织预算时，R7 调用 R8 `POST /internal/budget/reservations` 申请预留，结束后调 `.../{id}/settle` 或 `.../{id}/release`；R7 不建预算表、不写 consumed。
- 失败：R8 不可用时，R7 写本地有界 spool（磁盘，fsync）并告警；恢复后重放；spool 满则标 `usage_pending` 并拒绝新计费调用或按配置降级；不得静默丢。

---

## 7. API 与事件契约

### 7.1 不提供的 API

R7 **不提供**任何模型代理、模型列表或模型管理 API。旧版路径清单只保留在 §0.5 的已取消表，用于追溯；目标态不存在这些端点。模型调用由引擎模型客户端直接发往外部端点。

### 7.2 R7 对外/对内接口

| 接口 | 方向 | 用途 | 认证 | 说明 |
| --- | --- | --- | --- | --- |
| 外部端点 API | R7 → 外部 | 模型推理 | 凭据引用 | 由 `client_protocol` 决定形状；不代理 |
| `POST /internal/usage/records` | R7 → R8 | 提交 usage | 内部工作负载身份 | R8 契约；幂等 |
| `POST /internal/audit/events` | R7 → R8 | 配置/认证异常审计 | 内部工作负载身份 | 按 R8 审计契约 |
| R8 预算预留/结算/释放 | R7 → R8 | 组织预算 | 内部工作负载身份 | `/internal/budget/reservations...`；R7 不建表 |
| `GET /healthz` | 运维 → R7/引擎 | 存活/就绪 | 集群内 | 不暴露模型详情/凭据 |

### 7.3 错误码

| 错误码 | HTTP/语义 | 可重试 | 说明 |
| --- | --- | --- | --- |
| `MODEL_CONFIG_INVALID` | 启动失败 | 否 | 配置缺字段/非法 URL/明文凭据 |
| `MODEL_ENDPOINT_UNCONFIGURED` | 503 | 否 | 无 active profile |
| `MODEL_AUTH_FAILED` | 502 | 否 | 401/403；告警；不重试 |
| `MODEL_RATE_LIMITED` | 429 | 是（有预算） | 尊重 `Retry-After` |
| `MODEL_TIMEOUT` | 504 | 是（未出首包） | 连接/首包/总超时 |
| `MODEL_PROTOCOL_UNSUPPORTED` | 400 | 否 | 协议/能力不匹配 |
| `MODEL_CONTEXT_EXCEEDED` | 400 | 否 | 本地预算或上游拒绝 |
| `MODEL_UNAVAILABLE` | 503 | 是（退避） | 连接失败/熔断打开 |
| `MODEL_STREAM_INTERRUPTED` | 502 | 否（不重放） | 已出 token 后断流；usage 标 unknown |
| `MODEL_USAGE_UNKNOWN` | 200/告警 | — | 调用成功但 usage 缺失；不伪造 |
| `MODEL_BUDGET_EXCEEDED` | 429 | 否 | R8 预算/lease 拒绝 |
| `MODEL_CANCELLED` | 499 | 否 | 客户端取消 |

### 7.4 事件

- 不新增 canonical `model.*` 类型。
- `usage.recorded` 仅可选通知，不是真相；若启用，独立 subject/stream，不进入 `DSH_SESSIONS`。
- 配置变更、凭据异常、连续认证失败写审计；普通调用只写遥测/trace。

---

## 8. 状态机

### 8.1 模型调用

```text
requested
  ├─ 本地预算/并发拒绝 → rejected
  ├─ 上游调用 → in_flight
  │     ├─ 成功 → succeeded
  │     ├─ 失败 → failed
  │     ├─ 超时 → timed_out
  │     ├─ 取消 → cancelled
  │     └─ 断流/结果未知 → unknown
  └─ 重试 → requested（新 model_call_id，retry_of 原 ID）
```

**不变量**：

- 已出首 token 后不重试；断流标 `unknown`，不重放。
- 重试不复用 `model_call_id`；usage 按 attempt 归集，`retry_of` 关联。
- `unknown` 不等于失败；计费侧由 R8 标 unknown，不伪造 0。

### 8.2 熔断

`closed → open（连续失败≥阈值）→ half_open（冷却后）→ closed（试探成功）/open（失败）`。

- 按 profile 独立；不跨 profile 共享。
- open 时直接 `MODEL_UNAVAILABLE`，不排队、不自动换端点。
- 半开只允许 1 个试探请求。

### 8.3 配置发布

`draft（Git）→ validated（CI/启动校验）→ active（部署）→ failed（启动失败）`。

- 无运行时“激活”API；变更靠部署。
- 失败回滚上一版配置；不保留半生效状态。

### 8.4 usage 提交

`pending → submitted → accepted/duplicate → reconciled`；失败 `pending/failed`，有界重试；不进入账本前不算入账。

---

## 9. 失败、重试、超时、幂等与并发

### 9.1 超时

| 超时 | 默认 | 行为 |
| --- | --- | --- |
| connect | 3s | 连接失败可重试 |
| first_byte | 15s | 未出首包可重试 |
| total | 120s | 超时终止；已出 token 不重试 |
| stream_idle | 60s | 流空闲超时；标 interrupted/unknown |

### 9.2 重试

- 仅对**未出首包**的连接错误、502/503/504、429 重试。
- 401/403/400/404/上下文超限/协议不支持：不重试。
- 最大 2 次；指数退避 + 抖动；受 `retry budget` 约束（如并发/窗口比例）。
- 429 优先 `Retry-After`；不得超过总超时。
- 重试产生新 `model_call_id`，`retry_of` 指向原 ID；usage 不重复计费（R8 按 `model_call_id` 幂等）。

### 9.3 熔断

- 连续失败阈值（默认 5）→ open；冷却 30s；半开 1 个试探。
- open 时快速失败；不自动 fallback 到备用端点。
- 熔断状态只本地；不写全局注册表。

### 9.4 并发与 token 预算

- 每 profile 信号量 `max_in_flight`；排队超时拒绝（`MODEL_RATE_LIMITED`/`MODEL_UNAVAILABLE`）。
- 单请求 `max_input_tokens/max_output_tokens` 前置校验；超限 `MODEL_CONTEXT_EXCEEDED`。
- 窗口 token 上限用本地计数；超限拒绝新请求；计数按实际/估算 usage 回填。
- 本地计数不是账本；重启可丢，重启后从 R8 usage/预算接口恢复或按配置保守启动。

### 9.5 幂等

- `model_call_id` 每次 attempt 唯一；usage 提交以它为幂等键。
- 重试不合并 usage；R8 按 ID 分别记录，`retry_of` 供分析。
- 配置变更不做“幂等 API”；部署系统负责。

### 9.6 取消与流式

- 客户端取消 → 尽力中断上游；写 `cancelled`；usage 若已产生仍提交。
- 流式断流 → 不重放；`unknown`；告警；R8 标 unknown。
- 不在断流后自动重试，避免重复输出/重复计费。

### 9.7 降级矩阵

| 故障 | 行为 | 用户可见 | 计费 |
| --- | --- | --- | --- |
| 端点不可用/熔断 | `MODEL_UNAVAILABLE` | 可重试错误 | 无调用，不计费 |
| 429 | 尊重 Retry-After；重试预算内重试 | 可能延迟/429 | 成功才计费 |
| 认证失败 | 不重试；告警 | 配置/权限错误 | 不计费 |
| 上下文超限 | 前置拒绝 | 明确错误 | 不计费 |
| 流中断 | `MODEL_STREAM_INTERRUPTED` | 部分输出+错误 | usage unknown；R8 标 unknown |
| usage 缺失 | 调用成功；标 unknown/estimated | 无感 | 不伪造精确成本 |
| R8 不可用 | 本地 spool；告警 | 无感/延迟 | 恢复后补账；不双写 |
| 配置无效 | 启动失败 | 部署失败 | 不启动 |

### 9.8 禁止的降级

- 不自动切换备用端点。
- 不自动降级到未批准端点（包括未经 allowlist/配置变更的公网端点）。
- 不把 unknown usage 写成 0。
- 不把 R8 账本复制到 R7 本地充当第二账本。

---

## 10. 安全边界

### 10.1 凭据

- 只接受 `credential_ref`/`credential_env`；配置文件中出现明文即拒绝启动。
- 凭据由 R9 以 Secret 文件/环境注入；R7 不读取 Secret 管理器、不托管密钥。
- 日志、trace、审计、错误信息、事件中不得出现 Authorization/API Key/完整 URL query；统一脱敏。
- 凭据轮换由外部提供方/客户 Secret 管理负责；R9 只更新注入引用，R7 支持重启后重新读取；不实现热轮换 API。

### 10.2 端点配置信任

- 配置只来自 Git/部署系统；不接受用户请求改端点。
- `base_url` 必须 HTTPS；禁止含凭据；禁止 `file://`/`gopher://` 等。
- 网络可达性/allowlist 由 R9 NetworkPolicy 负责；R7 不做私网 CIDR 校验，也不承担模型代理职责。
- 配置变更写审计：profile、hash、变更人、时间、审批单。

### 10.3 数据与隐私

- 默认不记录 prompt/响应正文；trace 只记 token/延迟/模型/状态。
- usage/审计不含正文；`raw_usage_ref` 只存受控引用。
- 多租户：`session_id/org_id` 由 R1/R3 派生；R7 不信任请求体里的 org。
- 端点共享时，不把 A 租户内容写进 B 租户可读的日志/指标。

### 10.4 威胁与控制

| 威胁 | 场景 | 控制 | 剩余风险 |
| --- | --- | --- | --- |
| 凭据泄露 | 配置/日志/审计带 Key | 引用注入、脱敏、扫描、禁止明文 | 外部端点侧泄露 |
| SSRF/恶意端点 | 配置被改成内网任意地址 | Git 审批、HTTPS、R9 allowlist | 管理员恶意配置 |
| 端点冒充 | DNS/证书劫持 | TLS 校验、受控 DNS、证书固定（可选） | 外部 CA 信任链 |
| 重试风暴 | 429/超时无限重试 | 重试预算、熔断、并发上限 | 上游持续故障 |
| usage 伪造 | 客户端虚报 token | provider usage 优先；estimated/unknown 标记；R8 对账 | 无 provider usage 时精度有限 |
| 成本操纵 | 改价格/预算 | R8 价格审批/账本；R7 无写权 | 财务流程 |
| 公网回退 | 自动切公网 | 禁止 fallback；R9 egress deny | 配置错误 |
| 配置漂移 | 手工改集群 | Git 为真相；drift 检查；审计 | 运维绕过 |

---

## 11. 可观测性

### 11.1 指标

| 指标 | 类型 | 标签 | 说明 |
| --- | --- | --- | --- |
| `dsh_model_calls_total` | counter | `profile,model,status` | 调用数 |
| `dsh_model_call_duration_seconds` | histogram | `profile,model,status` | 延迟 |
| `dsh_model_ttft_seconds` | histogram | `profile,model` | 首 token |
| `dsh_model_tokens_total` | counter | `profile,model,kind,source` | token；source=provider/estimated |
| `dsh_model_retries_total` | counter | `profile,reason` | 重试 |
| `dsh_model_circuit_state` | gauge | `profile` | 0/1/2 |
| `dsh_model_in_flight` | gauge | `profile` | 并发 |
| `dsh_model_usage_missing_total` | counter | `profile,model` | usage 缺失 |
| `dsh_model_auth_failures_total` | counter | `profile` | 认证失败 |

### 11.2 日志

- 结构化 JSON；字段：`model_call_id/trace_id/session_id/profile_id/model/status/latency/retry/error_code`。
- 不写 prompt、响应、Authorization、完整 query。
- 错误日志只写脱敏后的 endpoint host，不写完整 URL 凭据。

### 11.3 Trace

- span `model.call`，父 `agent.run`；属性：`gen_ai.system`、`gen_ai.request.model`、`gen_ai.response.model`、`gen_ai.usage.*`、`dsh.usage.source`、`dsh.profile_id`。
- 不记录 prompt/响应；`trace_id` 进审计/usage。
- 与 R8 OTel 契约一致；版本固定，不跟随 latest。

### 11.4 审计

- 配置变更、凭据异常、连续认证失败、R8 预算拒绝写审计。
- 普通调用只写遥测；采样率可配，不影响安全审计。
- 审计动作示例：`model.config.changed`、`model.auth.failed`、`model.quota.rejected`（R8 预算决策）；不新增 canonical 会话事件。

### 11.5 告警

| 告警 | 条件 | 级别 |
| --- | --- | --- |
| 认证失败激增 | 5 分钟 > 阈值 | P1 |
| usage 缺失率 | > 1% 或持续 10 分钟 | P1 |
| 熔断打开 | 任一 profile open > 5 分钟 | P1 |
| 延迟超 SLO | P95 超目标 | P2 |
| 重试率 | > 10% | P2 |
| 配置漂移 | Git 与集群 hash 不一致 | P1 |

---

## 12. 测试与验收

### 12.1 测试层

| 层 | 内容 |
| --- | --- |
| 单元 | 配置解析/校验、错误码、重试判定、token 预算、usage 解析 |
| 契约 | `client_protocol` 两种形状；R8 usage 接口幂等；审计字段 |
| 集成 | 真实外部端点（试点/PoC）；超时/429/断流/认证失败 |
| 故障注入 | 端点 down、慢响应、断流、R8 down、spool 满 |
| 安全 | 明文凭据扫描、日志脱敏、配置篡改、URL 凭据 |
| 压测 | 并发上限、token 窗口、重试预算、P95 |

### 12.2 Gate 与阻塞级别

Gate 定义见 §2.1（G-01～G-08）。阻塞级别：**P0** = 未通过不得发布/上线；**P1** = 阶段门必须通过，书面风险接受方可临时豁免；**P2** = 记录项，不阻塞本期。

### 12.3 验收用例（AC-R7-01 起）

| ID | 场景类型 | 前置 | 步骤 | 可观察预期 | 证据产物 | 阻塞级别 | Owner | Gate |
|---|---|---|---|---|---|---|---|---|
| AC-R7-01 | 正向 | `model-access` profile 合法（HTTPS `base_url`/model/`client_protocol`/`credential_ref`） | 启动并调用一次非流式请求 | 启动成功；200；`usage_source=provider`；R8 收到一条 usage；trace/audit 含 `model_call_id` | 启动日志、响应、R8 记录、trace | P0 | 引擎/模型接入 | G-01 |
| AC-R7-02 | 正向/边界 | 端点不返回 usage；启用 tokenizer | 调用一次 | `usage_source=estimated`；标记估算；不写精确成本 | usage 记录、R8 响应 | P1 | 引擎/模型接入 | G-03 |
| AC-R7-03 | 正向/边界 | 端点不返回 usage；未启用 tokenizer | 调用一次 | `usage_source=unknown`；不写 0；不伪造成本 | usage 记录、告警 | P0 | 引擎/模型接入 | G-03 |
| AC-R7-04 | 正向/重试 | 首次 429 + `Retry-After`；重试预算充足 | 发起调用 | 预算内重试成功；只计一次成功调用；不重复计费 | 调用日志、usage 记录 | P1 | 引擎/模型接入 | G-02 |
| AC-R7-05 | 正向/协议 | profile `stream=false` | 发起流式请求 | 400 `MODEL_PROTOCOL_UNSUPPORTED`；不发起上游流式调用 | 响应、上游日志 | P1 | 引擎/模型接入 | G-02 |
| AC-R7-06 | 正向/切换 | 两个先后合法的 profile 配置 | 显式修改配置并重启 | 新端点生效；无运行中自动切换；配置变更审计含 hash/操作人 | 配置、审计、调用日志 | P0 | 模型接入/运维 | G-07 |
| AC-R7-07 | 正向/凭据 | `credential_ref` 指向 Secret/env 注入 | 启动并调用 | 凭据仅运行时读取；进程 env/cmdline/日志/错误无明文 | Pod spec、扫描报告、日志样本 | P0 | 安全/运维 | G-08 |
| AC-R7-08 | 正向/限额 | 输入 token 超过 `max_input_tokens` | 发起调用 | 前置 400 `MODEL_CONTEXT_EXCEEDED`；不调用上游；不计费 | 响应、上游计数 | P1 | 引擎/模型接入 | G-02 |
| AC-R7-09 | 正向/R8 | R8 可用；组织预算充足 | 申请预留→调用→结算 | 预留成功；调用一次；settle 成功；R7 本地无 budget 表 | R8 预留/结算记录、DB 检查 | P0 | 模型接入/R8 | G-04 |
| AC-R7-10 | 正向/审计 | 一次成功调用 | 查询 trace 与审计 | 可按 `model_call_id` 关联请求、usage、R8 记录；字段完整 | trace、审计行、R8 记录 | P0 | 模型接入/审计 | G-06 |
| AC-R7-11 | 正向/并发 | `max_in_flight` 设小值 | 并发超过上限 | 超出请求排队或按配置拒绝；无超卖；P95 可观测 | 压测报告、指标 | P1 | 引擎/运维 | G-02 |
| AC-R7-12 | 正向/配额 | token 窗口上限设小值 | 窗口内连续调用 | 超窗口请求被限流；窗口滚动后恢复；不绕过 | 指标、响应 | P1 | 引擎/模型接入 | G-02 |
| AC-R7-13 | 正向/配置审计 | 修改 `base_url/model/credential_ref` | 提交配置变更 | 记录操作人、旧/新 hash、审批；未审批不生效 | 配置审计、发布记录 | P0 | 模型接入/安全 | G-06 |
| AC-R7-14 | 正向/真机 | 试点外部端点可达 | 执行超时/429/断流/usage 缺失组合 PoC | 行为与本文一致；无自动 fallback；证据归档 | PoC 报告、抓包/日志、R8 记录 | P1 | 模型接入/运维 | G-01 |
| AC-R7-15 | 负向 | 缺 `base_url/model/credential_ref` | 启动 | 启动失败 `MODEL_CONFIG_INVALID`；不监听 | 启动日志、进程状态 | P0 | 模型接入 | G-01 |
| AC-R7-16 | 负向 | `http://` 或 URL 含用户名密码 | 启动 | 启动失败 `MODEL_CONFIG_INVALID`；不降级 | 启动日志 | P0 | 模型接入/安全 | G-01 |
| AC-R7-17 | 负向 | 端点返回 401/403 | 调用 | 502 `MODEL_AUTH_FAILED`；不重试；告警 | 响应、重试计数 | P0 | 引擎/模型接入 | G-02 |
| AC-R7-18 | 负向 | 上游返回上下文超限 | 调用 | 400 `MODEL_CONTEXT_EXCEEDED`；不重试；usage 不伪造 | 响应、usage | P1 | 引擎/模型接入 | G-02 |
| AC-R7-19 | 负向/流式 | 已出首 token 后断流 | 流式调用 | 502 `MODEL_STREAM_INTERRUPTED`；不重放；usage `unknown` | 响应、usage、R8 记录 | P0 | 引擎/模型接入 | G-05 |
| AC-R7-20 | 负向/配置 | 同时存在两个 active profile | 启动 | 启动失败；不随机选一个 | 启动日志 | P0 | 模型接入 | G-01 |
| AC-R7-21 | 负向/凭据 | 正常调用并触发错误 | 检查日志/审计/错误体 | 不含 Key/Authorization/完整 URL 凭据 | 扫描报告、日志样本 | P0 | 安全 | G-08 |
| AC-R7-22 | 负向/R8 | R8 down | 调用成功并提交 usage | 写有界 fsync spool + 告警；不写本地账本；恢复后补交 | spool 文件、告警、R8 补交记录 | P0 | 模型接入/运维 | G-04 |
| AC-R7-23 | 负向/降级 | spool 满 | 继续发起计费调用 | 拒绝新计费调用或按配置降级；`usage_pending` 可见；不静默丢弃 | 响应、指标、spool 状态 | P0 | 模型接入/运维 | G-05 |
| AC-R7-24 | 故障注入 | 端点 down | 连续调用 | 熔断打开；503 `MODEL_UNAVAILABLE`；不自动换端点；退避恢复 | 响应、熔断指标 | P0 | 引擎/运维 | G-05 |
| AC-R7-25 | 故障注入 | 端点慢响应 | 调用 | 连接/首包/总超时按 §9.1；504 `MODEL_TIMEOUT`；未出首包可按预算重试 | 响应、超时指标 | P1 | 引擎/运维 | G-05 |
| AC-R7-26 | 故障注入 | 端点返回畸形 usage | 调用 | 标 `unknown` + 告警；不写 0；不阻断已成功响应 | usage 记录、告警 | P1 | 模型接入/R8 | G-03 |
| AC-R7-27 | 负向/边界 | 尝试调用旧模型网关/注册表/别名 API | 请求不存在路径 | 404/不存在；R7 无模型代理、注册表、别名、管理 API | 响应、路由表 | P0 | 模型接入 | G-07 |
| AC-R7-28 | 对抗/降级绕过 | 熔断后尝试备用 profile | 不修改配置直接请求备用端点 | 拒绝；无自动 fallback；必须显式配置变更 | 响应、审计 | P0 | 安全/模型接入 | G-07 |
| AC-R7-29 | 对抗/SSRF | `base_url` 指向内网元数据服务 | 启动/调用 | HTTPS/allowlist 拒绝；不发起请求；告警 | 启动日志、网络日志 | P0 | 安全 | G-08 |
| AC-R7-30 | 对抗/日志注入 | prompt 含换行/伪字段/控制字符 | 调用并查日志 | 结构化日志不被污染；字段边界正确 | 日志样本、解析测试 | P1 | 安全/引擎 | G-08 |
| AC-R7-31 | 对抗/usage 伪造 | 客户端上报超大 token 或伪造 `model_call_id` | 提交 usage | R8 对账/异常告警；不重复计费；归属以服务端绑定为准 | R8 记录、告警 | P0 | 模型接入/R8 | G-04 |
| AC-R7-32 | 对抗/重放 | 重复提交同一 usage | 重放请求 | R8 幂等；账本不重复；R7 不本地补账 | R8 响应、账本 | P0 | 模型接入/R8 | G-04 |
| AC-R7-33 | 负向/R8 预算 | R8 预算不足或 lease 拒绝 | 发起调用 | 429 `MODEL_BUDGET_EXCEEDED`；不调用上游；不产生 usage；无本地预算写 | 响应、R8 拒绝记录 | P0 | 模型接入/R8 | G-04 |

### 12.4 验收判据

- AC-R7-01～14 正向全过；AC-R7-15～28 负向/故障按错误码拒绝或降级且不伪造；AC-R7-29～33 对抗/预算不得越权、伪造、重放计费或绕过预算。
- 所有 P0 用例必须通过；P1 未通过只能由项目负责人书面接受风险并登记最晚关闭点。
- 配置切换不需要改代码/镜像；所有调用有超时/重试/熔断/并发/token 限制。
- usage 有 provider/estimated/unknown 三态；unknown 不写 0；R7 无 `budget`/`usage_ledger` 表或写权，R8 是唯一账本/预算 owner。
- 无模型路由、无注册表/别名/管理 API、无自动 fallback；备用端点仅显式配置变更。
- 凭据不出现在 Git/日志/审计/事件/错误；trace/audit 可关联到 `model_call_id`。
- 真实端点 PoC 通过（超时/429/断流/usage 缺失）；失败降级不静默丢 usage。

---

## 13. 迁移、兼容、灰度与回滚

### 13.1 从当前直连迁移

1. 在部署配置新增 `model-access` profile，填外部端点/模型/协议/凭据引用。
2. 启动校验通过后，先在单引擎/灰度环境启用。
3. 删除 `patch.yml` 中公网 `baseURL`/模型写死；保留历史仅作回滚。
4. 删除引擎 Secret 中的旧模型 Key；改由 `credential_ref` 注入。
5. 验证 usage 提交 R8、trace/audit、超时/重试/熔断。
6. 全量切换；保留上一版配置用于回滚。

### 13.2 配置迁移

- 不迁移模型端点注册表/别名表（不存在/取消）。
- 不迁移 `budget` 表（R8 自有）。
- 历史 `model_call` 若有，归档到 R8/审计；不双写。
- `release-manifest.json` 记录配置 hash/版本。

### 13.3 兼容

- 仅支持 `openai_chat`/`anthropic_messages` 两种客户端协议；其他协议需新增枚举，不在本期。
- 端点返回未知字段：忽略但记录一次告警；不改变语义。
- `usage` 字段缺失/格式不符：标 unknown，不猜。
- 旧版模型代理 API 不保留兼容；如外部有调用方，必须迁移到引擎/平台正式 API（非 R7 模型代理）。

### 13.4 灰度

- 灰度单位：引擎实例/环境；不是按请求路由。
- 先 1 个引擎，观察错误率/延迟/usage；再扩大。
- 灰度期间不自动切换端点；两套配置不得同时写同一账本。

### 13.5 回滚

- 回滚到上一版 `model-access` 配置 + 上一版镜像；配置 hash 记录。
- 回滚不恢复公网直连；如必须回公网，需安全审批并记录例外。
- 回滚后 usage 仍提交 R8；不本地补账。
- 数据丢失窗口：本地 spool 未提交的 usage 可能丢；回滚前先 flush/告警。

---

## 14. 决策、依赖、风险、开放项与差距矩阵

### 14.1 决策状态

> 决策号统一为 **D-63～D-66**；`R7/D-28`～`R7/D-31` 仅作历史别名。以下全部为已拍板/已定，无待定项。**R7 不建 `budget`/`usage_ledger`、不写成本；R8 是唯一账本、价格与预算 owner。**

| 编号 | 内容 | 状态 | 说明 |
| --- | --- | --- | --- |
| P-05 | 模型侧不由本项目自建/管理；只配置消费外部端点；取消自建代理、内网模型假设、全局三键、密钥托管、自动路由 | **已拍板** | 本文按此执行 |
| D-13（04 既有） | 旧“内网模型方案” | **已被 P-05 取代** | 不再要求内网模型；端点由外部提供 |
| D-63（R7/D-28） | 旧“平台代理自建/采购” | **已取消** | 不建代理；无采购决策 |
| D-64（R7/D-29） | usage 估算/对账口径 | **已定** | provider/estimated/unknown；R8 对账 |
| D-65（R7/D-30） | 旧“预算粒度/周期” | **已定，移交 R8** | R7 不建 budget；只调 R8 预算接口/lease |
| D-66（R7/D-31） | 旧“同信任域备用端点自动切换” | **已定，禁止自动 fallback** | 备用端点仅显式配置变更 |
| D-18（04 既有） | 开放接口只 REST | 不变 | R7 不新增对外模型 API |
| P-01～P-05 | 组织/审批/记忆/生产门禁/模型侧 | **均已拍板（2026-11-30）** | 本文按已拍板执行；不再有待定项 |

### 14.2 依赖

| 依赖 | 需要什么 | 状态 | 风险 |
| --- | --- | --- | --- |
| 外部模型端点 | URL/model/protocol/凭据/限额/usage 格式 | 待提供 | 不可用/不返回 usage |
| R8 | `usage_ledger/price_book/budget`、`/internal/usage/records` | 设计中 | 账本不可用/对账延迟 |
| R9 | Secret 注入、TLS、NetworkPolicy/allowlist | 设计中 | 凭据/网络配置错误 |
| R1/R2 | org/principal、策略/审计 | 设计中 | 归因/授权缺失 |
| 引擎 | 模型客户端改造 | 未实现 | 兼容/流式/取消 |
| 财务 | 价格/预算口径 | 未定 | 成本不可计价 |

### 14.3 风险

| 风险 | 概率/影响 | 控制 | 回滚 |
| --- | --- | --- | --- |
| 外部端点不可用 | 中/高 | 熔断/超时/明确错误；不自动 fallback | 显式切配置 |
| 端点不返回 usage | 高/中 | estimated/unknown；R8 对账 | 人工补账 |
| 协议不兼容 | 中/高 | 配置声明/启动校验；真实 PoC | 换配置 |
| 凭据泄露 | 低/高 | 引用注入/脱敏/扫描 | 轮换凭据 |
| 配置漂移 | 中/高 | Git 真相/drift 检查 | 重部署 |
| 重试放大故障 | 中/高 | 重试预算/熔断/并发 | 降并发/关重试 |
| R8 不可用 | 中/中 | spool/告警；不双写 | 恢复后补账 |
| 成本未知 | 高/中 | unknown 标记/对账 | 财务确认 |
| 无自动切换导致中断 | 中/高 | 显式配置演练/值班 | 手工切换 |

### 14.4 开放项

| ID | 问题 | 验证 | 阻塞 |
| --- | --- | --- | --- |
| V-R7-01 | 外部端点 URL/model/protocol/凭据引用 | 部署配置/现场 | 是 |
| V-R7-02 | 端点 usage 字段/流式格式 | 真实端点联调 | 是 |
| V-R7-03 | 限流/并发/上下文实际上限 | 压测 | 是 |
| V-R7-04 | tokenizer 与 estimated 口径 | 与 R8 对账 | 是 |
| V-R7-05 | TLS/allowlist/DNS | R9 现场 | 是 |
| V-R7-06 | R8 预算接口/quota lease 契约 | R8 联调 | 否 |
| V-R7-07 | 断流/取消的 usage 行为 | 故障注入 | 是 |
| V-R7-08 | alpha.3 真实端点兼容 | PoC | 是 |

### 14.5 设计与代码差距矩阵

| # | 设计项 | 当前证据 | 状态 | 差距 | 优先级 | Owner |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 外部端点配置 profile | `patch.yml:14` 写死公网 Ark | `未实现` | 配置契约/启动校验/切换 | P0 | 引擎+平台 |
| 2 | 删除平台代理/注册表 | 无实现；旧设计存在 | `已取消` | 不建代理/注册表/管理 API | P0 | 架构 |
| 3 | 超时/重试/熔断 | 依赖默认 | `未实现` | 客户端策略 | P0 | 引擎 |
| 4 | 并发/token 上限 | 无统一实现 | `未实现` | 信号量/窗口/前置拒绝 | P0 | 引擎 |
| 5 | usage 四元组/source | runner 有 raw.usage，未入 R8 | `部分实现` | 归一化/provider/estimated/unknown | P0 | 引擎+平台 |
| 6 | usage 提交 R8 | 无 | `未实现` | 内部接口/幂等/spool | P0 | 平台 |
| 7 | 不写账本/预算 | 旧设计有 | `已取消` | 删除 R7 budget/usage 真相 | P0 | 架构+财务 |
| 8 | 失败降级/错误码 | 直接冒泡 | `未实现` | 降级矩阵/错误码 | P0 | 引擎 |
| 9 | trace/audit 关联 | `traceId=runId`；无模型 span | `未实现` | `model.call` span/审计字段 | P1 | 平台+引擎 |
| 10 | 凭据卫生 | Secret/env；无扫描/脱敏契约 | `部分实现` | 引用/脱敏/禁明文 | P0 | 安全+运维 |
| 11 | 无自动 fallback | 单端点，无切换 | `未实现` | 配置变更流程/测试 | P0 | 架构 |
| 12 | 真实端点 PoC | 公网 Ark | `未实现` | 外部端点联调 | P0 | 测试+运维 |

> 本文为设计文档，未修改代码/部署清单，未安装依赖、未启动服务、未提交/推送。
