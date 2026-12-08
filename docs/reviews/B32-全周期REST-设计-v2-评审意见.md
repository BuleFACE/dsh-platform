# B32 v2 设计评审意见

| 项 | 内容 |
|---|---|
| 评审对象 | `docs/reviews/B32-全周期REST-设计-v2.md`（草稿） |
| 边界参照 | `docs/reviews/B33-候选范围登记.md`（仅核边界划分，不评候选项本身） |
| 评审日期 | 2026-12-08 |
| 评审方式 | 只读核对仓内代码、基线与说明书；未连测试机，运行时状态一律标「未核实」 |

## 一、总体结论

**有条件通过。** 存储口径与基线一致（DSH_HOME、/workspace 均 emptyDir，不新增持久卷，事件落 JetStream），现状陈述与代码基本相符，B32/B33 边界划分清楚；任务 DAG 无环。但存在 **2 项阻断问题**（接口—任务承接断链、会话控制器文件所有权互斥冲突），需在派单前修订设计；另有 4 项重要问题须随设计一并收口。

## 二、阻断问题（派单前必须修改）

### B1. 组织生命周期端点在接口表中列出，但任务清单无承接任务
- 证据：设计 3.5 组织行列出 `POST /v1/orgs`、`GET/PATCH/DELETE /v1/orgs/:id`（设计稿 :78）；4.2 任务表中 I09 仅「引导接口与权限词」（:135），I10 为「智能体生命周期与凭据」（:136），**无任何任务负责组织 CRUD**。
- 现状：仓内组织侧仅有 `GET|PUT /v1/orgs/:orgId/config`（`packages/platform-core/src/org/org-config.controller.ts:32`），不存在组织建/列/改/删端点。
- 后果：验收 4.4 第 1 条「纯 REST 完成建组织」无任务承接，验收不可验证。
- 要求：在任务表补一个组织生命周期任务（落点 `org/` 下控制器/仓储），或在 3.5 明确本批组织只经引导创建、其余端点移出本批并登记 B33。

### B2. 会话列表/详情路由的文件归属与「文件所有权互斥」冲突
- 证据：I07 落点含 `packages/platform-core/src/session/session.controller.ts`、`session.service.ts`（设计稿 :133）；I15 判据「列表、详情、续接可用」（:141），落点却只有 `session/session-binding.ts` 及新增迁移文件。
- 现状：会话控制器即 `session.controller.ts`（现有 internal open/close/turns，:48–86），列表/详情路由天然落在该文件；I07 已占此文件，I15 再往里加路由即违反 4.2「文件所有权互斥」（:145）。
- 要求：任务表明确划分——要么 I07 一并承接平台侧会话读路由，I15 只做归属表/状态守卫；要么把 controller 拆为读、写两个文件并在落点写清。

## 三、重要问题（派单前应修改）

### M1. seam 契约遗漏 SessionHandle 的 4 个只读属性
- 证据：基线说明书 §9.2.11（`概要与详细设计说明书-v1.9.md:1189-1197`）规定 `SessionHandle` = 4 方法 + 4 只读属性（`id`/`header`/`inheritedEventCount`/`access`）；设计 3.3.2（:61）与 I04 判据（:130）只覆盖 4 个会话级方法，未提只读属性，契约测试口径与基线不齐。
- 要求：3.3.2 与 I04 契约测试补列 4 个只读属性，或显式注明属性为透传、不进本批契约断言。

### M2. 权限词扩展会击穿现有「8 词铁律」闸门，I09 未纳入改造
- 证据：现有词表 8 词硬编码于 `identity/auth.controller.ts:30-38` 与 `identity/agents.controller.ts:510-517`，并有「第 9 个词即缺陷」装配自检（`agents.controller.ts:521-526`）与词表漂移闸门测试（`auth.controller.test.ts:140`、`agents.controller.test.ts:416-426`）。设计 3.5 约定 4 新增 `session:rw`/`plugin:rw`/`mcp:rw`（:91），风险 5 仅写「I09 附回归用例」（:194），未要求同步改两处词表常量与铁律测试。
- 要求：I09 判据补「两处词表常量 + 对应铁律/漂移测试一并更新」，否则 CI 闸门必然红。

### M3. 独立 `POST .../resume` 端点在接口表悬空
- 证据：3.5 会话行列有 `POST .../resume`（:84）；I07 判据仅「`POST /v1/sessions` 支持 `resume`」（:133），无任务实现独立 resume 端点。
- 要求：二选一——删除独立端点（续接并入 open），或在 I07/I15 判据中补上该端点的实现与验收。

### M4. 验收第 5 条「不新增持久卷」无任务承接
- 证据：验收 4.4 第 5 条（:165）要求部署清单不新增持久卷；任务表中仅 I08 触碰 `deploy/k8s/dsh23/`，其判据只写跨 Pod 续接（:134），无清单卷核查项。
- 要求：把「清单核查无新增 PVC/hostPath 卷」写入 I08 或 I17 判据。

## 四、建议项

- S1. Subject 措辞前后不一致：§二.2 写 `dsh.session.<会话id>.event`（:23，与代码 `events/nats-transport.ts:368` 一致），§3.2 表写 `dsh.session.<会话id>`（:52），漏 `.event`，建议对齐。
- S2. 包名口径：基线与现状称后端包 `dsh-session-persistence-nats`（基线 `设计基线-v1.md:2292` BL-B08；说明书 :1175），I04 落点目录为 `packages/session-persistence-nats/`（:130）。建议在 3.3.1 写明目录名与 package.json `name` 的对应，避免派发歧义。
- S3. 同类措辞残留：§9.9.5 之外，§8.5.2（说明书 :1091）与 §13.1.1（:2558）仍写「工作区本体不在 emptyDir 内」。I01 只改 9.9.5（:127），建议注明另两处为后续对齐项，或一并回改为「home emptyDir」。
- S4. 任务体量复核：I10（状态迁移 + 软删 + 凭据签发/列表/吊销 + 令牌失效）、I14（补丁渲染增量 + 插件/MCP 引用 + 发布失败闸门）单条可能超 0.5 人日，派单前按 issue 拆分口径复核。
- S5. 现状行精度：§二.1 称桥「不解析 `resume`」在 HTTP 层成立（`http-server.ts:138-149`），但 runner 层 `OpenSessionRequest.resume` 字段已存在（`types.ts:14`、`runner.ts:632-633`），仅 HTTP 未透传。建议现状行写清「HTTP 层未解析，runner 字段已在位」，避免误判为全新字段。

## 五、已核对无误的关键事实（代码/基线实证）

1. `POST /v1/sessions` 仅解析 `sessionId`/`cwd`/`env`/`agentPreset`，未读 `body.resume`：`packages/engine-bridge/src/http-server.ts:138-141,149`。
2. 续接内部路径：`runner.ts:1143-1154` `resumeSdkSession`（SDK `session/resume`）；`runner.ts:632-633` 按 `req.resume` 置 `dshSid`/`resumed`。
3. 桥侧 JetStream 事件存储在位：流 `DSH_SESSIONS`、KV `dsh_session_headers`（`config.ts:54-56`、`types.ts:145-149`、`events/nats-store.ts:327`）；subject 为 `<prefix>.<sessionId>.event`（`events/nats-transport.ts:368`）。
4. 不存在 `session-persistence-nats` / `dsh-session-persistence-nats` 包：`packages/` 下仅 desktop、dsh-plugin-agent-memory、platform-core、scheduler、shared、engine-bridge 共 6 个业务包。
5. 基线条目均存在且引用口径一致：BL-D01（`设计基线-v1.md:2334`，DSH_HOME emptyDir）、BL-D13（:2346，per-user 卷作废、一卷不加）、BL-B01（:2285，事件持久化归 JetStream）、BL-B03（:2287，NATS 唯一有状态组件）、BL-B12（:2296，profile patch 同 id 覆盖）、BL-B14（:2298，C7 不落盘与 JetStream 持久化并存）。
6. §9.9.5 现措辞为「工作区本体不在 emptyDir 内」（说明书 :1357）；I01 目标措辞「home emptyDir」与 X-06 实测结论三（`/workspace` 由独立 emptyDir 挂载、真源 Gitea，说明书 :3495）的区分一致，回改方向成立。
7. 现有权限词恰为 8 个：`auth.controller.ts:30-38`、`agents.controller.ts:510-517`；设计「现有 8 个不变」的计数属实。
8. 仓储层签发/吊销/状态迁移方法已在位、未暴露接口：`identity.repository.ts:350` `issueCredential`、`:400` `revokeCredential`、`:328` `setAgentStatus`。
9. 现状端点缺口属实：agents 仅 POST/GET 列表/GET 详情（`agents.controller.ts:366-368`）；preset 无 DELETE/archive（`preset.controller.ts:37,177,325`）；MCP 仅会话绑定（`mcp/bind.controller.ts:4-5`）；platform-core 会话仅 internal open/close/turns（`session.controller.ts:29-31,48-86`）。
10. 存储口径：设计未引入任何新持久卷；/workspace emptyDir + Gitea 真源与 BL-D09/BL-C17/BL-C18 一致。
11. B32/B33 边界清楚：异步命令总线对应 B33-C01（`B33-候选范围登记.md:14`；设计 3.7.2 :103）；会话分叉、插件运行期安装、D6/D7 对应 B33-C02～C05（登记 :20-24；设计 §五 :173-175）。

## 六、未核实事项（须真机实证，本次不作事实判定）

- §二.3 现网 dsh23 `/v1/agents`、`/v1/presets`、`/v1/auth/token` 返回 403、凭据表与预设表 0 行（运行时数据库/鉴权状态，本次未连测试机）。
- 4.1 三项前置实证：后端包被引擎配置加载注册、事件写 JetStream 后按会话读回、清空执行目录后续接读出历史。
- 风险 6 现网预设源可用性；风险 7 Gitea 物化与平台补丁两条链路的合并方式。
- I09 引导令牌 Secret / 签名密钥在测试机的启用与迁移状态（风险 3）。
