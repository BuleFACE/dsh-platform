# Room Sense（令通）接入契约单

| 项 | 内容 |
|---|---|
| 面向 | 令通 / Room Sense 团队（外发件，自包含，无需读平台仓库） |
| 依据 | 已批准的《B33-总线契约-v2》（2026-12-10）摘录；**冲突时以 v2 为准**，本单不新增条款 |
| 状态 | **准备依据，不是开工令**。平台侧硬前置多数未就绪（见 §四），当前不可连接；就绪时间由平台侧另行通知 |
| 你的角色 | 命令面唯一外部触发源：把群里的人话变成命令、把审批请求变成卡片、把结果发回房间。**不直连引擎、不读会话事件、不写平台存储** |

---

## 一、你要做什么（令通侧义务清单）

1. **注册 `com.lingtong.card` 渲染器**：`m.room.message` 中 `msgtype=com.lingtong.card`，content 内 `com.lingtong.card` 字段承载 `{cardType, schemaVersion, payload}`。内部按 `cardType` 分发到 **chart / table / form 三个子渲染器**；`cardType` 或 `schemaVersion` 未知时**回落显示 `body` 降级文本，不得整条丢弃**。
2. **配好 Synapse 媒体治理**：`max_upload_size=50MB`（与平台单文件上限对齐）；`media_retention` 必须配置保留期——测试机根盘 139G、已用约 85%，不配会把节点撑爆触发驱逐。文件清理由 Synapse 负责，平台不另设 TTL。
3. **绑定表只读**：会话标识 sid 的真相与写权都在平台。sid 由平台按 `(orgId, roomId, agentId)` 确定性派生（`s-` + 小写 base32 前 12 位，字符集 `[a-z2-7]`，**不含 0/1/8/9**）；你经平台 REST 幂等建会话接口取用，不得自持一份绑定真相、不得自行改写 sid。房间别名（`#` 开头）须先解析为规范房间标识（`!` 开头）。
4. **卡片按钮两条回传路径，不得合并**：
   - `form` 按钮点击 → 以**用户身份发一条新命令**（`caller.kind=room-sense`，`payload.cardAction` 携带选择），走完整新一轮；
   - `approval` / `question` 按钮点击 → 发**反向应答**到 `dsh.reqresp.<org>.<requestId>`，不产生新命令。
   前者是"我选了什么，继续干活"，后者是"当前这轮要不要放行"，语义不同，通道不同。
5. **回帖规则**：命令 `succeeded` 且 `spokenCount=0` 时取 `finalText` 回帖（兜底短回复，≤8KiB）；`spokenCount>0` 表示智能体已主动发言，**默认不再回帖**；但 `failed`/`timeout` 仍必须回帖说明原因，不得因已发言而跳过错误提示。

## 二、你怎么连（总线接入面）

**部署形态**：一组织一实例、一实例一 NATS 账号，按工作负载身份签发。orgId 由平台分配（`[a-z0-9-]{2,32}`），不得自定义。

| 动作 | 主题 | 说明 |
|---|---|---|
| 可发布 | `dsh.cmd.<本org>.<sid>.<verb>` | `verb ∈ {turn, close, resume, cancel}`；命令结果不发主题，轮询 `GET /v1/commands/{commandId}`（结果窗口 24h） |
| 可发布 | `dsh.reqresp.<本org>.<requestId>` | 审批/询问应答 |
| 可订阅 | `dsh.req.<本org>.>` | 审批/询问请求；**durable 订阅，处理完 ACK**；启动时先建订阅再宣告就绪 |
| 禁止 | 任何 KV 直写；`dsh.session.>`；别组织前缀；`dsh.cmddlq.>`（死信） | 越界即违约，平台侧审计留痕 |

**通用规则**：`commandId`/`requestId` 由你生成（ULID），全局唯一，平台不改写；**orgId 不进信封**，主题是唯一权威来源；时间一律 UTC ISO-8601 带 `Z`；新增字段只能加在 `payload` 内。

**样例 1：turn 命令**（发 `dsh.cmd.org-demo.s-mfrggzdfmztw.turn`，字段与平台 schema v2 一致）：

```json
{
  "commandId": "01JC4Z9K3M8Q2V7T5R1W6X0Y4B",
  "sessionId": "s-mfrggzdfmztw",
  "verb": "turn",
  "domain": "business",
  "type": "command.turn",
  "issuedAt": "2026-12-10T04:00:00.000Z",
  "deadlineMs": 120000,
  "caller": { "kind": "room-sense", "id": "rs:org-demo", "scopes": ["session:write"] },
  "payload": { "input": "帮我看下这个报错", "presetId": "dsh-default" },
  "traceId": "b7c1e0d2",
  "producer": "room-sense",
  "schemaVersion": "2.0"
}
```

**样例 2：反向应答**（发 `dsh.reqresp.org-demo.01JC4ZC5P9Q3R7S1T4V6W8X0Y2`，字段集照抄 v2 §七，值为示意）：

```json
{
  "requestId": "01JC4ZC5P9Q3R7S1T4V6W8X0Y2",
  "decision": "approve",
  "byAccountId": "acct-u-1001",
  "at": "2026-12-10T04:00:40.000Z",
  "domain": "business",
  "type": "interaction.response"
}
```

`decision ∈ {approve, deny, answer}`；`answer` 在 `kind=user-question` 时必填。`byAccountId` 填**平台账号**（经绑定表解析所得，见 §三）。

**审批三档（裁决权在平台，你只转述）**：只读操作平台自动放行、不发请求；写操作必须人答；破坏性操作必须人答＋二次确认。无人应答到窗（`min(请求 deadlineMs, 所属命令 deadlineMs)`，默认约 110s）平台按 **deny** 收尾并回帖「无人应答，已按安全默认拒绝」——这是设计行为，不是故障。

## 三、你不许做什么

1. **不能代答审批、不能改档**：应答即使声称 approve，平台仍校验请求在窗口内、requestId 匹配、账号有效；任一不满足按无效应答处理。
2. **不能自报账号**：`byAccountId` 必须是平台绑定表解析出的平台账号（IM 身份→平台账号，首次绑定走平台认证），不接受 Matrix 自报标识。
3. **不能构造 `approval` / `question` 卡片**：这两类只能由平台经反向通道发出、你渲染。智能体主动发言只允许 `chart` / `table` / `form`；伪造审批卡等于诱导人点击放行，属安全红线。
4. **不能直读 `DSH_SESSIONS` / 会话事件流**：结果只经命令状态查询与 `finalText`；长内容由智能体经平台发言工具主动发出。
5. **不能直连引擎、不能绕过命令面执行**；建会话走平台 REST，执行只走命令面。

## 四、平台欠你的（硬前置，逐条标就绪状态）

**当前一条都不满足"可连接"条件；本单供你先行准备渲染器与配置，勿按已就绪排联调。**

| # | 前置 | 状态 | 说明 |
|---|---|---|---|
| 1 | 命令面 v2（四段主题 + 信封 2.0） | **未就绪** | 现网为三段主题 + 信封 1.0，切换按平台改动单进行中；样例按目标态 v2 给出 |
| 2 | 桥完成响应带 `finalText` / `lastSequence` / `spokenCount` | **未就绪** | `lastSequence` 已从会话头回填；`finalText` / `spokenCount` 未实现——没有它们你拿不到兜底回帖 |
| 3 | 按会话取消（cancel 中断在跑轮次、不关会话） | **未就绪** | 桥端点已有（`POST /v1/sessions/{sid}/cancel`），消费侧路由待接；当前 cancel 实际等于关会话 |
| 4 | `POST /v1/sessions` 幂等建会话（派生 sid + orgId） | **未就绪** | 现返回 404；这是你首次绑定的唯一入口 |
| 5 | 媒体代理三端点（`GET/POST/DELETE /v1/media`） | **未就绪** | 未实现；就绪前文件通道不开，上行只传 `mxc` 指针的约定不变 |
| 6 | `DSH_INTERACT` 流（`dsh.req.>` / `dsh.reqresp.>`） | **未就绪** | 未建流；建流前审批/询问通道不存在 |
| 7 | NATS 按组织账号授权（authorization） | **未就绪** | 当前集群未配授权，测试期单组织豁免；生产前补齐，届时按 §二 矩阵签发账号 |

## 五、联调验收

**你接入前自查 3 条**（不依赖平台就绪，现在就能做）：

1. 渲染器实测：chart / table / form 三类卡片正常渲染；构造未知 `cardType` 与未知 `schemaVersion` 各一条，确认回落显示 `body`、不整条丢弃。
2. 媒体治理实测：`max_upload_size=50MB` 与 `media_retention` 已生效，上传超限文件被拒；核对媒体目录所在盘水位与清理周期。
3. 订阅就绪实测：进程重启后 durable 订阅自动恢复、无消息丢失窗口；就绪探针依赖订阅状态而非进程存活。

**双方联调判据 5 条**（平台前置就绪后执行）：

| # | 判据 | 通过标准 |
|---|---|---|
| 1 | 一房间一智能体全链 | 群里一句话 → turn 命令 → `succeeded` → 房间**恰好一条**回复（`spokenCount>0` 时不重复回帖） |
| 2 | 审批超时 deny | 写类操作发审批卡后无人点击，到窗命令正常终态，房间收到「无人应答，已按安全默认拒绝」 |
| 3 | 卡片降级 | 平台发未知类型卡片，房间显示降级文本，无整条丢失、无渲染报错 |
| 4 | 媒体指针可达 | 上行附件命令只含 `mxc` 指针；智能体经平台媒体代理取到文件；已清理媒体返回明确错误码而非悬挂 |
| 5 | 跨组织 403 | 用 A 组织账号发 B 组织主题 / 取 B 组织媒体 / 建 B 组织会话，全部被拒（403 或授权拒绝），并留审计 |

---

*本单为《B33-总线契约-v2》外发摘录；条款解释权与冻结权在平台首席架构师，变更以升版后的 v2 及其后续批准版本为准。*
