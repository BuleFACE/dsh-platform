# B32 v2.7 设计：REST 全周期管理与使用（存储按基线）

| 项 | 内容 |
|---|---|
| 版本 | **v2.7**（v2.5 包名定案 + v2.6 过渡期四面定齐 + v2.7 回写 B33-C07 结论；v2.6 当时漏改本行元数据，本次一并订正） |
| 日期 | 2026-12-09 |
| 状态 | 待评审确认、范围未批准。不开分支、不建 issue、不动代码 |
| 与 v1 的关系 | 取代《B32-拆解草案.md》v1 方案 A 的主范围；v1 中的债务项按第五节处理 |
| 与 v2 的关系 | 只做增量修订，未重写正文；逐条处置见文末《修订说明 v2.1》 |
| 与 v2.1 的关系 | 只做增量修订，未重写正文；改的四处与 BD11–BD17 的处置见文末《修订说明 v2.2》 |
| 与 v2.2 的关系 | 只做增量修订；分发方式 A→C-1、三包依赖（BD18）、BD19 见文末《修订说明 v2.3》 |
| 与 v2.3 的关系 | 只做增量修订；序号映射、写手归属、连接回收见文末《修订说明 v2.4》 |
| 与 v2.4 的关系 | 只做增量修订；后端包名按 C-1/BD19 实证定案为带 scope 全名，见文末《修订说明 v2.5》 |
| 与 v2.5 的关系 | 只做增量修订；过渡期四面定齐（BD33/BD34/BD35/BD36）与双层信封兼容承诺，见文末《修订说明 v2.6》 |
| 与 v2.6 的关系 | 只做增量修订；把《B33-C07-群聊在场智能体接入-问答记录》v1.0 已拍板的十一条结论回写进正文，逐处标注 C07 条目编号，见文末《修订说明 v2.7》 |
| 评审依据 | 《B32-全周期REST-设计-v2-评审意见.md》：2 项阻断（B1、B2）、4 项重要问题（M1–M4）、5 条建议（S1–S5）；《B32-开工门实证方案》§7 的 BD11–BD17；G-1 实测（《B32-G1-回执》）；G-3 实测（《B32-G3-回执》） |
| 依据 | 《设计基线-v1.md》BL-D01、BL-D13、BL-B01、BL-B03、BL-B12、BL-B14；《概要与详细设计说明书-v1.9.md》§1.1.2、§9.2、§9.9.5 |

## 一、目标与范围

1. 目标：仅通过 REST 完成智能体的全周期管理与使用，包括引导建首个组织与首个智能体、签发凭据、发布预设、配置插件与 MCP 连接、建会话、多轮对话、取消、回放、跨 Pod 续接、删除。组织除引导外的新建、查询、修改、删除不在本批（见 3.5 组织口径与 B33-C06）。
2. 存储：按基线执行。`DSH_HOME` 与 `/workspace` 均为 emptyDir，会话事件存 NATS JetStream，工作区真相源为 Gitea。本批不新增任何持久卷。
3. 插件：本批只支持配置运行时层已有的插件，不支持运行期安装新包。
4. 调用方式：REST 同步直连引擎桥，不经事件总线触发智能体（见 3.7）。

## 二、现状与问题

| 序号 | 现状（已核对代码或回执） | 后果 |
|---|---|---|
| 1 | 引擎桥 `POST /v1/sessions` 只解析 `sessionId`、`cwd`、`env`、`agentPreset`，HTTP 层不解析 `resume`（runner 层 `OpenSessionRequest.resume` 字段已在位，仅未透传）；续接逻辑只在桥内部 `resumeSdkSession` 中使用 | 公开 REST 无法声明续接 |
| 2 | 引擎桥的 NATS 事件存储（流 `DSH_SESSIONS`、主题 `dsh.session.<会话id>.event`、KV `dsh_session_headers`）只服务桥的事件回放；基线要求的引擎会话持久化后端 `dsh-session-persistence-nats` 尚未交付 | 引擎会话文件仍落在 emptyDir，Pod 重建后不能续接 |
| 3 | `dsh23` 现网 2026-12-07 实测：`/v1/agents`、`/v1/presets`、`/v1/auth/token` 返回 403，凭据表与预设表均为 0 行 | 纯 REST 无法完成冷启动 |
| 4 | REST 没有“签发第一把凭据”的端点；仓储层已有签发、吊销、状态迁移方法，未暴露为接口 | 冷启动拿不到第一个服务令牌 |
| 5 | 智能体接口只有注册、列表、详情；预设接口没有删除、归档 | 生命周期不闭环 |
| 6 | 插件、MCP 连接没有登记与修改接口；MCP 目前只经会话绑定下发 | 无法通过 REST 配置 |

## 三、设计正文

### 3.1 总体结构

```text
调用方（curl / SDK / CLI）
   │ REST
   ▼
控制面（platform-core）：组织（仅引导一次）/ 智能体 / 凭据 / 预设 / 插件 / MCP 连接 / 会话登记
   │ 配置写入 Gitea 配置仓；预设解析结果下发引擎桥
   ▼
数据面（engine-bridge）：建会话 / 发 turn / 取消 / 事件回放 / 续接
   │
   ▼
引擎进程：基座进程 + 会话持久化后端（写 NATS JetStream）
```

三层职责单一：控制面管理资源定义，数据面执行一次会话，事件总线只负责会话事件的持久化与回放。

**驱动形态与对外门面（C07-A1/A2 回写，v2.7）**：数据面到引擎的**现行主通道**是 SDK 常驻宿主 `sdk-app`，不是「每 turn spawn 一次 headless」——桥的入口只在 `mode==='sdk-host'` 时装载 `SdkHost`（`packages/engine-bridge/src/main.ts:39`），默认即此，仅显式 `DSH_LEGACY_HEADLESS=1` 才切 legacy-headless（`config.ts:237`）；宿主 argv 为 `--profile <DSH_SDK_PROFILE，缺省 sdk> --patch …`，profile 的 bundles 固定为 `@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-sdk-app`（`sdk-host.ts:193/448`）。对外门面当前是 `POST /v1/chat/completions`（带同一 `sessionId` 即复用同一会话）与 C7 读面 `GET /v1/sessions/:sid/agui/*`；3.5 的全周期 REST 端点是 I15 的交付物，**I15 未开工前调用方不得直连桥内部 `/v1/sessions`（需内部令牌、属内网接口）**。房间×智能体绑定不需要平台支持：由调用方用稳定派生值当 `sessionId` 并持久化即可。

### 3.2 存储定案（按基线）

| 数据 | 落点 | 说明 |
|---|---|---|
| 会话事件 | JetStream 流 `DSH_SESSIONS` | 主题 `dsh.session.<会话id>.event`，每条事件一条消息，业务序号连续 |
| 会话头与写者租约 | KV `dsh_session_headers` | 键为会话 id，单写者，租约过期后可接管 |
| 引擎执行目录 | `DSH_HOME` emptyDir | 只放可重建副本，Pod 重建即清空 |
| 工作区 | `/workspace` emptyDir | 真相源为 Gitea，续接时重新检出 |
| 会话登记 | platform-core 现有会话归属表 | 只存标识、归属、预设版本、状态、首序号、末序号，不存正文 |

容量口径按基线写：`DSH_SESSIONS` 的 `max_bytes` 20GB、`max_age` 365 天。现场实测与基线不一致（`max_bytes=268435456` 即 256 MiB、`max_age=0`、`storage=file`，满额按 `discard=old` 丢最旧消息），登记为「现场偏差 BD-容量」（见台账 §8 BD11）。现网改流不在本批，列入《B32-报批单》的单列项，可延后但续接验收前必须解决；在限值落地前，续接一律先做「首条 seq 与登记首序号一致」校验（见 3.4.5）。

### 3.3 会话持久化后端

1. 新增包 `packages/session-persistence-nats`（目录名），`package.json` 的 `name` 为 **`@deepseek-ai/dsh-session-persistence-nats`**（带 scope 全名；目录名 `packages/session-persistence-nats/` 不变），实现引擎内置的会话持久化接口：`create`、`open`、`flush`、`stat`、`list`。
2. 会话级句柄实现 4 个方法 `read`、`append`、`flush`、`close`，以及 4 个只读属性 `id`、`header`、`inheritedEventCount`、`access`（属性名照抄说明书 §9.2.11）。
3. 四条约定必须满足：事件序号从 0 起连续且不改写；只有 `flush` 是持久屏障；同一会话在同一后端实例内只允许一个写者；`append`、`flush` 完成后发起的读必须看到此前全部事件。
4. 传输层：后端包**自带 `nats` 客户端及其传递依赖**，按 `NATS_URL` 直连；**不跨进程复用引擎桥的传输实现**（运行时层 `$R/node_modules` 下没有 `nats` 客户端，引擎与引擎桥是两个进程、两套依赖树，桥的连接对象传不过进程边界）。依赖必须是三包：`nats@2.29.3` → `nkeys.js@1.1.0` → `tweetnacl@1.0.3`；实测只投 `nats` 一包时 `import('nats')` 直接 `MODULE_NOT_FOUND: nkeys.js`，补齐两包后才 `connect=function`（BD18）。三包均为纯 JS、无原生编译。KV 比较并交换、租约、消息去重由本包实现，语义遵守 3.3.3 的四条约定。
5. 分发方式（**C-1：profile 侧投放 + 扩物化**，按 G-1 实测改定）：包体连同 `node_modules/{nats,nkeys.js,tweetnacl}` 三包**整目录**投放到 `<DSH_HOME>/profiles/<profile>/node_modules/@deepseek-ai/dsh-session-persistence-nats/`，profile 行仍以**带 scope 的包全名** `@deepseek-ai/dsh-session-persistence-nats` 引用（行解析从 profile 目录起查找，命中 profile 侧副本；包 `name` 必须与该全名一致，引擎 loader 按包 `name` 对齐）。**放弃 A 路径**（投放进运行时层 `$R/node_modules`）：实测包在 Pod 内可见、运行时层是扁平实体目录、宿主侧按名可解析、`--dump-config` 也正确，但引擎加载时报 `Cannot find package '@deepseek-ai/dsh-session-persistence-nats'`，5 个依赖 `sessionPersistence` 的条目全部 pending、`apply` 未被调用（BD19，见《B32-G1-回执》§三/§四）。
6. profile 物化扩展：`<DSH_HOME>` 是 emptyDir，profile 侧投放必须在 Pod 重建后重放，因此把 profile 物化的拉取清单从当前三文件扩到包含上述三包（`node_modules` 子目录），实现落 I08（`deploy/k8s/dsh23/`）；门阶段用手工投放验证，不提前改清单。若最终判定必须把包固化进运行时镜像，才触 R1，先报批。
7. **序号映射与写手归属（v2.4 新增，按 G-3 实测）**：
   - 现网 `DSH_SESSIONS` 的消息体是 `{eventId,sessionId,runId,turnId,type,occurredAt,…}`，**没有 `seq` 字段**；会话内序号只能由 NATS stream sequence 推导，或由 KV header 的 `eventCount` 锚定。后端必须按此实现：`append` 的 `Nats-Msg-Id` 用 `<sessionId>:<eventId>`（不用不存在的 `ev.seq`），`read` 按 `dsh.session.<sid>.event` 过滤后以 **stream seq 升序**切段，返回给引擎前再映射为 0 起连续偏移；首条偏移与 header 登记的首序号不一致时返回 `SESSION_EVENTS_TRIMMED`（BD20）。
   - 引擎 turn 内**不向持久化后端追加事件**：headless one-shot 只调 `create`/`close`，`append` 仅发生在 agent setup/resume 的 `appendUnstoredSuffix`（实测 trace 无 append）。现行事件写手是 engine-bridge 的 nats-transport，因此 **I07 必须同时承担 append**（订阅会话事件→`handle.append`），否则事件只进流、不进持久化契约（BD21）。改引擎侧写入点触 R1，须另报。
   - **形态标注（C07-A1，v2.7）**：上一句的实测取自 legacy headless 一次性进程；现行 sdk-app 常驻宿主下「turn 内不 append」未单独复跑取证，因此该条**只按「实测形态」记账，不外推为 sdk-app 已验证**。append 归属不因此改变——仍由 I07 承担。
   - 后端在 dispose 时必须 drain/close NATS 连接，否则一次性进程会挂到超时（BD22）。

### 3.4 恢复与续接

1. Pod 重建后，引擎打开会话时由后端按主题读取该会话全部事件，校验序号连续后交给引擎，不依赖本地文件。
2. 序号有缺口的会话进入损坏分支，接口返回明确错误码，不自动跳过。
3. 续接时工作区从 Gitea 重新检出到 `/workspace/<会话id>`。
4. 事件展示只保留进程内缓存，重建后从事件流重建。
5. 续接前置校验：该会话首条事件的 seq 必须与会话登记的首序号一致；不一致即说明前缀事件已被流上限裁掉，返回固定错误码 `SESSION_EVENTS_TRIMMED` 并拒绝续接，不进入半截回放。此校验在容量限值按基线落地前是硬要求（见 3.2 偏差与 I08 判据）。
6. **resume 不可省（C07-B1，v2.7）**：C7 是持久化真相，但引擎内存才是运行态真相；C7 回放只解决「前端看得见历史」，**不解决「引擎能接着跑」**。Pod 重启后必须 `session/resume` 把事件读回重建，前提两条：后端包已投到 profile（3.3.5）、header 的事件数与首条序号对得上；对不上按第 5 条返回 `SESSION_EVENTS_TRIMMED`。这是**合法失败分支**，调用方必须接受（写满裁旧后老会话就是续不上），不得当作可无限重试的临时错误，也不得靠猜测补造前缀事件。
   - 口径待核（v2.7 登记，不改任何一侧）：C07-B1 记流为 **8 GiB**、`max_age=0`、`discard=old`；本设计 3.2 与风险 4 记现场实测为 `max_bytes=268435456`（256 MiB）、`max_age=0`、`storage=file`。两个容量数字不能同时成立，须在 I08 前以现场 `nats stream info` 输出为准复核；在复核前引用容量一律写明出处（C07 或现场实测），不得混用。

### 3.5 控制面接口

| 资源 | 端点 | 说明 |
|---|---|---|
| 引导 | `POST /v1/bootstrap` | 建首个智能体与首把凭据；组织已存在则**复用**既有组织行（不新建、不撞唯一约束），仅在组织缺失时才创建；引导令牌来自部署侧 Secret，仅允许在智能体表为空时使用一次 |
| 智能体 | `POST`、`GET /v1/agents`，`GET`、`PATCH`、`DELETE /v1/agents/:id` | `PATCH` 支持状态 active、suspended、retired；`DELETE` 为软删除 |
| 凭据 | `POST`、`GET /v1/agents/:id/credentials`，`DELETE /v1/agents/:id/credentials/:cid` | 密钥只在创建响应中返回一次 |
| 预设 | `POST`、`GET /v1/presets`，`GET`、`PUT`、`DELETE /v1/presets/:id`，`POST .../publish`，`POST .../archive` | `PUT` 只改草稿；发布后版本不可变 |
| 插件 | `POST`、`GET /v1/plugins`，`GET`、`PATCH`、`DELETE /v1/plugins/:id`，`POST .../verify` | 只允许运行时层已有的包 |
| MCP 连接 | `POST`、`GET /v1/mcp/servers`，`GET`、`PATCH`、`DELETE /v1/mcp/servers/:id`，`POST .../test` | 支持标准输入输出、HTTP 两种传输方式 |
| 会话 | `POST`、`GET /v1/sessions`，`GET`、`DELETE /v1/sessions/:id`，`POST .../turns`，`POST .../cancel`，`GET .../events`，`POST .../resume` | 补列表、详情、续接 |

组织口径：本批 `POST /v1/bootstrap` 是唯一的组织写入口，组织只建一次；组织的建、查、改、删（含成员、配额的独立维护）不在本批，登记为 B33-C06。现有 `GET|PUT /v1/orgs/:orgId/config` 保持不变，不属本批改造范围。

bootstrap 的组织语义（按现场实况写死）：先按单组织约束查 `org_config`；**有行则复用其组织标识，只建智能体与凭据**；无行才创建组织。现网 `org_config` 已有 1 行，因此 `dsh23` 上首跑走的是复用路径，验收「建首个组织」在空库栈上验、在现有栈上验复用不撞唯一约束。

约定：

1. 凭据密钥只在创建时返回一次，之后不可查询。
2. MCP 密钥只接受密钥引用，不接受明文；响应与日志脱敏。
3. 生命周期写操作全部写入审计。
4. 权限词：现有 8 个不变，新增 `session:rw`、`plugin:rw`、`mcp:rw` 三个，词表以 identity 模块现有定义为准；两处词表常量（`auth.controller.ts`、`agents.controller.ts`）及其铁律/漂移测试须同批更新，见 I09。
5. **密级→引擎权限三档映射（C07-B3 回写，v2.7）**：`permissionMode` 只认引擎进程里已注册的 permission preset，`0.2.3-alpha.3` 只有三档（`docs/engine-image-v1.md:131/138`），传未注册值直接抛 `TypeError`；**不新增 preset**。第 4 条的 8+3 权限词是 API scope，与这三档不是同一层，不得互相替代。映射表见下。

**密级 → `permissionMode` 映射（C07-B3）**

| 场景 | `permissionMode` | 口径 |
|---|---|---|
| 群聊旁观、只读问答（默认） | `read-only` | 只读工具与只读 MCP 放行；写类工具 fail-closed |
| 需要在工作区产出或改文件 | `workspace-write` | 仅限显式授权的会话；工作区仍是 `/workspace` emptyDir（3.2） |
| `danger-full-access` | **不向群聊场景下发** | 关闭审批；仅限运维排障在非群聊会话内一次性使用，且必须审计留痕 |

映射由平台侧配置落地，落点是 profile 的 `sandbox-policy` 与 `DSH_PERMISSION_MODE`。引擎在**未传值**时的默认是 `workspace-write`，平台侧**不复用该默认**：群聊一律显式下发 `read-only`，避免「忘记传值即获得写权限」。

### 3.6 插件与 MCP 配置

1. 插件登记时记录包名、版本、校验值。引擎桥启动时扫描运行时层并提供只读的可用清单，控制面据此把插件标记为“可用”或“未内置”；“未内置”的插件不能加入预设。
2. MCP 连接测试执行初始化、工具列表两步。
3. 预设清单只保存引用：插件引用、MCP 引用、工具白名单、模型与提示词，不保存实现与密钥明文。
4. 预设发布后版本不可变，修改产生新版本；已有会话固定使用创建时的版本。
5. **上下文注入没有旁路（C07-B4 回写，v2.7）**：sdk-app 的方法表只有 `initialize`、`session/prompt`、`session/query`、`session/resume`、`session/wait`、`session/working-directory/get|set`、`shutdown`，没有注入通道，`session/prompt` 就是一条真实 user 消息。因此群聊旁听摘要只允许两条路：① 以 MCP 工具 `room.context.get` 的**工具结果**进入历史（推荐：不伪装成用户发言，可被审计区分）；② 放进预设 system 段的静态部分。**禁止**用伪造 user 消息实现注入。

### 3.7 调用方式

1. REST 调用保持同步直连引擎桥，支持流式返回。
2. “REST 只写事件、由 agent worker 消费”的异步命令总线不在本批范围，已登记为 B33 候选项。
3. 定时与组织事件唤醒管家的既有链路不变。
4. **方法表与时序以 `docs/engine-api-contract.md` §4 为准（C07-A1 回写，v2.7）**：该契约已按 sdk-app 常驻宿主重写、headless 降为 legacy 形态（`docs/reviews/B33-C07-回写-回执.md`，编号 B33-C07-R1 已落地，本版不复改）。本设计正文此后再不以「每 turn spawn 一次 headless」作为对接口径；新增对接一律按契约 §4.0。
5. **引擎版本锁定（C07-C1，v2.7）**：运行时镜像构建参数固定 `0.2.3-alpha.3`（`deploy/docker/dsh-runtime.Dockerfile` 的 `ARG DSH_VERSION`），lockfile 全量同版本。alpha 可作生产依赖的前提就是镜像固定；不跟滚动，按批次窗口升级（每批一次），每次升级先复核「既有结论影响清单」12 条。

### 3.8 预设渲染

1. 沿用现有两条链路：启动前从 Gitea 物化配置；平台解析预设后下发进程级补丁。
2. 本批只做增量：插件引用、MCP 引用进入补丁渲染；渲染失败时该预设不得发布（发布门）。渲染与发布门按 4.2 的 I14a、I14b 分别落地。
3. 一个常驻基座进程服务一个预设版本与一个模型路由的组合（C07-C2 补口径，v2.7）：池键＝profile × 模型路由 × 预设；`initialize` 只握手一次并绑定 provider 与 model，因此一进程一条路由、一进程一预设。进程内多会话复用是设计要求（`sdk-host.ts:16`）。回收在**桥内 SDK 进程池**完成，与 scheduler 无关（dsh23 是单 bridge 静态直连、`replicas=1`，无 scheduler、无暖池，C07-A3）：引用归零后空闲 5 分钟摘除（缺省 `300000ms`，`sdk-host.ts:83`）、池上限 **16**、心跳 120 秒无活动判失活并强杀、连续崩溃 3 次标记 `unavailable`；被回收后需 resume 成功才能续上（3.4.6）。池上限 16 是硬容量约束，房间数 × 智能体数须在开工前按此核算。
4. 不在运行期执行依赖安装。
5. **patch 必须由平台下发（C07-B5 回写，v2.7）**：patch 只能由平台渲染后经 `--patch` 有序叠加（`sdk-host.ts:35/448`），预设也进入池键；SDK 协议没有 preset 通道，传 `agentPreset` 会被**静默忽略**。**取消「自带 profile patch」方案**：既撞「插件只经平台改」，也动 runtime 镜像、撞 R1 的改动权。system prompt 与工具白名单登记为平台预设字段，由 I11/I14a 渲染；I14a 未开工前，调用方不得自带 patch 进入池。
6. 宿主输出契约（C07-C3）：桥侧 stdout 只按行交给协议解析，stderr 才是日志出口（`sdk-host.ts:19/99`）。宿主及其拉起的任何子进程里出现 `console.log` 即污染协议流，**不是可配置项**；日志一律走 stderr 或文件（见风险 10）。

## 四、实施波次与验收

### 4.1 开工前置实证（派单前在测试机手工完成）

派单前先完成三项实证；实证不通过则先改设计，不派单：

1. 自建会话持久化后端能被引擎配置加载并注册。
2. 会话事件能写入 JetStream 并按会话读回。
3. 清空引擎执行目录后，同一会话可以续接并读出历史事件。

三条门的具体命令、预期、失败判定与失败后转哪一步设计，见《B32-开工门实证方案》（G-1/G-2/G-3）。门动作会写测试机（宿主 runtime 目录投放、建门用流与 KV、清 `DSH_HOME` 并重启引擎桥），统一在《B32-报批单》里一次性授权，不逐次申请。

### 4.2 任务清单

| 编号 | 任务 | 判据 | 落点 | 依赖 |
|---|---|---|---|---|
| B32-I01 | 基线措辞回改（D1） | §9.9.5 改为“工作区本体不在 home emptyDir 内”，只改该处并加版本注记；§8.5.2、§13.1.1 两处同类措辞在本任务回执中列为待对齐项，不在本任务改动范围 | `docs/baseline/概要与详细设计说明书-v1.9.md` | — |
| B32-I02 | 运行期依赖守卫（D12） | 脚本扫描裸模块引用，不在运行依赖内即失败；把 `yaml` 挪回开发依赖时该步必须失败；接入 CI | `scripts/ci/check-runtime-deps.mjs`、`.github/workflows/ci.yml` | — |
| B32-I03 | 属主容错决断（D13） | 只出设计，二选一，写影响面、迁移动作、不选另一条的理由 | `docs/reviews/B32-D13-属主容错决断.md` | — |
| B32-I04 | 后端包骨架与接口契约 | 包可构建；`package.json` 的 `dependencies` 含 `nats`（随包投放，`rsync -a` 整目录）；接口契约测试覆盖服务级 5 个方法（`create`、`open`、`flush`、`stat`、`list`）、会话级 4 个方法（`read`、`append`、`flush`、`close`）与 4 个只读属性（`id`、`header`、`inheritedEventCount`、`access`）；契约断言**复用 seam 包随附 `storage-contract` 的六个断言函数**（`assertStoredId`、`assertVersion`、`validateStoredEvents`、`materializeCreateHeader`、`materializeAppendBatch`、`assertContiguous`），不自写同名断言；**另按 3.3 第 7 条实现序号映射**（msgID=`<sid>:<eventId>`、读按 stream seq、首条偏移校验）并补一条映射断言；dispose 时 drain 连接 | `packages/session-persistence-nats/` 下的 `package.json`、`src/index.ts`、`src/types.ts`、`test/contract.test.ts` | 4.1 实证 |
| B32-I05 | 写路径 | `create`、`append`、`flush` 通过；重复事件标识不产生重复序号 | `src/write-store.ts`、`test/write-store.test.ts` | I04 |
| B32-I06 | 读路径与恢复 | `open`、`read`、`stat`、`list` 通过；租约过期后可接管；序号缺口进入损坏分支 | `src/read-store.ts`、`test/read-store.test.ts` | I04 |
| B32-I07 | REST 续接透出 + 事件 append 写手（仅引擎桥） | `POST /v1/sessions` 接受 `resume`，返回恢复后的会话与序号；只改 HTTP 层解析与透传，续接语义沿用内部 `resumeSdkSession`；**并承担持久化 append**（按 3.3 第 7 条：订阅会话事件→`handle.append`，msgID 用 `<sid>:<eventId>`），单测覆盖"事件进流后同一会话 `open().read()` 可见" | `packages/engine-bridge/src/http-server.ts`、新增 `packages/engine-bridge/src/session-event-appender.ts` 及各自测试文件 | I05、I06 |
| B32-I08 | 现网接线与跨 Pod 验证 | 引擎桥 Pod 删除重建后，同一会话续接成功，历史事件序号连续；续接前校验该会话首条 seq 与登记首序号一致（不一致即 `SESSION_EVENTS_TRIMMED`，不算通过） | `deploy/k8s/dsh23/`、`docs/reviews/B32-I08-跨Pod续聊回执.md` | I07 |
| B32-I09 | 引导接口与权限词 | 空库下纯 REST 取得首个服务令牌；第二次调用返回 409；新增三个权限词生效，且新增后现有 8 词的校验与测试全部通过 | `packages/platform-core/src/bootstrap/`、`packages/platform-core/src/identity/auth.controller.ts`、`packages/platform-core/src/identity/agents.controller.ts` 及其对应测试文件 | — |
| B32-I10a | 智能体生命周期 | 状态迁移只允许合法路径（active、suspended、retired）；`PATCH` 与软删除可用；已退役智能体不再被写入 | `packages/platform-core/src/identity/agents.controller.ts`、`packages/platform-core/src/identity/identity.repository.ts`（`setAgentStatus`） | I09 |
| B32-I10b | 凭据签发、列表与吊销 | 凭据密钥只返回一次且事后不可查询；吊销后令牌立即失效 | `packages/platform-core/src/identity/credentials.controller.ts`（新增文件，只调用仓储已有 `issueCredential`、`revokeCredential`，不改仓储） | I09 |
| B32-I11 | 预设版本不可变 | 发布后修改产生新版本；删除、归档可用 | `packages/platform-core/src/org/preset.controller.ts`、`preset.repository.ts` | I09 |
| B32-I12 | 插件登记 | 未内置的插件不能加入预设；`verify` 校验版本与校验值 | `packages/platform-core/src/plugin/`、`packages/engine-bridge/src/runtime-catalog.ts` | I10a、I10b |
| B32-I13 | MCP 连接登记 | 两种传输方式均可登记；明文密钥被拒绝；测试返回工具列表 | `packages/platform-core/src/mcp/registry/` | I10a、I10b |
| B32-I14a | 预设渲染增量 | 插件引用、MCP 引用进入补丁渲染；发布的预设可被会话使用，插件与 MCP 工具可用 | `packages/platform-core/src/preset-materialize/` | I11、I12、I13 |
| B32-I14b | 发布门 | 渲染失败时预设不能发布，返回明确错误码；发布成功后清单固化 | `packages/platform-core/src/org/preset-manifest.ts` | I14a |
| B32-I15 | 会话登记与平台侧会话接口 | 会话列表、详情、删除、`POST /v1/sessions/:id/resume` 可用；已停用或已退役的智能体不能续接 | `packages/platform-core/src/session/session.controller.ts`、`session.service.ts`、`session-binding.ts` 及新增迁移文件 | I08、I10a、I10b、I11 |
| B32-I16 | 全链测试 | 引导到删除一条链路跑通 | `packages/platform-core/test/e2e/rest-lifecycle.e2e.test.ts` | I14b、I15 |
| B32-I17 | 回执、台账、操作手册 | 证据分 A、B、C 三档，未验证项单列；核查 `deploy/` 下清单无新增 PVC/PV，证据附清单差异 | `docs/reviews/B32-*.md`、`docs/issues/B32.md`、`B32.json` | I16 |

每条任务不超过 0.5 人日，文件所有权互斥。I09 与 I10a 同触 `agents.controller.ts`，按 I09 → I10a 串行规避冲突；I10a 与 I10b 文件不重叠（仓储层只归 I10a，I10b 只新增凭据控制器）；I14a 与 I14b 文件不重叠（渲染目录归 I14a，清单与发布门归 I14b）；platform-core 侧会话接口全部归 I15，I07 不再触碰。`http-server.ts` 归 I07；I12 若需在其中注册清单路由，须在 I07 合入后串行进行，并在 I12 判据注明路由片段归属。

### 4.3 依赖关系

```text
第一波  I01、I02、I03（并行）
第二波  I04 → I05、I06（并行）→ I07 → I08
第三波  I09 → I10a、I10b、I11（I10a 与 I10b 并行，I11 独立）
第四波  I12、I13（并行）→ I14a → I14b
第五波  I15 → I16 → I17
```

第二波与第三波文件无交集，可并行推进。依赖无环：I07 只依赖第二波，不依赖任何 platform-core 任务；I15 是唯一汇聚点，依赖 I08、I10a、I10b、I11；I14b 只依赖 I14a。

### 4.4 验收

1. 空库加预置签名密钥，纯 REST 完成 bootstrap：建首个组织、首个智能体、取得服务令牌。
2. 登记 1 个插件、1 个 MCP 连接，发布预设，会话可以使用该预设；渲染失败的预设在发布时被拒。
3. 建会话、两轮对话、取消、回放、删除，全程 REST。
4. 删除引擎桥 Pod 后，经 `POST /v1/sessions/:id/resume` 续接同一会话，历史事件序号连续完整。
5. 部署清单中不新增持久卷：核查 `deploy/` 下清单无新增 PVC/PV，证据附清单差异。

## 五、修订说明（v1 → v2）

相对 v1 草案的变更：

1. 主范围由“债务清理与真机补验”改为“会话持久化与 REST 全周期”。
2. 取消每会话持久卷方案，存储按基线。
3. 取消插件运行期安装与插件缓存卷，本批只配置运行时层已有的插件。
4. 会话分叉不进入本批。
5. v1 中的三项债务（D6、D7、D14）移出本批，登记为 B33 候选项。

## 六、选型依据

1. 会话状态外置到事件流而不是持久卷：基线已作废原持久卷方案，原因是本地卷绑定节点，节点故障导致该会话不可用；事件流方案下引擎进程保持无状态。
2. 复用同一 JetStream 事实源，但客户端库随后端包自带：事件流与 KV 的语义沿用桥已落地的约定（KV 比较并交换、租约、消息去重），重复实现只限传输薄层；不跨进程复用桥的连接对象，因为运行时层没有 `nats` 客户端、两进程依赖树不共享。
3. 控制面放在 platform-core：复用现有鉴权、数据库与审计，不新增服务。
4. 插件只配置不安装：运行期安装需要持久缓存卷，与基线“本期不新增持久卷”冲突；容器内也没有可直接执行的包管理器。
5. REST 保持同步直连：基线只要求会话事件经事件总线持久化与回放，没有要求调用入口经事件总线；同步方式支持流式返回，错误语义直接。
6. 会话登记沿用现有归属表：不新引 MongoDB。基线写的是会话索引落门户侧数据库，此处存在偏差，列入待拍板事项。

## 七、风险清单

| 序号 | 风险 | 等级 | 应对 |
|---|---|---|---|
| 1 | 后端包能否被引擎进程解析尚未实证。容器内没有可直接执行的包管理器，引擎执行目录随 Pod 重建清空，运行期安装不成立，只能随运行时层交付 | 高 | 已实测：**A 路径（投放进运行时层 `$R/node_modules`）在 J3 不成立**（loader 解析基准不是该目录，`Cannot find package`、apply 未调用）；改 **C-1：投放到 `<DSH_HOME>/profiles/<profile>/node_modules/` 并扩物化**（3.3.5/3.3.6），门阶段手工投放复验；需要固化进镜像走 R1 |
| 2 | 插件可用性判定。控制面与引擎桥不在同一进程，控制面无法直接查看引擎的运行时层 | 中高 | 由引擎桥启动时扫描并提供只读清单，控制面引用该清单 |
| 3 | 现网身份面未启用，`dsh23` 控制面 403，冷启动链路无法验证 | 高 | I09 开工前在测试机补 `DSH__IDENTITY__*` 配置并发一次 bootstrap；identity 三表已在 `dsh` 库，**无需迁移**（实测见《B32-开工门实证方案》§5）；动作需一次性授权，见《B32-报批单》R2 |
| 4 | 事件流容量与保留期。基线为 20GB、365 天；现场实测 256 MiB、`max_age=0`、满额 `discard=old`，大会话会被裁掉前缀事件 | 中高 | 续接前强制「首条 seq 与登记首序号一致」校验（3.4.5），不一致即拒；现网 limit 调整列入报批单单列项，可延后但续接验收前必须解决；同时设续接超时与单会话事件数上限 |
| 5 | 权限词扩展。新增三个词需要回归现有权限校验；两处词表常量带“第 9 个词即缺陷”的装配自检与漂移测试，改动面比新增词本身大 | 中 | I09 同批更新两处常量与对应测试，并附回归用例；只读访问不受影响 |
| 6 | 预设来源接线状态。现网预设源是否可用需在 I08 开工前复核 | 中 | I08 判据包含预设会话可用 |
| 7 | Gitea 配置物化与平台下发补丁两条链路的合并方式未实证 | 中 | I14a 开工前在测试机实证，不通过则先改设计 |
| 8 | 组织 CRUD 移出本批后，B32 期间没有组织的建、查、改、删入口，多组织与成员/配额维护只能走部署脚本或现有 `GET/PUT /v1/orgs/:orgId/config` | 中 | 本批只承诺单组织单次引导；多组织需求在 B33-C06 承接，期间不新增临时接口 |
| 9 | **反向请求无人应答**：桥对 `approval/request` 与 `user-question/ask` 不应答，帧被直接丢弃（`runner.ts:507`）。「超时回 cancelled」不成立——实际是工具调用一直等，直到 turn 120 秒无输出被 `IDLE_TIMEOUT` 收尾（C07-B2，v2.7） | 高 | 单独立项「反向请求应答器」（B33-I14 承接），不在 B32 白名单内。最小集：接应答器 + 分级（只读自动放行、写操作 fail-closed）、`user-question` 超时返回明确的「无人应答」标记并写审计，**不得伪装成用户拒绝** |
| 10 | **stdout 协议流被污染**：宿主 stdout 是硬契约，任一 `console.log` 即让协议解析错位（C07-C3，v2.7） | 中高 | 宿主及被其拉起进程的输出一律走 stderr/文件；真机排障时先查 stdout 是否有非协议行（`sdk-host.ts:19/99`） |

## 八、待拍板事项

1. 是否拆为两批：第一批为第一至第三波（会话持久化、现网接线、身份与预设），第二批为第四、第五波（插件、MCP、会话登记）。
2. 会话登记落在 platform-core 现有归属表，而不新引门户侧数据库，是否接受为落地偏差。
3. v1 中的三项债务移出到 B33，是否同意。
4. 会话分叉暂不进入本批，是否同意。

## 附：阶段工作启动提示词（评审通过并批准后使用）

```text
你是 DSH Agent B32 批次的执行方。设计见 docs/reviews/B32-全周期REST-设计-v2.md（当前版本 v2.3），候选范围登记见 docs/reviews/B33-候选范围登记.md，开工门实证见 docs/reviews/B32-开工门实证方案.md，门与身份面的授权见 docs/reviews/B32-报批单.md。
纪律：
1. 分支模型 batch/32 与 issue-32-Ixx；PR 一律指 batch/32；PR 阶段不构建镜像。
2. 每条任务不超过 0.5 人日、文件所有权互斥、依赖按设计 4.3；一子智能体一任务；任务编号含 I10a/I10b、I14a/I14b，不得合并成一条派。
3. 派单前先完成设计 4.1 的三项实证（命令见《B32-开工门实证方案》），实证不通过先改设计。
4. 存储按基线：DSH_HOME 与 /workspace 均为 emptyDir，不新增任何持久卷；不在运行期安装插件。
5. 后端包自带 nats 三包（nats + nkeys.js + tweetnacl），投放到 profile 侧 `node_modules` 并扩进物化清单；契约断言复用 seam 包随附 storage-contract 的六个断言函数，不自写同名断言。
6. 组织只走 bootstrap 一次，且组织已存在则复用、只建智能体与凭据；组织的建/查/改/删不在本批（B33-C06），不得临时加组织接口。
7. 文件归属按设计 4.2 表落点执行：I07 只动引擎桥 http-server.ts，platform-core 会话接口全归 I15。
8. 合并纪律：测试失败或合并状态不稳定一律不合；断言只落在解析后的结构上。
9. 台账与回执随 PR 入仓；I17 回执须附 deploy 清单差异，证明无新增 PVC/PV；I08 须附首条 seq 校验输出。
10. 状态词纪律：只到 CI 通过的写“CI 通过、真机待验证”，不写“已验证”。
```

## 修订说明 v2.1

| 项 | 内容 |
|---|---|
| 版本 | v2 → v2.1 |
| 日期 | 2026-12-08 |
| 修订性质 | 增量修订：只动与评审意见相关的段落与行，未重写正文、未改章节结构 |
| 输入 | 《B32-全周期REST-设计-v2-评审意见.md》：阻断 B1、B2；重要 M1–M4；建议 S1–S5 |
| 边界 | 仍只出设计文档：不开分支、不建 issue、不改代码、不入仓 |

### 一、阻断问题处置

| 编号 | 处置 | 落点 |
|---|---|---|
| B1 组织接口无任务承接 | 采纳（按架构决断收紧为“bootstrap 唯一写入口”） | 一.1 目标改写；3.5 删组织建/查/改/删四行并加“组织口径”说明；4.4-1 改为“纯 REST 完成 bootstrap”；组织 CRUD 登记为 B33-C06 |
| B2 会话控制器文件归属冲突 | 采纳（拆干净） | I07 只留 `packages/engine-bridge/src/http-server.ts` 及测试；I15 落点写全 `session.controller.ts`、`session.service.ts`、`session-binding.ts` 及迁移；4.2 表注、4.3 依赖同步 |

B1 不补组织 CRUD 任务的理由：组织语义（成员、配额、多组织）尚未定，补一条 CRUD 任务必然超 0.5 人日，且会与 I09 引导争同一批文件；把组织接口面收到 `POST /v1/bootstrap` 一处，本批范围才闭合。

### 二、重要问题处置

| 编号 | 处置 | 落点 |
|---|---|---|
| M1 契约漏 4 只读属性 | 采纳 | 3.3.2 与 I04 判据补 `id`、`header`、`inheritedEventCount`、`access`（照抄说明书 §9.2.11） |
| M2 权限词击穿 8 词闸门 | 采纳 | I09 落点加 `packages/platform-core/src/identity/auth.controller.ts`、`identity/agents.controller.ts` 及测试；判据写“新增三个词后现有 8 词的校验与测试全部通过”；3.5 约定 4、风险 5 同步 |
| M3 resume 端点悬空 | 采纳 | 并入 I15，判据补 `POST /v1/sessions/:id/resume`；3.5 表保留该端点 |
| M4 卷核查无承接 | 采纳 | I17 判据加“核查 `deploy/` 下清单无新增 PVC/PV，证据附清单差异”；4.4-5 同步 |

### 三、建议项处置

| 编号 | 处置 | 说明 |
|---|---|---|
| S1 subject 漏 `.event` | 采纳 | 3.2 表改为 `dsh.session.<会话id>.event` |
| S2 目录名与包名 | 采纳（v2.5 回改） | 3.3.1 写明目录 `packages/session-persistence-nats`、`package.json` 的 `name` 为 `@deepseek-ai/dsh-session-persistence-nats`（带 scope 全名，目录名不变） |
| S3 同类措辞还有两处 | 部分采纳 | §9.9.5 仍由 I01 单独回改，保持“只改该处”；§8.5.2、§13.1.1 列入 I01 回执的待对齐项，不在本批改。理由：这两处是上文段落的口径复述，与 §9.9.5 的卷作废条目不是同一处论证，一次改三处会把 0.5 人日任务撑破 |
| S4 I10、I14 体量超限 | 采纳 | 拆 I10a/I10b（仓储层只归 I10a，I10b 只新增凭据控制器）、I14a/I14b（渲染目录归 I14a，清单与发布门归 I14b），4.2 表注与 4.3 依赖同步；I15 因承接控制器、服务与 resume 端点判据扩了，派单时按 issue 口径再复核一次 |
| S5 现状行精度 | 采纳 | 二.1 改为“HTTP 层不解析 `resume`（runner 层字段已在位，仅未透传）” |

### 四、新增内容

1. 风险 8：组织 CRUD 移出本批后没有组织维护入口，多组织与成员/配额只能走部署脚本或现有 `GET/PUT /v1/orgs/:orgId/config`；应对是本批只承诺单组织单次引导，不临时加接口。
2. 附录启动提示词的纪律项由 7 条增至 9 条，补“组织只走 bootstrap”“文件归属按 4.2 落点”“I17 附清单差异”。
3. B33 文件新增 B33-C06（组织生命周期 REST），其余候选项未改动。

### 五、评审未核实项的处理

四条不在设计文档内改，维持原状并各自挂到实证项：现网 403 与空表、4.1 三项实证、预设源可用性对应 4.1 前置实证与风险 3、风险 6；Gitea 物化与平台补丁两链合并对应风险 7，判据改为 I14a 开工前实证。

### 六、未采纳项

无。S3 为部分采纳，理由见上表。评审范围外的 B33 候选项本身未评审，除按 B1 新增 B33-C06 外未作改动。

## 修订说明 v2.2

| 项 | 内容 |
|---|---|
| 版本 | v2.1 → v2.2 |
| 日期 | 2026-12-08 |
| 修订性质 | 增量修订：按《B32-开工门实证方案》只读侦察结论回填，未重写正文、未改章节结构 |
| 输入 | 《B32-开工门实证方案》§7 的 BD11–BD17；用户对 BD11–BD14 的裁决 |
| 边界 | 仍只出设计文档：不上机改文件、不改流、不建 Secret、不开分支、不建 issue、不改代码、不入仓 |

### 一、按裁决改的四处

| # | 位置 | v2.1 写法 | v2.2 写法 | 理由 |
|---|---|---|---|---|
| 1 | 3.3.4、3.3.5、六.2、风险 1、4.2-I04 | 「传输层复用引擎桥现有的 JetStream 传输实现」 | 「后端包自带 `nats` 客户端，整目录投放；不跨进程复用。语义（KV CAS、租约、去重）仍按同一套约定，重复实现只限传输薄层」 | 实测：运行时层 `$R/node_modules` 内无任何 `nats` 客户端包（`grep -i nats` 零命中），`nats` 只在引擎桥的 `/app/node_modules`；桥与引擎是两个进程、两套依赖树，连接对象过不了进程边界 |
| 2 | 4.2-I04 判据 | 「`test/contract.test.ts` 13 个断言点全绿（5+4+4）」，断言自写 | 「契约断言**复用 seam 包随附 `storage-contract` 的六个断言函数**，不自写同名断言」，覆盖 5+4+4 全部成员 | seam 包 `@deepseek-ai/dsh-session-persistence` 随运行时分发 `storage-contract`（`assertStoredId`、`assertVersion`、`validateStoredEvents`、`materializeCreateHeader`、`materializeAppendBatch`、`assertContiguous`）；自写 13 条会与官方契约漂移 |
| 3 | 3.2 容量段、3.4.5、风险 4、4.2-I08 | 只按基线写「20GB、365 天」，无现场差异，无裁旧校验 | 按基线口径写；现场实测（256 MiB、`max_age=0`、`storage=file`、满额 `discard=old`）登记为「现场偏差 BD-容量」（台账 BD11）；3.4 新增第 5 条续接前置校验「首条 seq 与登记首序号一致，否则 `SESSION_EVENTS_TRIMMED`」；I08 判据加同一条 | 现场与基线不一致，且「丢最旧」会让「序号连续」这条验收判据在真机上永远过不了；现网改流不在本批，进报批单单列项，但续接验收前必须解决 |
| 4 | 3.5 引导行、组织口径段 | 「建首个组织、首个智能体、首把凭据」 | 「建首个智能体与首把凭据；组织已存在则**复用**既有组织行，仅在缺失时创建」，并补一段 bootstrap 组织语义 | 现网 `org_config` 已有 1 行，硬插「首个组织」会撞唯一约束；首跑实际走复用路径，必须在设计里写死 |

### 二、其余 BD 条目的处置

| BD | 处置 | 落点 |
|---|---|---|
| BD11 容量口径 | 已落文档（见上表第 3 条）；现网改流列为报批单单列项 | 3.2、3.4.5、风险 4、4.2-I08 |
| BD12 identity 三表已在 `dsh` 库、403 为配置休眠 | 已落文档：风险 3 的应对由「启用签名密钥并迁移数据库」改为「补 `DSH__IDENTITY__*` 并发一次 bootstrap，无需迁移」 | 风险 3、4.1 |
| BD13 `org_config` 已有 1 行 | 已落文档（见上表第 4 条） | 3.5、I09 判据（台账侧同步） |
| BD14 契约复用 storage-contract | 已落文档（见上表第 2 条） | 3.3、4.2-I04 |
| BD15 运行时层无 `nats` | 已落文档（见上表第 1 条） | 3.3.4、3.3.5、六.2、风险 1 |
| BD16 `plugins/llm-echo.mjs` 用途未证实 | **不落文档**，单列待实证：它在运行时层 `lib/` 内零引用，疑测试残留；不得据它设计任何加载机制 | 台账 §8 保持「待实证后回填」 |
| BD17 切出点口径 | 已落台账（`batch/32` 自 `github/main 73ba67b` 切出），设计侧无需改 | 台账 §0 |

### 三、新增引用

4.1 末尾指向《B32-开工门实证方案》（命令与失败判定）与《B32-报批单》（门与身份面的一次性授权）；附录启动提示词由 9 条纪律增至 10 条（补「整目录投放 + 官方契约断言」「bootstrap 复用组织」「I08 附首 seq 校验」），版本标注改为 v2.2。

### 四、未改的部分

3.1 总体结构、3.6–3.8、4.3 依赖分层、五、七的其余风险、八的待拍板四项（按默认值执行）均未改动。会话登记落现有归属表（BD3）与「三项债务移 B33」保持 v2.1 口径，本版不重开。

---

## 修订说明 v2.3

### 一、按 G-1 实测改的五处

| # | 位置 | 原（v2.2） | 新（v2.3） | 依据 |
|---|---|---|---|---|
| 1 | 3.3.5 分发方式 | A 路径：包投放到运行时层 `$R/node_modules`，profile 行按包名引用 | **C-1：投放到 `<DSH_HOME>/profiles/<profile>/node_modules/@deepseek-ai/dsh-session-persistence-nats/`，profile 行仍按包名引用**；A 路径作废 | G-1 的 J3：包在 Pod 内可见、运行时层为扁平实体目录、宿主侧按名可解析、`--dump-config` 也正确，但引擎加载报 `Cannot find package`、5 条 `sessionPersistence` 依赖 pending、`apply` 未调用 → 判定 loader 解析基准不是 `$R/node_modules`（BD19） |
| 2 | 3.3.4 依赖 | 后端包自带 `nats` 客户端 | **必须三包整目录**：`nats@2.29.3` → `nkeys.js@1.1.0` → `tweetnacl@1.0.3` | J1b 实测：只投 `nats` 一包时 `import('nats')` 直接 `MODULE_NOT_FOUND: nkeys.js`，补齐两包后才 `connect=function`（BD18）；三包均纯 JS、无原生编译 |
| 3 | 3.3.6 物化 | profile 物化清单为三文件 | **清单扩到含 `node_modules` 三包子目录**，`<DSH_HOME>` 是 emptyDir，Pod 重建必须重放；实现落 I08，门阶段只手工投放、不提前改清单 | C-1 把包放到 profile 侧，emptyDir 重建即丢；不进物化清单则重建后后端行待装、引擎降级 |
| 4 | 六.2 风险 1 | 后端包能否被引擎解析"尚未实证" | 已实测：A 不成立、改 C-1 并**已复跑通过**；仍保留"若必须固化进运行时镜像则触 R1，须先报批" | 见下第三节 |
| 5 | 4.2-I04 前置 | G-1 未过 → 不派 I04 | G-1 已过，`blocks` 解除；I04 只剩"实现 + 契约断言"本身 | 台账 `gates.G-1.result` = `pass`（2026-12-08 05:45） |

### 二、BD18 / BD19 的处置

| 欠账 | 处置 | 落点 |
|---|---|---|
| BD18 `nats` 非零依赖 | 已落文档：三包整目录投放，"纯 JS 无依赖"表述作废 | 3.3.4、3.3.5、3.3.6 |
| BD19 A 路径 J3 不成立 | 已落文档：分发方式改 C-1，并写明放弃 A 的实测理由 | 3.3.5、六.2 风险 1 |

### 三、G-1 按 C-1 复跑的结论回填

2026-12-08 05:35–05:45，在隔离 `DSH_HOME=/tmp/b32c1h1` 复跑（live home 不写）：桩包整目录投到 profile 侧 `node_modules` + 写法 B patch → `--dump-config` 退出 0、stderr 0 行，dump 内 jsonl `disabled: true`、新行 name/config 正确 → 起一次引擎退出 0、**stderr 空**、无 `Cannot find package` → 桩包痕迹 `/tmp/b32-g1-apply.json` 出现 `phase=apply` 与 `phase=constructed`。**C-1 成立，G-1 通过**；live `profiles/sdk/cordis.patch.yml` 仍为还原态（`grep -c` = 0）、live profile 无 `node_modules`、engine-bridge Pod 重启 0 次。过程见《B32-G1-回执》第八节。

### 四、未改的部分

3.1 总体结构、3.2 会话模型、3.4 恢复与续接、3.5 组织与智能体、3.6–3.8、4.1/4.3、第五节范围、第七节其余风险、第八节待拍板四项（按默认值执行）均不变；BD3（会话登记落现有归属表）、BD11–BD17 的处置保持 v2.2 口径，本版不重开。本版只动"包放在哪、带几个包、怎么在重建后重放"。

## 修订说明 v2.4

### 一、按 G-3 实测改的三处

| # | 位置 | 原（v2.3） | 新（v2.4） | 依据 |
|---|---|---|---|---|
| 1 | 3.3 新增第 7 条 | 序号按事件自带的 `seq` 读写（门桩自洽假设） | **现网消息体无 `seq`**：msgID 用 `<sessionId>:<eventId>`，读按 `dsh.session.<sid>.event` 过滤后以 stream seq 升序切段，再映射为 0 起连续偏移；首条偏移与 KV header 登记的 eventCount 不符即 `SESSION_EVENTS_TRIMMED` | G-3 实测：`DSH_SESSIONS` 消息为 `{eventId,sessionId,runId,turnId,type,occurredAt,…}`（BD20） |
| 2 | 3.3 第 7 条 / 4.2-I07 | 事件写入由引擎 turn 内完成（隐含） | **写手归属 I07**：实测引擎 turn 内不调 `append`（headless 只有 create/close；`append` 仅发生在 setup/resume 的 `appendUnstoredSuffix`），现行写手是桥的 nats-transport；I07 增 `session-event-appender.ts` 订阅会话事件并 `handle.append` | G-3 实测 trace 无 append + `dsh-agent-loop` 代码（BD21） |
| 3 | 3.3 第 7 条 / 4.2-I04 | 未要求连接回收 | `dispose` 时必须 drain/close NATS 连接，否则一次性进程挂到超时 | G-3 门桩 exit 124（BD22） |

### 二、BD20 / BD21 / BD22 的处置

| 欠账 | 处置 | 落点 |
|---|---|---|
| BD20 消息体无 `seq` | 已落文档：序号由 stream sequence 推导、eventCount 锚定、msgID 用 eventId；I04 补一条映射断言 | 3.3 第 7 条、4.2-I04 |
| BD21 写手归属 | 已落文档：I07 承担 append，新增 `session-event-appender.ts`（I07 独占，不与同波其他 issue 重文件）；改引擎写入点触 R1 须另报 | 3.3 第 7 条、4.2-I07 |
| BD22 连接回收 | 已落文档：I04 实现 dispose drain；属实现细节，不单列 issue | 3.3 第 7 条、4.2-I04 |

### 三、G-3 实测结论回填

2026-12-08 06:34–06:47，用户授权重启 nats（PVC `nats-data`，非 emptyDir）后 `$JS.API.INFO` 恢复，三张流恢复 521/585/2 条零丢失。原执行包"引擎 one-shot 写事件"实测不可行（headless 只有 create/close），改为最小 cordis 宿主直驱后端：create+append seq 0/1/2+flush → 摘要 `7c505f9247229e49`；清空隔离 home 后新进程仅凭 sessionId 读回 3 条、seq 连续、摘要 `750ff7ab2040e2a4`，与清前一致。**G-3 判 pass（后端级）**；引擎级 resume 仍归 I07/I15，不在本门。过程见《B32-G3-回执》。

### 四、未改的部分

1 目标与范围、2 现状、3.1/3.2/3.4–3.8、4.1/4.3/4.4、第五节范围、第六节选型依据、第七节其余风险、第八节待拍板四项均不变；BD18/BD19 与 v2.3 分发方式维持；BD11–BD17 口径不重开。本版只动"事件怎么编号、谁负责写、连接怎么收"。

## 修订说明 v2.5

### 一、包名口径定案（I04x）

| # | 位置 | 原（v2.4） | 新（v2.5） | 依据 |
|---|---|---|---|---|
| 1 | 3.3.1 / S2 行 | `package.json` 的 `name` 为 `dsh-session-persistence-nats`（无 scope） | `name` 定案为 **`@deepseek-ai/dsh-session-persistence-nats`**（带 scope 全名）；目录名 `packages/session-persistence-nats/` 不变 | C-1 与 G-1 实证均按 scoped 名：J1 `import('@deepseek-ai/dsh-session-persistence-nats')` 按名解析成功；J2 profile 行 `name: '@deepseek-ai/dsh-session-persistence-nats'`；C-1 投放目录 `node_modules/@deepseek-ai/dsh-session-persistence-nats/`。引擎 loader 注册插件按包 `name` 对齐，profile 行引用 scoped 名而包自称无 scope，真机将重演 BD19 类 `Cannot find package` / 依赖 pending |
| 2 | 3.3.5 C-1 段 | "profile 行仍以包名引用"（未写全 scope） | 明确为以**带 scope 的包全名** `@deepseek-ai/dsh-session-persistence-nats` 引用，且包 `name` 必须与该全名一致 | 与第 1 条同一口径，避免正文两处互相打脸 |

### 二、口径提醒（后续 issue 引用时）

- I05（写路径）、I06（读路径与恢复）、I08（profile 物化清单）引用本后端包时，一律用 scoped 全名 `@deepseek-ai/dsh-session-persistence-nats`；目录名 `packages/session-persistence-nats/` 仅作仓内路径，不作为包名。
- msgID 分层口径见台账 **BD27**：`seq` 为存储内序、`eventId` 为跨层幂等键，二者不等价；写侧 `eventId` 透传归 I07 窗口。
- 本版不改动依赖清单、分发目录结构与三包整目录口径；`pnpm-lock.yaml` 的 importer 键按仓内目录路径登记，包名变更不产生新的外部依赖快照。

### 三、未改的部分

除 3.3.1 包名声明、3.3.5 C-1 段措辞、评审 S2 行与本修订说明外，正文其余内容与 v2.4 一致；BD18–BD24 处置口径不重开。

## 修订说明 v2.6

> 本节只补口径，不改正文；生效范围＝过渡期（B33 之前）。依据：BD33 / BD34 / BD35 / BD36 四条决断与 I08b 真机段的段①–④ 取证。

### 一、过渡期四面定齐（定案）

| # | 决断 | 定案口径 | 依据 |
|---|---|---|---|
| 1 | **BD33 键所有权** | 存储内序号（`seq`）与跨层幂等键（`eventId`）不同权：写侧只由后端包分配 `seq`，`eventId` 由上层透传、只做幂等不做排序。同一 `eventId` 的重复写不再视为写侧冲突，按「后到者丢弃、记账 +1」处理（P-b 口径） | 段① 红：同键重写把 `SEQ_CONFLICT` 打进 canonical 流；P-b 落地后段②③ 转绿 |
| 2 | **BD34 事件写单写手** | canonical 流只允许一个写手（后端包 `writers` 路由 + 每会话 `chains` 串行链）；`publish` 全程必须为 `0`，`ctx.emit` 只记账不外发。`msgId` 口径沿用「`seq` = 存储内序、`eventId` = 跨层幂等键」，桥侧不得二次生成 | 真机实测 `publishCalls=0` / `eventCount=2` / `materialized=true` |
| 3 | **BD35 完整性判据** | 读侧 `expected = 桥侧 header.lastSequence + 1` 且首条 `seq` 必须为 0；`pheader.eventCount` **降级为观测项**，退出 TRIMMED 判定 | 段①：`pheader.eventCount=97` vs canonical 63，用 pheader 当 expected 属结构性误判 |
| 4 | **BD36 双层信封** | 外层域信封（`eventId/runId/type/sequence/payload…`）**零改动**；新增 `payload.dsh` 承载 seam 原生 `SessionEvent`（`seq`/`time`/`data` 及 `turn_end` 等）。**只加字段、不迁移历史数据**，老事件读侧按「无 `payload.dsh` 即不可 seam 回放」显式降级，不猜测、不补造 | 段④ 红：canonical 事件体是纯域信封，seam `readEvents` 报 `expected 0, retained undefined` |

### 二、兼容承诺（对外可引用）

- **零改动**：外层域信封的字段集合、字段语义、写入路径对现有订阅方（portal / 审计 / 事件流消费方）**不做任何变更**；本修订不产生新的流、不做 schema 迁移。
- **只加字段**：`payload.dsh` 为新增可选字段，缺失即「非 seam 可回放事件」，读侧按降级路径处理（返回可观测的空/降级结果，不抛未捕获错误）。
- **不迁移数据**：已有 canonical 事件不重写、不回填；过渡期新老事件共存，判据以「`payload.dsh` 是否存在」二分。

### 三、代价与排期

- **写侧改桥**：BD36 的落地点在 engine-bridge（canonical 写入时补 `payload.dsh`），**必须重建镜像**才生效；按红线「PR 阶段不构建镜像、VM 只拉不构建」，本条改动不能随文档批次进。
- **排期**：B33 之后单列独立 issue / 独立批次（与 I08b-4 同批），前置是镜像构建窗口与 R1（运行时闭包架构）口径；在此之前 `B32-I08b` 保持 `blocked`，段④⑤ 判据不成立。
- **判据不降级**：四面定齐只是把判据说清，不构成「I08b 已验证」；`session/event` 的 seam 可回放性仍待 BD36 落地后在真机复跑。

## 修订说明 v2.7

> 本节把《B33-C07-群聊在场智能体接入-问答记录》v1.0 里**已经拍板的结论**回写进正文，不新增结论、不改实现。逐处改动都标了 C07 条目编号（A1/A2/A3、B1–B5、C1–C3）。来源：《B33-C07-群聊在场智能体接入-问答记录》v1.0（2026-12-08）与其回写回执 `docs/reviews/B33-C07-回写-回执.md`（编号 B33-C07-R1）。

### 一、改了什么 / 依据 C07 哪条 / 影响哪些章节

| # | 位置 | 改动 | 依据（C07） | 影响章节 |
|---|---|---|---|---|
| 1 | 文首元数据 + 标题 | 标题与「版本」由 v2.5 改为 **v2.7**；补「与 v2.6 的关系」行；日期改 2026-12-09 | 元数据订正（v2.6 当时漏改本行，不是新结论） | 全文引用版本号处 |
| 2 | 3.1 | 新增「驱动形态与对外门面」段：sdk-app 常驻宿主是现行主通道、headless 仅 legacy；对外门面＝`chat/completions` + C7 读面；I15 未开工前不得直连桥内部 `/v1/sessions`；房间×智能体用派生 `sessionId` | A1、A2 | 3.1、3.7、风险 1/7 |
| 3 | 3.3.7 第 2 条 | 加形态标注：该实测取自 legacy headless，「sdk-app 下 turn 内不 append」未单独复跑、不外推；append 归属不变仍归 I07 | A1 | 3.3.7、I07 判据 |
| 4 | 3.4 新增第 6 条 | resume 不可省：C7 只解决「前端看得见历史」，不解决「引擎能接着跑」；`SESSION_EVENTS_TRIMMED` 是合法失败分支须接受，禁止补造前缀事件 | B1 | 3.4、风险 4、I06/I07 |
| 5 | 3.4.6 附注 | 登记容量口径冲突：C07 记 8 GiB，3.2/风险 4 记现场实测 256 MiB，两者不能并存，I08 前以现场 `nats stream info` 复核 | B1（引用流参数） | 3.2、3.4.6、风险 4、I08 |
| 6 | 3.5 新增约定 5 | 密级→三档 `permissionMode` 映射表（read-only 默认 / workspace-write 授权 / 群聊不给 full-access）；引擎未传值默认 workspace-write，平台不复用该默认；8+3 权限词是 API scope，不同层 | B3 | 3.5、4.2 的 I09/I14a、B33-I14 |
| 7 | 3.6 新增第 5 条 | 上下文注入无旁路：只允许 `room.context.get` 的**工具结果**或预设 system 段静态部分，禁止伪造 user 消息注入 | B4 | 3.6、3.8、I14a、I-17 |
| 8 | 3.7 新增第 4/5 条 | 方法表与时序以 `engine-api-contract` §4 为准（B33-C07-R1 已落地，本版不复改）；引擎版本锁 `0.2.3-alpha.3`、按批次升级 | A1、C1 | 3.7、4.2 的 I10/I14a |
| 9 | 3.8 第 3 条改写 + 新增第 5/6 条 | 池键＝profile×模型路由×预设、一进程一路由一预设；回收在桥内 SDK 进程池（空闲 5 分钟 / 上限 16 / 心跳 120s / 连续崩 3 次 unavailable），与 scheduler 无关；patch 必须平台下发、取消「自带 patch」；stdout 硬契约 | A3、C2、B5、C3 | 3.8、4.2 的 I11/I14a、风险 6/7/9/10 |
| 10 | 七、风险清单 | 新增风险 9（反向请求无人应答、`IDLE_TIMEOUT` 收尾、须单独立项）与风险 10（stdout 污染协议流） | B2、C3 | 第七节、4.2 的 I14、B33 立项承接 |

### 二、未改的部分

- 3.2 存储定案、3.3.1–3.3.6（包名/分发/物化）、3.4.1–3.4.5、3.5 端点表与约定 1–4、4.1 开工前置实证、4.3 依赖关系、第五节范围、第六节选型依据、第八节待拍板四项：一律不动。
- BD11–BD36 已定案口径不重开。BD36 双层信封的四面定齐与三条兼容承诺仍以《修订说明 v2.6》为准；本版只把 C07 的驱动形态、权限档位、注入方式、patch 下发、回收节奏与 BD36 对齐，**不改信封本身**。
- 本版**不改任何代码**：`packages/**`、`deploy/**`、`.github/workflows/**`、`deploy/releases/latest.yaml` 均未触碰（`deploy/` 由 B33-W0-C 在改、`packages/platform-core` 由 I03 在改，同动必冲突）。

### 三、与台账/立项书口径的差异（登记，不自行裁决）

- 立项书 §五 W0 与 `docs/issues/B33.json` 的 I01 条目按「基线 5.12 / 基线 6.4」编号下达回写。**这两个编号在本仓不存在**：`docs/` 全量检索无 `5.12` 章节（`10.5.12` 是组织架构管理页的待合入锚点，与引擎无关）；`docs/baseline/概要与详细设计说明书-v1.9.md` 的 `§6.4` 是「C4 profile 物化」、`docs/baseline/设计基线-v1.md` 的 `§6.4` 是「异步重排（rerankScore）」，都不是引擎方法表。判定与 `B33-C07-回写-回执.md` §2 一致：两条属 AaaS 侧《设计基线》编号，本仓只承接等价内容——「改为复用 platform 的 sdk-host 链路」落在本设计 3.1/3.7，「方法表按 0.2.3-alpha.3 重写」落在 `docs/engine-api-contract.md` §4.0（已由 B33-C07-R1 落地）。
- 「手册常见坑三条」（stdout 污染 / 反向请求无人应答 / resume 失败分支）：仓内无 `docs/手册/` 目录，三条分别落在本设计 3.8.6、风险 9、3.4.6，与全周期 REST 口径同处一份文档，本轮不新建手册文件。

### 四、判据不升级

本节是**文档回写**：C07 的十一条是「已拍板口径」，不是「已验证实现」。凡涉及运行时的条目（sdk-app 下的 append 行为、8 GiB 容量、池上限 16 的实际容量核算、TRIMMED 分支的真机表现）仍属待真机复核项，不得据本节写「已验证」。
