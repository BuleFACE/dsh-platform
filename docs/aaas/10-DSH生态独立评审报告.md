# DSH 生态独立评审报告

> 评审日期：2026-11-30
> 评审角色：DSH 生态专家（独立第三方，不替代 AaaS、安全、测试或实施负责人签字）
> 评审基线：当前工作树，Git HEAD `802932dac7c78ac0242c3351ef709a89ac01f002`；工作树存在大量未提交修改和未跟踪文件，本文行号均指当前工作树。
> 评审方式：只读静态评审；未修改代码/配置/基线/现有 09 文档，未安装依赖、未启动服务、未运行测试、未提交或推送。
> 方法：`risk-quality-reviewer` + `dependency-impact-analyzer`；路线建议见 `11-最小可用集与增量迭代路线图.md`。

## 0. 结论先行

| 问题 | 结论 |
|---|---|
| DSH 生态适配总体判断 | **顺机制、局部绕路、当前 M4 阻塞**。使用官方 headless profile、`--patch` 和 Cordis `ctx.on/ctx.effect` 的方向正确；但 canonical 主链路尚未真正接到 DSH 原生事件，且存在第二套 schema、交付缺件和版本漂移。 |
| 是否具备继续开发条件 | **有条件 Go**：只允许继续做 P0 止血、契约冻结和一条端到端最小闭环；**No-Go**：不得据此宣称 M4 真实集成通过、试点或生产就绪。 |
| 最小可用集 | 单组织试点用户通过 Web 门户完成“登录→提交文本→DSH headless 调用外部模型和一个只读工具→canonical 事件入 NATS→C7/AG-UI 实时展示→取消/断线重连→会话与事件恢复”的一条真实链路。 |
| M4 前最关键事项 | 接通并验证事件接缝；统一 canonical schema；把 NATS 依赖和配置真正交付；持久化会话归属；修复生命周期/恢复缺陷；完成非 root、只读根、NetworkPolicy、ARM64/麒麟/离线复装、备份恢复与 RTO/RPO 演练。 |
| 是否重开 P-01～P-06 | **不重开**。本评审只检查实现一致性；发现的是实现和交付差距，不是决策本身。 |

### 0.1 三个最重要的独立发现

1. **事件接缝插件已构建，但主链路未接线。** `cordis.patch.yml` 只设置 `enabled: true`，没有 `onEvent` sink；默认 sink 缺失时归一结果直接丢弃。bridge 仍以 `dsh --json` 的 lossy projection 为事件源。证据：`packages/dsh-plugin-event-seam/cordis.patch.yml:1-5`、`packages/dsh-plugin-event-seam/src/index.js:22-27`、`packages/dsh-plugin-event-seam/src/adapter.js:278-286`、`packages/engine-bridge/src/runner.ts:580-595`、`packages/engine-bridge/src/runner.ts:807-915`。
2. **NATS 事件链按当前交付清单不可成立。** `engine-bridge` 已静态依赖 `nats`，但引擎 Dockerfile 仍声明“零运行时外部依赖”，只复制 `dist` 和 `package.json`；调度器清单不注入 `DSH_EVENT_STORE`/NATS 配置，C7 默认关闭，`deploy/` 也没有 NATS 清单。证据：`packages/engine-bridge/package.json:14-16`、`packages/engine-bridge/src/events/factory.ts:1-4`、`deploy/engine/Dockerfile:32-45`、`packages/scheduler/src/k8s/manifests.ts:59-83`、`config/base.yaml:247-257`、`09-09-R9部署ARM64麒麟离线备份HA迁移回滚详细设计.md:212-230`。
3. **会话归属和 C7 授权仍依赖进程内 Map。** 设计已冻结 PG `session_binding` 为唯一真相、NATS KV 仅为可重建投影；当前 `SessionService` 和 C7 owner 解析都是内存 Map，平台重启后未重新 open 的会话 fail-closed 404。证据：`09-AaaS目标态详细设计总纲.md:89-98`、`packages/platform-core/src/session/session.service.ts:23-25`、`packages/platform-core/src/session/session.service.ts:247-250`、`packages/platform-core/src/c7/authorizer.ts:17-22`、`packages/platform-core/src/c7/authorizer.ts:46-53`。

## 1. 评审范围、证据等级与限制

### 1.1 范围

- 设计材料：04、05、06、07、09 总纲、决策追踪表、设计代码差距矩阵、09-01～09-12。
- 代码：shared events/AG-UI、event-seam、engine-bridge events/RunSupervisor/runner/HTTP、platform-core C7，以及支撑判断的 package、scheduler、deploy、离线与 ARM64 材料。
- 上游参照：仓内 `.src-probe/dsh-src-0.2.3-alpha.2` 与 `.src-probe/dsh-src-0.2.3-alpha.3` 源码探针，用于确认 Cordis/DSH 公开扩展点和 pre-stable 边界；上游源码不作为本项目实现证据。

### 1.2 证据等级

| 等级 | 含义 |
|---|---|
| E1 | 当前代码、配置、测试或可打开证据文件的直接事实。 |
| E2 | 设计文档、PoC 报告、上游源码/文档的直接声明；证明“设计如此”或“曾如此验证”，不自动证明当前实现。 |
| E3 | 由多个部分信号推导的高置信推断，需后续验证。 |
| U | 未运行、未联调、未真机验证或证据不足。 |

### 1.3 限制

- 本次遵守只读纪律，**没有复跑任何测试**。因此“测试文件覆盖某场景”是 E1，“测试已通过”只按 PoC/设计报告标 E2。
- 当前工作树未提交，不能把当前行为归因于 HEAD `802932d`；M4 前必须在单一干净 commit 上复现基线。
- 07 的 alpha.3 PoC 使用 mock 模型，验证了 84 条事件、NATS 幂等回放和 21 条 AG-UI 投影，但未验证审批、真实 bridge 断连、C7 实时分发、NATS 重启、ARM64/麒麟。证据：`07-alpha3事件接缝PoC报告.md:7-9,26-68,101-125`、`poc-alpha3-evidence/nats-result.json:1-9`。
- 09 系列中“M4”指高风险动作审批扩展，而本次提示词把 M4 定义为真实集成验收。本报告按提示词口径评审，里程碑命名需统一（见第 10 节）。

## 2. 当前架构与真相源判断

### 2.1 当前实际链路

```text
Portal / OpenAI-compatible client
-> platform-core (facade / SessionService)
-> engine-bridge
-> spawn: node <dsh>/lib/bin.js --patch ... --profile headless --json -
-> DSH native session log + headless NDJSON projection
-> bridge captureCanonical()
-> memory store 或 NATS JetStream
-> C7 normalize -> AG-UI projector -> SSE
```

证据：`docs/engine-api-contract.md:15-35`、`packages/engine-bridge/src/runner.ts:580-595,660-673,807-915`、`packages/platform-core/src/c7/c7.service.ts:16-23`。

### 2.2 正确的真相源分层

| 数据 | 应为唯一真相 | 当前状态 |
|---|---|---|
| DSH 原生会话事实 | DSH Session log / `session/event` | 存在，但 bridge 主要消费 lossy `--json` projection。 |
| 平台 canonical 会话历史 | NATS JetStream `DSH_SESSIONS` | 代码存在，交付链未接通；schema 与 shared 不完全一致。 |
| 会话归属/授权 | PG `session_binding`；NATS KV 仅可重建投影 | 设计已冻结；当前为进程内 Map。 |
| C7 snapshot/state/cursor | NATS canonical 历史的只读投影 | 代码存在；内存态，重启依赖 replay。 |
| AG-UI | canonical 事件的对外投影 | 代码存在；审批恢复路径不完整。 |
| 组织成员 | PG `org_membership` | P-01 已拍板；本评审未发现完整运行时实现证据。 |

### 2.3 生态适配结论

- **顺的部分**：没有要求修改 DSH agent-loop 核心；使用官方 headless profile 和 loader patch；event-seam 通过 Cordis effect/on 注册；NATS 与 C7 放在平台侧，没有把平台状态写回 DSH 核心。
- **不顺的部分**：bridge 仍把 headless `--json` 当 canonical 源；event-seam 默认丢弃；C7 normalize 承担了第二套 schema 兼容；版本、运行时和部署物料多轨漂移。
- **阻塞的部分**：NATS 交付缺件、会话归属无持久化、非 root/只读根/NetworkPolicy 未实现、alpha.3 当前代码未在 ARM64/麒麟/离线环境做真实集成。

## 3. 对提示词三项已知阻断的复核

| 提示词所述阻断 | 当前工作树复核 | 结论 |
|---|---|---|
| 取消双终态 | `run.cancel.requested/accepted` 在 projector 中均为非终态；C7 测试覆盖 requested + finished(cancelled)、cancel 后 error、迟到 accepted。证据：`packages/shared/src/ag-ui/projector.ts:412-421`、`packages/platform-core/src/c7/session-store.test.ts:393-459`。 | **当前未复现；应保留为回归门，不再列为开放 P0。** |
| UTF-8 payload 预算不一致 | shared 与 bridge 均为 16 KiB 总 payload、8 KiB 单字符串，按 UTF-8 bytes。证据：`packages/shared/src/events/validation.ts:90-91,146-147,243-247`、`packages/engine-bridge/src/canonical-payload.ts:13-18,65-72`。 | **预算已一致；但存在另一个真实 UTF-8 缺陷：stdout/stderr 分块独立解码会损坏跨 chunk 多字节字符，见 F-11。** |
| 游标分页跳过同一 canonical 事件的后续 AG-UI 帧 | `delta()` 按 canonical sequence 分组，单事件超 limit 也整组返回；`deltaBySequence()` 同样不拆事件，测试已覆盖。证据：`packages/platform-core/src/c7/session-store.ts:289-387`、`packages/platform-core/src/c7/session-store.test.ts:263-294,461-496`。 | **当前未复现；应保留 cursor/sequence 契约测试。** |

## 4. 具体问题清单

### F-01（P0）事件接缝启用即丢弃，主链路仍未接线

- **事实**：patch 只配置 `enabled: true`；`apply` 在无 `onEvent` 时正常返回；`receive` 仅在 sink 存在时投递，否则归一结果丢弃。bridge 不依赖/加载 event-seam，仍解析 `--json`。
- **证据**：`packages/dsh-plugin-event-seam/cordis.patch.yml:1-5`、`packages/dsh-plugin-event-seam/src/index.js:15-33`、`packages/dsh-plugin-event-seam/src/adapter.js:278-286`、`packages/engine-bridge/package.json:14-16`、`packages/engine-bridge/src/runner.ts:580-595,827-915`。
- **影响**：所谓 canonical 主链路并没有从 DSH 原生事件产生；subagent、approval、session seq 等能力不可用。
- **建议**：通过代码型 provider/IPC 服务注入 sink，不把函数 sink 简单塞进 YAML；真实 Loader 组合测试断言四类事件最终进入 NATS。

### F-02（P0）headless `--json` 是有损投影，不能承担 canonical truth

- **事实**：上游 headless README 明确 `--json` 不是 Session log，text/thinking 来自已提交消息，非 final 字段会截断，并省略未建模事件。PoC 一次运行出现两个 native turn，而 bridge 每个 HTTP turn 生成一个平台 run，且忽略 `turn_start/turn_end`。
- **证据**：`05-规范事件骨干与AG-UI投影可行性评估.md:67-77`、`poc-alpha3-evidence/dsh.out:2-16`、`packages/engine-bridge/src/runner.ts:656-657,786-797,897-915`。
- **影响**：无法保证无损回放、原生 turn/step 归属、subagent 完整生命周期和断线补账；平台 run 与 native run/turn 语义可能漂移。
- **建议**：把 `session/event` 作为原生事实入口，把 `session/flush` 作为耐久屏障，headless JSON 仅保留为 legacy 兼容出口；增加基于官方 sessionQuery/session-controller 或受控 session log 的对账器，按 native sessionId + sourceSeq 幂等补账。不能把 fire-and-forget 回调当作持久化成功。

### F-03（P0）bridge/store/shared 存在两套 canonical schema

- **事实**：shared envelope 要求 `recordedAt/writerEpoch/payloadInline|payloadRef`，sequence 由 store 分配；bridge 自造 `eventId/schemaVersion/payload`，memory store 只补 sequence，NATS store 只补 writerEpoch。C7 normalize 再兼容 `payload`、缺省 schemaVersion、补 recordedAt/orgId、映射 `finished→success`、`callId→toolCallId`。
- **证据**：`packages/shared/src/events/types.ts:62-94`、`packages/engine-bridge/src/events/store.ts:1-12,228-237`、`packages/engine-bridge/src/events/nats-store.ts:621-626`、`packages/engine-bridge/src/runner.ts:1202-1225`、`packages/platform-core/src/c7/normalize.ts:217-246,392-471`。
- **影响**：同一事件在桥、NATS、C7 有不同合法形态；直连 bridge `/events` 的消费者与 C7 消费者行为不一致；升级时容易破坏兼容。
- **建议**：确定唯一 canonical envelope 和唯一生产者工厂；bridge 即使不运行时依赖 shared，也应使用生成/复制自同一 schema 的兼容库或契约测试，禁止 C7 静默修补生产字段。

### F-04（P0）NATS 事件链按当前交付清单不可成立

- **事实**：bridge 依赖 `nats@2.29.3`，引擎镜像不安装依赖；scheduler manifest 不注入事件存储配置；C7 默认关闭；deploy 无 NATS/Gitea/observability/NetworkPolicy/backup 清单。
- **证据**：`packages/engine-bridge/package.json:14-16`、`packages/engine-bridge/src/events/factory.ts:1-4`、`deploy/engine/Dockerfile:32-45`、`packages/scheduler/src/k8s/manifests.ts:59-83`、`config/base.yaml:247-257`、`09-09-R9部署ARM64麒麟离线备份HA迁移回滚详细设计.md:212-230`。
- **影响**：构建后可能 `MODULE_NOT_FOUND`；或退回 memory，C7 无事件；无法完成 M4 真实集成。
- **建议**：把 NATS 客户端及传递依赖纳入引擎镜像和离线闭包；scheduler/overlay 显式注入 `DSH_EVENT_STORE=nats`、URL、stream、subject、header bucket、writer 参数；启用 C7 并 fail-closed 校验；增加 stream/KV 配置守卫。

### F-05（P0）会话归属无持久化，C7 重启后 404

- **事实**：设计冻结 PG `session_binding` 为唯一真相，KV 仅投影；当前 `SessionService.handles` 和 C7 owner 都依赖进程内 Map。
- **证据**：`09-AaaS目标态详细设计总纲.md:89-98`、`packages/platform-core/src/session/session.service.ts:23-25,57,247-250`、`packages/platform-core/src/c7/authorizer.ts:17-22,46-53`、`09-03-R3会话事件NATSC7持久执行详细设计.md:276-277`。
- **影响**：platform-core 重启后无法授权已有会话；无法满足会话恢复、审计定责和 P-01 组织成员真相源要求。
- **建议**：先实现 PG session_binding 的创建/查询/关闭/版本号；NATS KV 仅作 CAS 投影；C7 授权从 PG 或可信投影解析，重启可重建。

### F-06（P0）生产安全基线与模型端点配置不一致

- **事实**：部署清单无 `securityContext`、`readOnlyRootFilesystem`、`automountServiceAccountToken: false`、NetworkPolicy；引擎 Dockerfile 无 `USER`，`DSH_CWD=/root`；暖池三项 Secret 均 `optional: true`；默认 patch 硬编码公网 Ark 端点和模型。麒麟验证报告含疑似真实模型凭据。
- **证据**：`deploy/scheduler/warmpool-deployment.yaml:25-74`、`deploy/platform-core/04-platform-core.yaml:31-133`、`deploy/portal/03-portal.yaml:19-77`、`deploy/engine/Dockerfile:25-45`、`deploy/engine/patch.yml:7-23`、`麒麟ARM64验证报告-20261128.md:132`、`09-09-R9部署ARM64麒麟离线备份HA迁移回滚详细设计.md:187-204,212-239`。
- **影响**：直接违反 P-04 非 root 无例外和 R9 硬约束；物理隔离环境可能误连公网；凭据泄露风险。
- **建议**：立即轮换疑似泄露凭据并脱敏；模型端点/模型名/凭据引用全部部署配置化；非 root、只读根、drop ALL、seccomp、default-deny、Secret 必填作为发布门禁。本次不修改该报告文件。

### F-07（P1）异步 sink 在 fiber dispose 时不 drain，且无背压

- **事实**：上游 `session/event` 本身是 post-commit、fire-and-forget 的 `emit`，不等待异步 listener；当前 `onEvent` 返回 Promise 又被二次 fire-and-forget，`dispose()` 不等待已接纳投递；测试只验证 reject 被记录。上游另有并行 `session/flush` 作为耐久屏障，当前平台未使用。
- **证据**：`packages/dsh-plugin-event-seam/src/adapter.js:278-284,317-334`、`packages/dsh-plugin-event-seam/tests/adapter.test.js:357-370`。
- **影响**：fiber 卸载/HMR 时最后事件可能丢失；慢 sink 可造成无界 Promise 积压。
- **建议**：增加有界队列、停止接纳、drain、超时和失败可见性；dispose 必须等待已接纳写入完成，或明确交由持久 outbox/对账器补偿。

### F-08（P1）sensitivity 下限和事件类型 payload 校验不足

- **事实**：factory 允许显式 sensitivity 低于类型默认值；shared 校验只限制通用 JSON/白名单，不按事件类型校验必需字段；principal 凭据规则不覆盖 payload 嵌套字段。
- **证据**：`packages/shared/src/events/factory.ts:22-44,59-64`、`packages/shared/src/events/validation.ts:176-227,251-264,289-295`。
- **影响**：thinking/text/tool 事件可能被标成 public/internal；嵌套 token/password 可能进入 NATS。
- **建议**：按事件类型强制 sensitivity 下限；增加 approvalId/toolCallId 等必需字段 schema；在源端扫描/拒绝嵌套凭据，而不是只靠 C7 下游过滤。

### F-09（P1）审批中断/恢复的投影闭环不完整

- **事实**：上游审批由 `approval/request` waterfall 产生决策，并以持久 session event `approval/asked` / `approval/decided` 成对记录；平台 canonical 的 `approval.requested` 被 projector 当终态并关闭 open tools，`approval.resolved` 不支持，`tool.call.finished` 又要求匹配 open tool。bridge 未映射这两类原生审批事件，平台也无统一审批服务。
- **证据**：`packages/shared/src/ag-ui/projector.ts:412-421,643-684,777-801`、`packages/engine-bridge/src/runner.ts:807-915`、`09-02-R2策略治理审批审计错误码详细设计.md:19-26`。
- **影响**：即使未来补事件，interrupt→resume→tool result 也可能被丢弃；不能宣称支持人工审批恢复。
- **建议**：冻结“旧 run 以 approval.requested 中断、恢复开新 run、toolCallId/attempt 关联”的语义；补 AG-UI 官方 schema 和真实引擎 E2E 后再启用。最小集不含审批。

### F-10（P1）NATS 重试、fencing 和 stream 配置校验不足

- **事实**：同 eventId 在 publish/index 失败后重试，`recoverPending` 已提交并缓存旧事件，但 `appendInternal` 不重查，仍按 `lastSequence+1` 再发；`recoverPending` CAS 冲突后直接写回当前 writerId；已存在 stream 只做 info，不校验 storage/subjects/duplicate window。
- **证据**：`packages/engine-bridge/src/events/nats-store.ts:595-637,851-895,899-959`、`packages/engine-bridge/src/events/nats-transport.ts:156-185`。
- **影响**：duplicate window 内冲突、window 外同 ID 新 sequence、旧 writer 夺回、stream 配置不符合预期。
- **建议**：重试前重查 event index/stream；CAS 冲突后重新 claim/校验 epoch；fencing token 单调递增；启动时严格校验 stream/KV 配置。

### F-11（P1）run 生命周期、UTF-8 分块和正常终态等待存在缺陷

- **事实**：stdout/stderr 每个 chunk 独立 `toString('utf8')`；closeSession 先置 settled 再 await，期间新 turn 可进入；SIGTERM 后 `child.killed=true`，超时分支跳过 SIGKILL；正常 finalize 只等待 eventChain，没有 `eventWaitMs` 上限。
- **证据**：`packages/engine-bridge/src/runner.ts:336-360,438-440,723-737,991-1039,1134-1167,1240-1252`。
- **影响**：CJK/emoji 跨 chunk 变 U+FFFD；DELETE 与新 run 竞态；忽略 SIGTERM 的进程变孤儿；NATS 卡住时 supervisor 永 running、映射泄漏。
- **建议**：使用 `StringDecoder`；关闭 admission 与 drain 分离；显式跟踪 SIGTERM/SIGKILL；正常终态也必须有等待上限和可观察失败。

### F-12（P1）C7 catch-up 失败不重试，poison 可能误伤已缓冲合法事件

- **事实**：catch-up 超时/不完整只记录，不自动重排；同 sequence 先缓冲 valid、后到 poison 时，`markPoison` 覆盖 identity 并永久 quarantine，drain 仍应用 valid 但 resync 永不清除。
- **证据**：`packages/platform-core/src/c7/c7.service.ts:193-233`、`packages/platform-core/src/c7/session-store.ts:202-225,560-575`。
- **影响**：无后续消息时 session 永久 resync；合法 delta 可能长期不可用。
- **建议**：catch-up 指数退避重试；poison 与 valid identity 分开管理；提供人工/自动重建入口和持久诊断。

### F-13（P1）版本、运行时和离线 ARM64 证据漂移

- **事实**：设计基线 alpha.3/Node 24.22.3；runtime 为 rc.3；ARM64 真机报告为 alpha.2；根 engines 为 `>=24 <25`；event-seam 要求 `^24.22.3 || >=26.13.1`；k3s 验证 1.30.14 与部分文档 1.32 冲突。离线审计只证明 x86 VM 安装，ARM64 真机离线复装未验。
- **证据**：`09-AaaS目标态详细设计总纲.md:132-142`、`docs/local-engine-runtime.md:15-25`、`麒麟ARM64验证报告-20261128.md:19-26,117-123`、`package.json:6-9`、`packages/dsh-plugin-event-seam/package.json:6-8`、`docs/offline-package-coverage-20261125.md:17-24,77-89`。
- **影响**：无法证明当前代码与目标 DSH 版本兼容；升级可能无声破坏事件/loader/session 契约。
- **建议**：建立唯一 release manifest，锁定 DSH、Node、pnpm、k3s、NATS、镜像 digest、SBOM 和离线物料；alpha.3 当前代码在麒麟 ARM64 上重跑完整链路。

### F-14（P2）文档、代码和里程碑命名漂移

- **事实**：05 仍写 bridge 断连 `abortSession`，当前代码已 detach；R3 仍写 NATS RTO/RPO 未定，P-04 已拍板；09-12 部分状态早于 P-01～P-06 回写；M4 在提示词和 09 中含义不同。
- **证据**：`05-规范事件骨干与AG-UI投影可行性评估.md:59-65`、`packages/engine-bridge/src/runner.ts:442-457`、`09-03-R3会话事件NATSC7持久执行详细设计.md:1285-1295`、`09-决策追踪表.md:101-114`、`09-12-测试与验收交叉评审.md:619-636`。
- **影响**：实施和验收可能按旧文字施工或误报里程碑状态。
- **建议**：以当前代码和已拍板决策为准；建立文档-代码 crosswalk；统一 M3/M4 命名。

## 5. DSH 内部 API 依赖与升级风险

| 依赖面 | 当前方式 | 风险 | 现在应固定的边界 |
|---|---|---|---|
| Cordis 事件钩子 | `ctx.on/ctx.effect`，无内部包导入 | 低到中：机制正确，但事件名和 payload 为 pre-stable | 四钩子名称、emit 模式、payload fixture、未知事件策略、dispose/drain 契约。 |
| `session/event` | event-seam 可订阅，bridge 未接 | 高：session 格式和事件字段升级会直接影响 canonicalizer | session 格式版本、native sessionId、seq/time/data/surfaceOp、batch append、post-commit/fire-and-forget 语义。 |
| assistant-stream | 插件读取 frame | 高：attemptId/revision/turn/step/index/outcome 为核心关联键 | frame 状态机、revision/index 去重、committed end 的 sourceSeq、禁止序列化 Agent 对象。 |
| subagent | 插件读取 start/end | 中高：rc.3 与 alpha.3 的 parentSessionId 等字段可能不同 | runId/parentSessionId/childSessionId/provider/stopReason 映射；子会话事件归属。 |
| approval | 当前未接 | 高：事件名、命令入口和恢复语义未冻结 | asked/decided 或实际官方事件名、answerer、interrupt/resume、新 run 与 toolCallId 关联。 |
| loader/profile/patch | 官方 headless + `--patch` | 中：patch 顺序、包解析、离线包和同名插件会影响启动 | 插件包 exports/peer range、patch id/name、合并顺序、缺插件 fail-closed、禁止任意 JS 配置。 |
| headless CLI | `node lib/bin.js --profile headless --json -` | 中高：CLI argv 和 JSON projection 属兼容面，不是无损协议 | 仅作为 legacy 出口；固定 argv 契约测试；canonical 不依赖 JSON projection。 |
| SDK/Host | 当前未使用 | 中：未来接入不能绕过 adapter | 定义 `EngineProcessAdapter`，SDK/Host/headless 差异留在适配层，平台业务不直连内部对象。 |
| session 持久化 | DSH 自管，PVC/目录 | 高：Pod 重建后 session 恢复与 active run 语义易混淆 | 明确“事件可回放≠任务可续跑”；重启后旧 run 标记 interrupted/failed，允许新 run resume。 |

**总体判断**：当前没有直接 import DSH 内部实现是优点；真正风险是“无类型、无版本契约地依赖 pre-stable payload 字段和 CLI projection”。这比直接依赖内部类更隐蔽，但升级破坏面更大。

### 5.1 上游契约核验（E2）

- **启动与 loader**：受支持的 Node 应用必须通过 `dsh --profile` 启动；bundle → profile → home patch → `--patch` 有序叠加，patch 按 id 整块替换配置或插入新行。当前 bridge 使用 headless profile 的方向正确，但必须冻结 patch 顺序和整块替换语义。证据：`.src-probe/dsh-src-0.2.3-alpha.2/docs/architecture.md:15-25,41-47`。
- **Cordis 事件语义**：`emit` 不等待 listener，`parallel`/`serial` 才等待；dispatch mode 是公开契约。当前 event-seam 依赖 `session/event` 的 `emit` 语义，必须自行承担有界队列、drain 和补偿。证据：`.src-probe/dsh-src-0.2.3-alpha.2/docs/cordis-primer.md:17-27`。
- **session/event 与耐久性**：`session/event` 是 post-commit、fire-and-forget；batch 全部提交并更新 surface 后才按序通知，observer 失败被包含；真正的耐久屏障是并行 `session/flush`。证据：`.src-probe/dsh-src-0.2.3-alpha.2/packages/core/session/src/index.ts:73-93,499-507,578-615`。
- **seq/offset/cursor**：`SessionSeq` 是已有事件位置或包含式 watermark；`SessionLogOffset` 是 gap/prefix/read boundary，可等于事件数；cursor 可以是 `-1`。平台 canonical sequence 不能与 native seq 混用。证据：`.src-probe/dsh-src-0.2.3-alpha.2/packages/core/session/src/types.ts:32-66`。
- **未知事件**：未知 type 默认 required-on-read，必须拒绝重建；只有 `ignorable: true` 可保留跳过。当前 C7 对未知 canonical type 一律 poison 的策略需要与 schemaVersion/minor 规则对齐。证据：`.src-probe/dsh-src-0.2.3-alpha.2/packages/core/session/src/types.ts:513-535`。
- **V4 不是冻结白名单**：V4 已发布，但同版本仍可增加兼容字段；alpha.3 的 V4 新增 `origin: 'side'`、`delegationDepth`、`agentPreset` 等语义，架构文档还新增 ToolStep/inbox 描述。不得按“V4”硬编码事件白名单。证据：`.src-probe/dsh-src-0.2.3-alpha.2/docs/session-format-status.md:20-24,31-49`；alpha.3 HEAD `packages/core/session/src/types.ts:90,112-144`、`docs/architecture.md:92,112-122`。
- **assistant-stream**：它是进程本地 start/chunk/end 流；完整 message/attempt 先提交，再发 committed end。硬进程丢失发生在 settlement 前时，没有可恢复的 live stream，只能从持久 assistant/message/attempt 重建。证据：`.src-probe/dsh-src-0.2.3-alpha.2/docs/architecture.md:112-134`、`.src-probe/dsh-src-0.2.3-alpha.2/packages/api/session-controller/README.md:62`。
- **approval**：`approval/request` 是 waterfall，`approval/asked` / `approval/decided` 是持久审计对；outcome 为 `allowed-once | rejected | cancelled | unavailable`，`unavailable` 必须 fail-closed。证据：`.src-probe/dsh-src-0.2.3-alpha.2/packages/interaction/user-approval/src/types.ts:28-59,78-91`。
- **subagent**：`subagent/start` / `subagent/end` 是 `emit`，alpha.2 起 info 带 `runId/provider/id/parentSessionId/local`，end 带 stopReason 和可选 lastAssistantMessage。证据：`.src-probe/dsh-src-0.2.3-alpha.2/packages/subagent/subagent/src/index.ts:155-168`、`.src-probe/dsh-src-0.2.3-alpha.2/packages/subagent/subagent/src/manager.ts:944-952,1123-1129`。
- **SDK 限制**：TypeScript/Python SDK 共享换行 JSON-RPC，但协议无版本协商、无 cancel/session-close 方法，question wait 为进程本地；receipt 不能当执行结果。证据：`.src-probe/dsh-src-0.2.3-alpha.2/packages/sdk/README.md:6-31`、`.src-probe/dsh-src-0.2.3-alpha.2/packages/sdk/protocol/README.md:137-146`。

## 6. 必须现在固定的 DSH 契约与适配边界

| # | 契约 | 现在冻结的理由 | 可后置部分 |
|---|---|---|---|
| C-01 | DSH/Node/pnpm/k3s/NATS/镜像 digest 唯一版本 | 不复现则无法证明任何兼容性 | 升级到下一版本的方法可后置，但当前 pin 必须固定。 |
| C-02 | 插件包名、exports、peer range、patch id/name | loader 解析和离线交付依赖它 | 插件市场、动态安装后置。 |
| C-03 | 四钩子签名、emit 模式、payload fixture；approval 使用 `approval/asked/decided` 持久事件 | canonicalizer 的直接输入 | 新事件类型可增量添加。 |
| C-04 | native sessionId/run/turn/step/attempt/subagent ID 映射 | 防止第二套身份和错误归属 | 子智能体树 UI 后置。 |
| C-05 | 唯一 canonical envelope、schemaVersion、store 分配字段 | 避免 bridge/NATS/C7 三套 schema | 新字段可选增量。 |
| C-06 | native seq/offset/cursor 与 canonical sequence/sourceSeq/revision/index 语义 | 幂等、回放、去重和分页的基础 | 大规模优化后置。 |
| C-06a | `session/flush` 耐久屏障与 native session 对账 | fire-and-forget 回调不能证明持久化 | 持久执行/checkpoint 后置。 |
| C-06b | V4 同版本兼容、unknown required/ignorable、future 拒绝 | alpha.3 仍为 V4 但新增字段，白名单会误杀 | 新版本升级 PoC 后置，当前规则现在冻结。 |
| C-07 | run/turn 状态机和唯一终态；assistant settlement 先于 committed end | 取消、错误、审批中断和崩溃恢复都依赖它 | 审批业务实现后置，语义先冻结。 |
| C-08 | HTTP detach/cancel/DELETE/interrupt/resume | 防孤儿进程、双终态和错误杀 run | 交互 UI 后置。 |
| C-09 | `approval/request` waterfall、`approval/asked/decided` 映射、toolCallId 跨中断恢复关联 | 否则审批恢复后 tool result 丢失或绕过上游策略 | 高风险工具后置。 |
| C-10 | NATS subject/stream/KV/lease/fencing/Msg-Id | 事件底座不可逆 | 集群 HA 后置，单点契约现在固定。 |
| C-11 | C7 snapshot/delta/cursor/resync/poison | 客户端恢复和实时投影基础 | 持久 snapshot/多副本后置。 |
| C-12 | AG-UI 字段、敏感级、interrupt 顺序 | 对外 wire 契约 | 高级 UI 后置。 |
| C-13 | org/principal/sensitivity 下限和凭据规则 | 安全边界不能下游补救 | 多组织硬隔离后置，orgId 贯穿现在做。 |
| C-14 | 错误码和 retryable 语义 | 前端重试与运维定位依赖它 | 新领域错误码可注册式增加。 |
| C-15 | headless/SDK/Host 适配接口 | 防平台业务直连 DSH 内部对象 | SDK/Host 具体实现后置。 |

## 7. 当前 M1/M2 代码处置建议

| 组件 | 保留 | 调整 | 暂停 |
|---|---|---|---|
| shared canonical events/AG-UI | envelope 思路、ULID/工厂、投影与安全过滤分层、预算常量、cursor 分组测试 | 统一生产者为同一 schema；sensitivity 下限；按类型 payload schema；移除/隔离 `usage.recorded` 于会话流之外 | 新增事件类型和高级投影 |
| event-seam | Cordis effect/on 模式、稳定 Agent 身份提取、四钩子归一框架 | 注入真实 sink；有界 drain；peer range；真实 Loader/HMR 测试；alpha.3 fixture | 在未接线前扩展 approval/subagent UI |
| engine-bridge | RunSupervisor 与 HTTP sink 解耦、显式 cancel、NATS store 骨架、legacy 回退 | 接 event-seam；统一 canonical；Native session 对账；修复 UTF-8/delete/SIGTERM/终态等待；NATS 重试/fencing | 新工具协议、新运行形态 |
| platform-core C7 | 只读投影、sequence buffer、snapshot/delta/cursor、AG-UI SSE、fail-closed 方向 | 持久 session owner；catch-up 重试；poison 重建；schema 兼容策略；真实 NATS E2E | 多副本、持久 snapshot、复杂会话树 |
| scheduler/deploy | k3s 清单骨架、探针、资源限额 | 停暖池扩张，迁移 session-pod；NATS 配置/清单；非 root/只读根/NetworkPolicy；digest/SBOM；端点配置化 | 暖池新功能、HA/自动扩缩容 |
| 门户/桌面 | 现有 OpenAI 兼容回归集 | Web 先做最小聊天/重连/取消；桌面本地引擎仅保留开发态 | 桌面生产化、复杂管理台、插件工作台 |

## 8. 风险台账

| ID | 风险 | 概率 | 影响 | 触发条件 | 缓解措施 | 责任角色 |
|---|---|---|---|---|---|---|
| R-01 | canonical 事件实际未从原生接缝产生 | 高 | 阻断 | 按当前 patch/deploy 启动 | 接线 event-seam，真实 Loader→NATS E2E，native session 对账 | 运行时/平台负责人 |
| R-02 | 两套 schema 导致升级破坏 | 高 | 高 | bridge/NATS/C7 任一升级 | 唯一 schema、契约测试、C7 禁止静默补字段 | 架构/平台负责人 |
| R-03 | NATS 交付缺件或配置缺失 | 高 | 阻断 | 按当前镜像/清单部署 | 依赖入镜像、离线闭包、配置守卫、部署冒烟 | SRE/运行时负责人 |
| R-04 | 会话归属重启丢失 | 高 | 高 | platform-core 重启/Pod 重建 | PG session_binding + KV 投影 + 恢复演练 | 平台/数据负责人 |
| R-05 | 非 root/只读根/网络隔离不达标 | 高 | 阻断生产 | 生产发布 | R9 硬门、PSA、default-deny、镜像修复 | SRE/安全负责人 |
| R-06 | 版本漂移与上游 pre-stable 变更 | 高 | 高 | DSH/Node/k3s 升级 | release manifest、pin、兼容矩阵、升级 PoC、回滚物料 | 架构/运行时负责人 |
| R-07 | 凭据泄露或误连公网端点 | 中 | 严重 | 报告/镜像/配置被复制或部署 | 立即轮换、脱敏、端点配置化、egress allowlist、Secret 必填 | 安全/部署负责人 |
| R-08 | 异步 sink/进程退出丢事件 | 中 | 高 | HMR、取消、Pod 终止、慢 NATS | 有界 drain、outbox/对账、终止宽限期、故障注入 | 运行时负责人 |
| R-09 | NATS 重试/fencing 导致序号污染 | 中 | 高 | publish/index 失败、双 writer、租约接管 | 重试重查、epoch fencing、stream 校验、真实多写者测试 | 运行时/QA |
| R-10 | C7 poison/catch-up 永久 resync | 中 | 中高 | 未知事件、乱序、consumer reset | 重试、分离 poison/valid、重建 API、诊断指标 | 平台/QA |
| R-11 | 审批/subagent 提前实现后返工 | 中 | 高 | 在契约未冻结前并行开发 | 最小集排除；先冻结事件/状态机，再 shadow 实现 | 架构/产品负责人 |
| R-12 | 把单测/PoC 当真实集成 | 高 | 高 | 里程碑汇报或发布 | TG-09 干净 commit 基线；M4 Gate 证据签字；未验项单列 | QA/项目负责人 |

## 9. M4 前置 Gate 与 Go/No-Go

> 本节 M4 按本次提示词定义为“真实集成验收”。

| Gate | 必须证据 | 当前状态 |
|---|---|---|
| G-ECO-01 版本与物料 | 唯一 release manifest；DSH/Node/pnpm/k3s/NATS digest；SBOM；离线包校验和；上一版回滚物料 | 不通过：多版本漂移，物料不完整。 |
| G-ECO-02 官方扩展点组合 | alpha.3 真实 Loader 加载 event-seam + headless profile；四钩子事件入 NATS；HMR/dispose/drain 测试 | 不通过：插件单测/PoC 有，主链接线无。 |
| G-ECO-03 Canonical 契约 | 唯一 envelope；native ID 映射；sequence/sourceSeq；sensitivity 下限；类型 schema；V4 同版本/unknown required/ignorable/future 策略 | 不通过：dual schema，校验不足。 |
| G-ECO-04 生命周期 | detach/cancel/DELETE/进程退出/正常终态超时；无孤儿、无双终态、UTF-8 中文/emoji 跨 chunk 无损 | 部分：取消/游标已修复；F-11 未关闭。 |
| G-ECO-05 NATS 可靠性 | 依赖与配置交付；stream/KV 校验；同 ID 重试；双 writer/fencing；断网/重启/回放 | 不通过：交付与可靠性缺口。 |
| G-ECO-06 C7/AG-UI | snapshot/delta/cursor、SSE 断连、poison/catch-up、官方 schema、敏感字段不泄漏 | 部分：单测较全，真实 E2E 无。 |
| G-ECO-07 身份与会话恢复 | PG org_membership/session_binding；C7 重启授权；跨用户/跨 org 拒绝；无匿名回退 | 不通过：内存 Map。 |
| G-ECO-08 部署安全 | 非 root、只读根、drop ALL、seccomp、SA token、default-deny、Secret 必填、无公网默认端点 | 不通过。 |
| G-ECO-09 ARM64/麒麟/离线 | 当前 alpha.3 代码在麒麟 ARM64 干净环境离线安装、启动、工具调用、NATS/C7/UI 全链路 | 不通过：现有真机报告为 alpha.2 且范围有限。 |
| G-ECO-10 恢复与回滚 | 五类有状态组件备份恢复；RTO 4h/RPO 1h 实测；Pod/平台重启恢复；回滚不删事件 | 不通过。 |
| G-ECO-11 验收追溯 | 干净 commit 复现 M1/M2 基线；AC→Gate→证据 crosswalk；P0 无签字例外 | 不通过：当前工作树未冻结，未复跑。 |

**Go/No-Go 判定**：

- **当前 M4：No-Go。**
- **继续开发：Conditional Go**，但范围必须收敛到第 9 节 Gate 的 P0 修复和最小闭环。
- **试点/生产：No-Go**，直到 G-ECO-01～G-ECO-11 全部有可复现证据。

## 10. 需要负责人拍板或确认的事项

### D-ECO-01：统一 DSH 运行时基线

- **背景**：设计/PoC 为 alpha.3，runtime 为 rc.3，ARM64 报告为 alpha.2；事件字段和 loader 行为已出现差异。
- **可选方案**：A：以 alpha.3 为唯一基线并补当前代码的 ARM64/麒麟验证；B：回退 rc.3 并重做事件接缝；C：双轨并行。
- **推荐方案**：A。C 会直接导致契约和交付双轨，不建议。
- **影响**：决定事件 fixture、插件 peer range、镜像和离线包。
- **截止点**：WP-00 契约冻结前。

### D-ECO-02：最小可用集的工具范围

- **背景**：无工具只能做聊天演示；复杂 MCP/四库/审批会放大最小集。
- **可选方案**：A：一个内置只读工作区读取/检索工具；B：一个内部知识库检索工具；C：最小集不开放工具。
- **推荐方案**：A，依赖最少且能验证工具事件、权限和沙箱；知识库检索放到下一增量。
- **影响**：决定工具网关、manifest、沙箱和验收范围。
- **截止点**：最小集范围冻结前。

### D-ECO-03：最小可用集的客户端与运行形态

- **背景**：仓库同时存在 Web/portal、desktop 本地引擎和暖池/session-pod 路线。
- **可选方案**：A：Web 门户 + headless + session-pod；B：desktop 本地引擎优先；C：继续暖池。
- **推荐方案**：A；desktop 保留开发态，暖池按 04 M-03 迁移，不在最小集继续投入。
- **影响**：决定调度、身份、恢复和部署工作量。
- **截止点**：WP-00 结束前。

### D-ECO-04：模型提供方凭据的引擎边界表述

- **背景**：R1 写引擎不接收 `token/secret`，R7 又要求模型凭据通过 Secret/env 注入；当前 bridge 向子进程透传 `DOUBAO_API_KEY`。
- **可选方案**：A：明确区分“用户/工具凭据禁入引擎”和“模型提供方部署 Secret 可注入引擎”，并做环境/日志扫描；B：引入 sidecar/代理持有模型凭据（增加组件，且需避免变相模型网关）；C：其他部署方认可的工作负载身份方案。
- **推荐方案**：A，符合 P-05“平台不托管、部署配置消费”的最小实现。
- **影响**：决定安全扫描、Secret 挂载和 R1/R7 文档口径。
- **截止点**：G-ECO-08 安全门前。

### D-ECO-05：里程碑命名统一

- **背景**：提示词 M4=真实集成验收；09 文档 M4=高风险审批扩展。
- **可选方案**：A：保留提示词 M4 为真实集成验收，审批扩展改称独立里程碑；B：采用 09 的 M4，另设真实集成验收编号。
- **推荐方案**：A，避免本次评审与项目汇报错位。
- **影响**：Gate、状态报告和验收签字引用。
- **截止点**：下次里程碑状态更新前。

## 11. 未验证项

1. alpha.3 当前 event-seam + bridge + NATS + C7 + Portal 的真实端到端集成。
2. `session/event` 在真实 batch append、post-commit、fire-and-forget 条件下的完整性，`session/flush` 耐久屏障，以及漏事件后的 native session 对账。
3. approval asked/decided → command → resume → tool result 的真实引擎闭环。
4. NATS 真实重启、断网、consumer reset、双 writer、租约接管、retention 截断和备份恢复。
5. C7 真实 SSE 背压、代理超时、客户端重连、poison 后重建。
6. 当前 alpha.3 代码在麒麟 ARM64、k3s、非 root、只读根、离线环境下的全链路。
7. 整体 RTO 4h/RPO 1h 及逐组件恢复演练。
8. 真实外部模型端点的协议、TLS、凭据、usage 和网络 allowlist。
9. 门户 UI 的取消、错误、重连、恢复会话和权限负向验收。
10. 单一干净 commit 上的 M1/M2 测试基线复现。

## 12. 最终结论

当前项目的 DSH 生态路线**不需要推倒重来**：官方 headless/Cordis 扩展点足够支撑最小闭环，NATS/C7/AG-UI 的分层方向也正确。但当前实现仍处于“代码骨架 + 单测/PoC”阶段，存在事件接缝未接线、双 schema、NATS 交付缺件、会话归属内存化、生产安全与版本物料未闭合等 P0。

因此，**当前不具备 M4 真实集成验收条件，也不具备试点/生产条件**；可以在负责人确认上述口径后，按“先止血、再冻结契约、再打通一条端到端最小集、最后做真实集成与生产硬化”的顺序继续开发。
