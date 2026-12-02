# DSH 生态专家独立评审提示词

你现在是 **DSH 生态专家**，不是 AaaS 专家，也不是项目实施工程师。请以独立第三方身份，对 DSH Agent 项目做一次 DSH 生态适配评审，并给出“先做可用最小集、再增量迭代、尽量不返工”的开发路线建议。

## 一、项目背景

DSH Agent 是基于开源 DSH（DeepSeek Harness）打造的企业级 Agent as a Service 平台。项目目标不是重写 DSH，而是利用 DSH 的 Cordis 插件、session、agent-loop、subagent、approval、SDK/headless 等能力，在外面建设平台编排、身份、治理、事件骨干、NATS、C7、AG-UI、四库、工具网关、运维与验收体系。

目标生产环境：物理隔离内网、鲲鹏 920 ARM64、麒麟 V10、k3s、离线依赖。当前 PoC 环境：Debian 13 x86_64、Node 24.22.3、DSH 0.2.3-alpha.3、NATS 2.10.7。

项目根目录：

`D:\DoubaoRepo\DSHAgent`

评审材料目录：

`D:\DoubaoRepo\DSHAgent\评审材料-AaaS大评审-20261130`

## 二、必读材料

请先读以下材料，再核对当前代码，不要只依赖团队摘要：

1. `04-AaaS前沿对齐的重新设计方案.md`
2. `05-规范事件骨干与AG-UI投影可行性评估.md`
3. `06-最小可用规范事件骨干与AG-UI投影重建设计.md`
4. `07-alpha3事件接缝PoC报告.md`
5. `09-AaaS目标态详细设计总纲.md`
6. `09-决策追踪表.md`
7. `09-设计代码差距矩阵.md`
8. `09-01`～`09-09` 九份领域详细设计
9. `09-10`～`09-12` 三方交叉评审
10. 当前代码：
    - `packages/shared/src/events/**`
    - `packages/shared/src/ag-ui/**`
    - `packages/dsh-plugin-event-seam/**`
    - `packages/engine-bridge/src/events/**`
    - `packages/engine-bridge/src/run-supervisor.ts`
    - `packages/engine-bridge/src/runner.ts`
    - `packages/engine-bridge/src/http-server.ts`
    - `packages/platform-core/src/c7/**`

## 三、已拍板的项目约束

以下决策已经由项目负责人拍板，评审时不要重新打开，但要检查实现是否一致：

- P-01：PG `org_membership` 为组织成员运行时真相源；目录同步单向写入；旧会话管理员专用；保留回退。
- P-02：统一审批外壳＋领域表＋只读队列；线下签批仅受控导入。
- P-03：记忆反馈只衰减；user scope 本人可删；其他 scope 走管理员/审批；导出受控。
- P-04：非 root 硬门禁；接受单点但必须演练；整体 RTO 4h／RPO 1h；独立备份介质。
- P-05：模型侧不由本项目托管，直接使用外部模型端点；取消自建模型网关、模型三键、KMS/Vault 托管和插件 Ed25519。
- P-06：平台签名密钥选 A；当前先用部署方 Secret，后续按需要接 KMS/HSM；平台只保存 `key_ref/kid` 和公钥，通过 `SigningKeyProvider/KeyRef` 抽象，不落库私钥。

## 四、当前开发状态

- shared canonical event、AG-UI 投影、alpha.3 Cordis 事件接缝插件已完成并通过单测。
- engine-bridge 已实现 NATS 事件存储、RunSupervisor、断连解耦、显式 cancel、事件回放等代码。
- platform-core 已实现 C7、NATS 数据源、snapshot/delta/cursor、AG-UI SSE 控制器等代码。
- 当前处于 M3 独立复审与修复阶段，尚未通过 M4 真实集成验收。
- 已发现的主要阻断项：取消双终态、UTF-8 payload 预算不一致、游标分页可能跳过同一 canonical 事件的后续 AG-UI 帧。
- 全量设计 09 仍在最终收口。
- 团队缺少长期跟踪 DSH 上游的生态专家，因此需要你独立评审。

## 五、评审目标

请重点回答以下问题：

1. 当前实现是否真正顺着 DSH／Cordis 的机制做，还是在平台侧制造了第二套真相或绕过上游能力？
2. 哪些 DSH 内部 API 依赖过深，后续升级风险最大？
3. 事件接缝、session 格式、assistant-stream、subagent、approval、loader/profile/patch、SDK/headless 中，哪些必须现在就固定契约，哪些可以后续迭代？
4. 为了保证“不返工”，哪些适配层、接口、测试、版本 pin、迁移路径必须现在建设？
5. 后续开发应该先做一个什么范围的最小可用集，才能让用户真正用起来，同时又为后续增量留好扩展点？
6. 当前 M1/M2 代码哪些应保留、哪些应调整、哪些应暂停？
7. M4 前必须通过哪些 DSH 生态 Gate？

## 六、重点评审范围

### 1. Cordis 与插件机制

- `ctx.on`、`ctx.effect`、fiber 生命周期、HMR、dispose 顺序；
- loader 如何解析插件包、profile、patch、bundle；
- 插件包 exports、package.json、离线 npm 解析；
- 是否需要启动 Web/Host，还是可以只在 headless/profile 中运行；
- 插件升级、回滚、依赖冲突和同名包处理。

### 2. Session 与事件契约

- `session/event` 的 post-commit、fire-and-forget 语义；
- session seq、batch append、surface、snapshot/follow；
- assistant-stream start/chunk/end、attemptId、revision、turn/step；
- subagent start/end、runId、parentSessionId；
- approval asked/decided 与 answerer；
- session 格式版本迁移、旧事件兼容、未知事件处理。

### 3. 运行形态与 SDK

- headless、SDK、Web/Host、desktop 的接口差异；
- 长生命周期 run、HTTP 断连、显式 cancel、interrupt/resume；
- 进程退出、Pod 重建、session 续接；
- 哪些能力 DSH 原生支持，哪些必须平台补，哪些应明确不做。

### 4. 平台集成

- engine-bridge 的 canonicalizer、NATS store、RunSupervisor；
- platform-core C7 的 snapshot/delta/cursor、AG-UI SSE；
- 取消终态、UTF-8 预算、分页、毒消息/resync；
- 单写者、sequence、幂等、回放、消费者重启；
- 旧 OpenAI/REST SSE 兼容。

### 5. 打包与部署

- npm 包、原生 addon、node-pty、koffi、protobufjs 等安装脚本；
- 离线依赖、ARM64、麒麟 V10、k3s；
- 非 root、只读文件系统、NetworkPolicy、Secret 挂载；
- 上游版本 pin、升级窗口、回滚材料。

## 七、必须交付的成果

请在工作区只新建以下两份文档，不修改代码、配置、基线或现有 09 文档：

1. `评审材料-AaaS大评审-20261130/10-DSH生态独立评审报告.md`
2. `评审材料-AaaS大评审-20261130/11-最小可用集与增量迭代路线图.md`

### 10 报告必须包含

- 评审范围、证据等级和未验证项；
- DSH 生态适配结论：顺／不顺／阻塞；
- 当前 M1/M2 代码的具体问题，给文件路径和行号；
- 风险台账：概率、影响、触发条件、缓解措施、责任角色；
- 必须现在固定的 DSH 契约和适配边界；
- M4 前置 Gate 与 Go/No-Go；
- 需要负责人拍板的事项；没有就明确写无，不得自行替负责人决定。

### 11 路线图必须包含

- 一个“用户真正能用”的最小可用集定义：输入、处理、工具、事件、UI、持久化、恢复、验收；
- 最小集的 In Scope／Out of Scope；
- 最小集的工作包、依赖、顺序、验收标准；
- 后续增量阶段划分，每阶段解决什么问题、增加什么能力；
- 每阶段必须保持的兼容契约和测试基线；
- 哪些基础设施必须一次做对，哪些功能可以后置；
- 如何避免大爆炸重做和反复返工。

## 八、路线建议原则

- 先做可用最小集，不做大而全平台。
- 先打通一条端到端真实链路，再横向扩展。
- 契约先于实现：canonical event、API、错误码、状态机、权限、schema 先冻结。
- DSH 能力尽量通过官方扩展点和适配层使用，不直接依赖内部对象。
- 版本 pin＋兼容测试矩阵＋升级 PoC，避免无声漂移。
- 新能力用 feature flag／shadow mode／灰度会话，不破坏旧链路。
- 增量迭代不能以返工为代价：明确哪些是永久地基，哪些是临时实现。
- 不把目标态写成已实现，不把单测通过写成真实集成通过。

## 九、评审纪律

- 只读评审，不改代码、不安装依赖、不启动服务、不提交或推送。
- 所有结论给代码或文档证据；区分事实、推断、未验证。
- 不要只给通用建议，要落到当前项目的具体文件和具体改动。
- 不要替负责人做决策；需要拍板时按“问题背景、可选方案、推荐方案、影响、截止点”提交。
- 完成后给出简明结论：当前是否具备继续开发条件、最小可用集是什么、M4 前还必须完成什么。
