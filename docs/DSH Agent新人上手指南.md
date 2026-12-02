# DSH Agent 新人上手指南

> 面向新加入的软件开发工程师。读完你应能回答三件事：我们这套东西在行业里处在哪一格、"垂直闭环"到底闭在哪、四个作用域分别是什么。最后给出代码地图和第一周上手路径。
>
> 口径说明：本文讲**目标态设计**；代码仓目前是"现行态"，部分组件尚未按新设计改完，见文末「现状与红线」。涉及具体数值/脚本以仓库实际为准。

---

## 0. 一句话定位

我们做的不是一个聊天工具，也不是又一个通用 Agent 平台，而是一套**带治理、可问责的 Agent SDK**。核心资产叫"垂直闭环"：底层是**四库**，上面靠**两插件**把"每轮召回注入"和"事后回溯"跑成默认能力。

---

## 1. 先建心智模型：三个概念

理解我们，先理解这三个词，以及它们之间的递进关系。

### 1.1 harness 工程（Agent 的"操作系统"）

harness 是包在模型外面的那层运行时脚手架，把"一次模型调用"变成"能自己跑长任务的 Agent"。它的组成：

- **Agent 循环**：规划 → 行动 → 观察，模型自主决定下一步，而不是人写死流程。
- **上下文与记忆装配**：每轮把该带的历史、记忆、知识拼进请求。
- **工具调度**：工具 schema、调用分发、结果回填。
- **会话与状态**：session、checkpoint，可恢复执行。
- **子代理编排、安全接缝、重试与错误恢复、沙箱接口**。

一句话：**工作流是"人把路径写死"，harness 是"把自主循环交给模型跑"**——这是从"编排"到"自治"的质变。我们的引擎闭包（Cordis）就是 harness 这一层。

### 1.2 AaaS（Agent as a Service）

AaaS = 把 harness **封装成可托管、可分层、可计费的服务产品**。行业代表：OpenAI Agents、AWS Bedrock AgentCore、Microsoft Foundry、Google Vertex。典型分层：运行时 / 工具接入（MCP）/ 身份与治理 / 状态与记忆 / 可观测。

我们在 AaaS 这条赛道上，但要记住一个关键事实：**主流 AaaS 给的是"散件原语"**——memory、RAG、策略引擎各是各的 API，"每轮召回什么、注入依据、事后怎么查得回"仍甩给开发者自己拼。

粗粒度架构（分层托管，但记忆/RAG/策略是彼此独立的散件）：

```mermaid
flowchart TB
  A["交付层：控制台 / API / Chat"] --> B["控制面：身份治理 · 策略 · 可观测 · 计费"]
  B --> C["托管运行时（harness）＋ 工具接入（MCP）"]
  C --> D["状态与记忆：Memory API · RAG · 策略引擎（散件，各自独立）"]
  D --> E["基础设施：模型推理 / 计算 / 存储"]
  D -. "召回与问责：留给你自己拼" .-> C
```

### 1.3 垂直闭环（我们的差异化）

我们在 AaaS 之上再焊一层，把散件收成**默认纪律**：

- **四库**做底座：记忆 / 知识 / 规则 / 参数，统一经 S4 网关出入。
- **两插件**做执行体：记忆插件跑"读进来＋沉下去"，事件接缝插件跑"看得见＋追得回"。
- 结果：召回**当轮必走**、变更**带审批**、每轮**可回溯**。

粗粒度架构（两插件在上跑闭环，四库经网关在下做底座）：

```mermaid
flowchart TB
  subgraph P["两插件 · 执行体"]
    MEM["记忆插件<br/>读进来（召回注入）＋ 沉下去（反思）"]
    SEAM["事件接缝插件<br/>查得回（事件流 · 回放 · 证据）"]
  end
  subgraph B["四库 · 底座"]
    GW["S4 网关<br/>四层作用域 · 成员校验 · 凭据集中 · 审计"]
    LIB["memory / knowledge / rule / param"]
    GW --- LIB
  end
  MEM -- "读 / 写" --> GW
  SEAM -- "采集每轮事件" --> GW
  MEM -. "注入与反思留痕" .-> SEAM
```

### 1.4 把它们串成一条梯子

```
提示词工程 → 工作流工程 → harness 工程 → AaaS → 垂直闭环
 (会不会做)  (能不能串)   (能不能自治)  (能不能托管) (敢不敢上线、查不查得回)
```

前三级是**能力**演进，第四级是**交付形态**演进，第五级是**治理与可问责**演进。我们站在第五级——这就是你要向别人讲清楚的位置。

---

## 2. 重点：四个作用域是什么

这是全系统最该先记牢的概念。四库里的每一条资源，都挂在一个**作用域（scope）**上，决定"它属于谁、谁能看、谁能改、和别的层冲突时听谁的"。

代码事实见 [packages/platform-core/src/fourlib/fourlib.types.ts](../packages/platform-core/src/fourlib/fourlib.types.ts)：`SCOPES = ['platform','assistant','user','project']`，优先级 `SCOPE_PRIORITY = ['user','assistant','project','platform']`。

### 2.1 四层各是什么

| 作用域 | 含义 | scopeId | 典型内容 | 谁能写 |
|---|---|---|---|---|
| **user** | 单个用户的个人数据 | userId | 偏好、事实、决策、临时结论 | 反思阶段**自动抽取（仅此层）**；本人可删（墓碑＋审计） |
| **assistant** | 某个工作台 / 助手级 | assistantId | 该助手的规则、参数、共享认知 | 工作台作者配置 / 提案审批；模型不能自动写 |
| **project** | 项目级共享 | projectId | 项目知识沉淀、项目规则 | 用户显式「沉淀到项目」＋ org_operator 审批 |
| **platform** | 全局兜底层 | **null** | 平台级知识 / 规则 / 参数、平台经验库 | superadmin 录入 / 审批 |

### 2.2 三条必须记住的规则

1. **优先级**：`user > assistant > project > platform`。同一个 key 在多层都有时，**生效值取最高优先级层**（代码里的 `MergedEntry.active`）。
2. **冲突不静默覆盖**：跨层 value 不一致时，**双方保留并标 `conflict`**（`ConflictStatus`），不是悄悄用高优先级覆盖低优先级。
3. **自动写入边界 = 作用域边界**：模型 / 反思链路**只能自动写 user 层**。assistant / project / platform 三层的任何落库，都必须经人工审批或管理员配置——**不存在模型自动跨层写入的通路**。这是安全红线，不是建议。

### 2.3 一个常见误区：没有 tenant 层

**四层就是四层，没有第五层 tenant。** "tenant"是门户上游 LibreChat 的多租户机制，和四库作用域不是一回事，别串。未来若要加组织层，是在 project 与 platform 之间预留 org 扩展位，四库本体不动。

### 2.4 走一个具体例子

用户 u1 在助手 a1、项目 p1 里问"汇报风格"：

- 召回按四层**全查**，拿到候选后按优先级合并。
- 若 user 层有"蓝底白字黄突出"、platform 层默认"黑底白字"——**生效取 user 层**。
- 若两层都显式定义且值不同 → 标 `conflict`，双方都保留可见，生效仍是 user 层。
- 成员校验在**网关**做：u1 能不能看到 a1 / p1 的条目，由 `org_membership`（组织成员唯一真相源）判定，越权直接拒绝并留审计。

---

## 3. 四库与两插件：闭环怎么跑起来

### 3.1 四库（底座）

| 库 | 定位 | 主要写入者 | 治理形态 |
|---|---|---|---|
| memory 记忆库 | 个人体验数据 | 反思自动抽取（仅 user 层） | 反馈无用→衰减不删；主动删除走 P-03 口径 |
| knowledge 知识库 | 项目 / 平台共享结论 | 用户显式沉淀（project）/ superadmin（platform） | 入库即未核验→事后审批 |
| rule 规则库 | 准绳性规则 | 模型 / 工作台**只提案** | 管理员审批后发布 |
| param 参数库 | 配置项 | 按角色直接配置 | schema 校验＋配置审计，无提案状态机 |

四库统一经 **S4 网关**出入，模型和用户都不直连；真实凭据只留平台，经 MCPHub 出站代访上游。

### 3.2 两插件（执行体）

- **记忆插件 `dsh-plugin-agent-memory`**：跑读路径＋写路径。prestep 四路召回注入（**计入首 token，≤2500ms 硬预算**，每条带五段溯源）；轮后反思写回（committed / queued / dead 三态）。
- **事件接缝插件 `dsh-plugin-event-seam`**：跑查路径。把原生事件收敛成统一事件流、投影成可视化、支持按轮回放，让"本轮注入了什么、依据是什么、能追到哪个 session+turn"全部可查。

### 3.3 一圈闭环

```
读进来（prestep 召回注入）→ 模型回答 → 沉下去（轮后反思/治理）
        ↑                                          ↓
   下一轮排序 ←—— 反馈衰减 ←—— 查得回（证据链/两处审计/侧栏）
```

---

## 4. 代码地图：去哪看

monorepo（pnpm workspace），当前 8 个包：

| 包 | 职责 | 先看这里 |
|---|---|---|
| `platform-core` | L2 平台编排：会话、审计、四库、MCP 令牌 | `src/fourlib/fourlib.types.ts`（作用域/合并）、`src/fourlib/ownership.ts`（归属校验） |
| `engine-bridge` | L3 引擎桥接、事件存储 | `src/events/store.ts`（内存事件存储/回放） |
| `dsh-plugin-agent-memory` | 记忆插件（召回＋反思） | 配合 [docs/agent-memory-plugin.md](agent-memory-plugin.md) |
| `dsh-plugin-event-seam` | 事件接缝插件 | `src/adapter.js` |
| `shared` | 跨包契约：canonical 事件、AG-UI 投影 | `src/index.ts` |
| `scheduler` | 调度（注意：暖池已取消，见 §6） | — |
| `desktop` | L1 桌面壳 | — |
| `portal` | 门户（LibreChat fork，独立 git 仓，非 workspace 成员） | — |

关键文档：

- 四库端点契约（冻结 v1）：[docs/fourlib-endpoint-contract.md](fourlib-endpoint-contract.md)
- 记忆插件机制：[docs/agent-memory-plugin.md](agent-memory-plugin.md)
- 本地 vs 内网边界：[docs/local-vs-intranet-scope.md](local-vs-intranet-scope.md)
- 设计基线（权威）：`_snapshot-20261130/01-设计文档-当前版/DSH Agent-设计基线-v1.md` §6

---

## 5. 三条硬约束（动手前必须背下来）

1. **引擎不认识用户**：身份绑 Pod 令牌（L2 启动时发、绑 uid），插件 / 模型参数冒充不了身份。
2. **引擎无状态**：状态、记忆、身份都在平台侧收口，引擎本身留不住。
3. **执行与会话按 uid 隔离**：跨用户访问直接拒绝并留审计（`cross.user.denied`）。

这三条是"为什么治理必须做成闭环"的根——引擎留不住身份和记忆，就**必须**有平台级闭环来承载。

---

## 6. 现状与红线（别被旧文档误导）

- **代码是现行态，不是目标态**：NATS/JetStream 会话持久化、X1/X2、出站 WS 等目标态组件仓内尚无实现证据，属待开工项。
- **暖池已取消**：设计已定案改为"一用户一 Pod"（BL-C01）；`scheduler/warmpool-deployment.yaml` 等是待清理残留，别照着写新功能。
- **P-05 已取消**：自建模型网关、三键、KMS/Vault、插件 Ed25519 签名均取消；外部模型端点按部署配置直连。插件完整性基线改为 artifact_hash/release_digest＋SBOM＋准入＋审批＋只读层。
- **成员校验真相源**：`org_membership`（平台 PG）是唯一运行时真相源（P-01）。
- **记忆删除口径（P-03）**：标"无用"只衰减不删；主动删除时 user 层本人可删（墓碑＋审计），其他层走管理员 / 审批，导出走 memory_export 审批。
- **校验门禁**：`dsh-plugin-agent-memory` 仍在收口，可能阻断 `pnpm -r` 全仓校验；先按包分别 build/test，别一上来跑全仓递归。

---

## 7. 第一周上手路径

1. **建心智模型**：读本文 §1–§3，能口头讲清"梯子五级"和"四作用域三规则"。
2. **读契约**：`fourlib.types.ts` + `fourlib-endpoint-contract.md`，搞懂 scope / 合并 / 冲突。
3. **跑起来**：`pnpm install`；按包 `pnpm --filter <pkg> build` / `test`（具体脚本以各包 package.json 为准）。
4. **跟一条链路**：从 prestep 召回 → 注入 → 轮后反思 → 事件回放，在代码里走一遍闭环。
5. **领第一个任务**：找负责人要一个"能端到端跑通的最小切片"，别接横切三层的活。

有拿不准的口径，先查设计基线和决策台账，再问负责人——**别凭旧文档或记忆里的过时结论动手**。