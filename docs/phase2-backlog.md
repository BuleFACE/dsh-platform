# Phase 2 待办登记（backlog）

> 本文件只做评审结论登记：**不实现、不排期、不改现有代码**。四节并列，后续按优先级取用。

---

## 〇、2026-11-23 Phase2 阻断修复落账（本轮）

> 来源：`CodeReview-Phase2.md`（基线 `cacd6a0`），修复基线 HEAD `aaa031d`。逐条红/绿证据与 file:line 见 `Phase2-阻断修复报告.md`。
> 状态口径：**已修** = 有代码 + 回归证据；**部分** = 主路径收口但仍有缺口；**未处置** = 本轮未改，不得计已修；**待复评** = 原评审团队尚未独立复核。

### 0.1 十条阻断

| 编号 | 本轮状态 | 落点 |
|---|---|---|
| BLK-1 internal 三端点零鉴权 | 已修，待复评 | `session.controller.ts` 三端点统一 `X-Internal-Token`，空值 fail-closed |
| BLK-2 主体身份可伪造 | 已修，待复评 | facade 由 API key 派生 principal；MCP 审计只走 `recordVerified`，旧直传入口已删 |
| BLK-3 断连取消不生效 | 已修，待复评 | `res.on('close')` + auditedAdapter，断连落 `CLIENT_ABORTED`、pid 退出 |
| BLK-4 四库归属缺失 | 已修，待复评 | PG provider + 归属表 + 组装/写入断言；PG `strict` 未登记也拒 |
| BLK-5 召回不复核 ctx | 已修，待复评 | `isHitInScope` 白名单 + 越界审计；真 mnemon 未接（属 ③） |
| BLK-6 恢复半写残留 | 已修，待复评 | staging + 双向核对 + size + 原子 rename + 上一代回退 |
| BLK-7 MinIO prune 吞错 | 已修，待复评 | await + 404 成功 + 5xx 墓碑 + list 跳过 + GC + failing 上报 |
| BLK-8 片段可重放 | 已修，待复评 | nonce/expiresAt/principal 入签 + FileNonceStore 一次性消费 |
| BLK-9 同会话并发 turn | 已修（进程内），待复评 | 409 `SESSION_BUSY`；**全局并发/排队未做** |
| BLK-10 open 失败池泄漏 | 已修，待复评 | open catch best-effort release 恰好一次，原始错误不被覆盖 |
| IMP-24 门闩纯内存（条件性阻断） | 已修，待复评 | StateStore `latch` 段 + 重启重建；**非 PG、多副本未验证** |

### 0.2 31 条重要项

- **已修 19**：IMP-2/3/5/6/9/10/11/12/13/14/15/16/17/23/24/25/26/29/30。
- **部分 4**：IMP-7（`upsertFor` 已收口，raw `upsert` 仍对内部开放）；IMP-8（project_id 已补，`apiKeyRef` 未解析）；IMP-18（`McpModule` 已注册，仍无 MCP 控制器/工具调用运行入口）；IMP-22（契约 §9 已同步，其他旧文档未全量重写）。
- **未处置 8**：IMP-1（审计 PG 降级）、IMP-4（占位密钥）、IMP-19（裸 `Number()`）、IMP-20（patch 固化 provider）、IMP-21（`local.env` 入库/无 dotenv）、IMP-27（暖池第二方证据）、IMP-28（askpass/HostKey/参数注入）、IMP-31（代次类型不一致）。

### 0.3 本轮不做的边界

- ③ 四库真联调（WeKnora / 准绳 / dsh-mnemon 凭据与选型）——未做，不以 mock 冒充。
- ⑤ 门户端到端接线、镜像离线供应链——未做。
- ⑥ arm64 真机验证——未做。
- 线上 VM 调度器仍 `node24-v2`，未部署本轮 scheduler 新代码；暖池仍常驻 2 / 峰值 8。

### 0.4 本轮新增/扩大的风险登记

1. `fourlib.pg.enabled=true` 时缺 `DSH__FOURLIB__PG__URL` 直接拒启；生产必须注入，不能沿用 base 的 `127.0.0.1` 占位。
2. PG 归属 `strict` 依赖 `PgOwnershipRegistry`；若部署误把 `fourlib.pg.enabled=false`，会回落内存 provider（仅本地/mock 可接受，生产不允许）。
3. `PgOwnershipRegistry` 无对外注册 API，assistant/project 归属仍靠部署/迁移种子。
4. BLK-9 只有进程内单飞；多实例并发仍需调度器粘滞与全局上限。
5. BLK-8 nonce 文件非 PG，多副本共享未验证。
6. IMP-24 门闩是 StateStore JSON，不是 PG；无 pending 超时死线。

---

## 一、后置项（架构评审 2026-11-22 登记）

1. 热 / 冷两态与静默降冷（会话空闲后降冷、按需唤醒）。
2. 并发三层策略（用户 / 实例 / 全局）+ 忙锁的完整调度策略；Phase 1 已落「单实例单活跃会话、单用户 4 / 全局 8 / 排队 8、忙锁 120s 兜底」的基础版。
3. 插件 install / activate 分离（安装与激活两段式，激活才建连）。
4. 插件与调度参数全部外置到 config + overlay（禁止常量写死）。
5. Admin Panel 协议按实际 LICENSE 复核（默认内部部署、不随交付包分发）。
6. LibreChat Artifacts 改内网自托管 bundler。
7. 上游依赖 CDN 化治理：xlsx（SheetJS）tarball 入内部 npm 源/制品库，离线流水线预置并复核哈希（**生产交付关键风险**）。
8. 门户镜像供应链：LibreChat 二开镜像离线构建与导入。
9. ARM64（鲲鹏 920 / 麒麟 V10）镜像构建与真机验证（engine / scheduler / platform-core）。
10. 调度器多副本选主与状态外置（PG），429 排队在线压测。
11. 审计深化：PG 生产化（分区/保留/连接池）、payload 脱敏规则、facade HTTP 行挂内部 sessionId、LibreChat 日志出口 webhook 正式对接。
12. SSO 实接（OIDC / LDAP）与本地测试账号下线。
13. 多轮门户会话粘滞与工具往返收敛上限补验。
14. 桥跨重启磁盘续接实证、`tool.result.name` 回传、双 `session.opened` 频次语义确认。

---

## 二、MCP 令牌增量（增量登记，本期不实现）

### 2.1 增量 1–7（编号沿用评审口径）

1. **per-turn patch 合成器**：桥在 spawn 子进程时按 turn 合成 `patch.yml`（base patch + 已授权插件 mcp 片段 + tokenRef 解析），写入 `/run/dsh/sessions/<sid>/patch.yml`（tmpfs，0600），`DSH_PATCH_PATH` 指向该文件。
2. **会话绑定端点**：`POST /v1/sessions/{sid}/bind`，记录 `tokenRef`、插件清单、`authExpiresAt`、`patchGeneration`。
3. **受限令牌派生**：按插件派生最小权限令牌；门户侧库存 hash 校验；KMS/密钥托管后置。
4. **MCP 声明片段验签**：插件声明的 mcp 片段需验签后才进入合成 patch。
5. **三级工具交集**：平台允许集 ∩ 插件声明集 ∩ 令牌授权集，取交集注册。
6. **`mcpPrincipal` 审计细化**：审计记录插件、令牌主体、工具名、调用结果；令牌不落日志。
7. **热更新语义**：插件/令牌变更**下一轮生效**（依赖 per-turn 合成），不做运行中子进程热生效与延后应用。

### 2.2 三项待拍板决策（建议已给，等用户定）

- 令牌策略：按插件派生受限令牌 / 共享令牌 + 审计。
- 库存与密钥：门户库存 hash 校验可行；KMS 后置。
- 插件端点声明：是否允许插件声明自建 MCP 端点（建议禁止）。

### 2.3 已完成的低成本验证（Phase 1 记录）

- `--patch` / `DSH_PATCH_PATH` 覆盖**生效**：两组不同 patch 下 `tool-fs` / `tool-bash` 启用状态可观测变化（`_probe/phase1/engine/patch-env-check/`）。
- DSH 0.2.1-rc.3 的 MCP 客户端为 **eager 建连**（插件激活/子进程启动即连接并发现工具），与「activate 才建连」的增量 6 意图不一致，待 DSH 版本升级后复验。

---

## 三、智能体工作区（评审 2026-11-23 登记）

### 3.1 方案摘要

- **会话语义工作区** = Pod 本地 `emptyDir`，挂载 `/workspace`；`/workspace` 为 Pod 本地 emptyDir 根，真实 `cwd = /workspace/<sessionId>`（per-session 子目录，防 release 回池后同 Pod 复用串文件）。
- 工作区三分目录：`work/`（过程文件）、`out/`（交付物）、`in/`（输入/引用）；**交付物一律写 `out/`**。
- **turn 边界为一致点**：turn 末异步打包 `/workspace` + `/root/.dsh` 会话状态（jsonl + zstd）到中心 MinIO；增量 + 代次（generation）管理。
- 打包排除：`node_modules/`、`.git/`、各类缓存；单会话快照上限 **200MB 起**（超限只同步 `out/`）。
- `out/` 产物**即时上传 artifacts**，并挂到 LibreChat 该轮消息（消息里是引用，不是文件本体）。
- **降冷重开 / Pod 漂移**：由桥按「最新完整代」恢复到新 Pod 后才返回 `engineUrl`；恢复完成前不分配会话。
- 消息上下文仍在 LibreChat MongoDB：**文字进 Mongo、文件进仓库**，靠 `conversationId` 挂钩。

### 3.2 分工

| 能力 | 归属 |
|---|---|
| 存档服务（打包 / 恢复 / 代次 / 配额 / 归档 / 排除规则） | platform-core 新组件 |
| `emptyDir` 挂载 + per-session `cwd` 注入 | 调度器清单 + 桥 + 适配器（Phase 1.x 已落地） |
| turn 末触发存档 / 恢复 / 产物上传 | 桥（engine-bridge） |
| 上传入口与产物下载展示 | LibreChat（仅收发室，不持有工作区目录） |

### 3.3 接口增补（已写入 `docs/phase1-interfaces.md`，标 **Phase 2 预留**）

- `POST /v1/sessions` 的 `cwd` = `/workspace/<sessionId>`（`/workspace` 为 emptyDir 根），删除 `/root` 默认值；close 默认保留目录，显式 `purge=1` 才删。桥不做新会话自动清扫（避免误删回池/粘滞会话），空间回收靠显式 purge 与 Pod 重建清空 emptyDir。
- `POST /v1/allocate` 响应补 `workspaceGeneration`。
- 实例状态补 `archiveStatus: idle | ok | failing`。
- 桥内部新增三个内部动作（**不进对外契约**）：turn 末存档、恢复、产物上传。
- `/root/.dsh` 的 PVC 语义重定义为：**仅引擎自身持久数据，不含用户工作区**。

### 3.4 现状核查（代码事实，方案落地范围）

- Phase 1.x 最小止损已落地：`manifests.ts` 与 `deploy/scheduler/warmpool-deployment.yaml` 双份含 `workspace` emptyDir 与 `/workspace` 挂载；桥 `config.ts` 以 `workspaceRoot`（`DSH_WORKSPACE_ROOT`，默认 `/workspace`）替代原 `DEFAULT_CWD='/root'`；`runner.ts` 拼 `<workspaceRoot>/<sid>`、建 `work/out/in`、校验 cwd 前缀、close 默认保留目录、`purge=1` 删目录；适配器 open 固定透传该 cwd。桥**不做自动清扫**：新会话 open 只建自己的目录，不删其他会话目录。
- 未落地（Phase 2）：存档/恢复/代次管理、`out/` 产物上传 artifacts、`workspaceGeneration`、`archiveStatus`。

**结论**：最小止损只动清单默认值、桥 cwd 规则与适配器透传，**不涉及 DSH 内核**；存档/恢复/产物交付仍按 Phase 2 方案另立。

### 3.5 明确不做（本期与 Phase 2 均不取）

- 共享卷 / NFS / CephFS 直接挂 Pod。
- JuiceFS / SeaweedFS（二期再做评估）。
- 改 LibreChat 文件模型（仅做收发室）。
- DSH 侧目录级权限控制。

---

## 四、运行形态扩展（2026-11-23 登记）

> 来源：外部交接《运行形态扩展-讨论结论交接说明》。本节只登记结论与现状，不派活、不排期、不改代码。

### 4.1 总口径

- **三形态共用同一份代码与产物**：本地电脑、局域网远程、云主机三形态共用一套代码与同一构建产物；差异只在 `config/<env>.yaml` 与部署方式（进程直跑 / k3s / 反代），不在代码里分叉。
- **异地调用优先同源直连**：跨网络访问优先把门户与引擎放在同源/同网段直连；不把跨网穿透式调用作为默认方案。
- **云上门户调用个人电脑引擎：先验证再决定**，不在当前范围（打洞/中继/反向隧道均未立项）。
- **桌面端维持“轻外壳 + 本地引擎管理入口”**：只做壳、启动/停止/日志/健康与打开门户，**不自研会话 UI**；会话 UI 仍由 LibreChat 承担。
- **本地形态按单用户设计**：不做多租户、不做暖池、不复刻云端隔离；单机单用户、本地进程/容器管理。

### 4.2 四条口径修正（照录，避免按旧假设派活）

1. **CORS 不存在“改配置即可”**：全 `src` CORS 命中 0；若要放开跨域，需要动 `main.ts` 的启动/中间件与 `config.loader.ts`（属代码改动），不是加一个配置键。
2. **LibreChat custom endpoint 是服务端 yaml 配置**：`librechat.yaml` 里的 `baseURL` 不能在 UI 改；远程形态只有两条路——同源直连（推荐），或把地址写死在服务端配置里。
3. **platform-core 已经是 `0.0.0.0`**：`config/base.yaml` 的 `host` 已是 `0.0.0.0`；远程形态要改的是 **LibreChat 的 `HOST` 与 `DOMAIN_*`**，不是 platform-core。
4. **本地形态的真正难点是 dsh 引擎本体怎么在用户电脑跑**：bridge 需要 dsh 二进制、patch、工作区目录与凭据管理；这是打包/分发/升级问题，不是平台配置问题。

### 4.3 代码现状核查（7 条，已逐条核过）

1. `packages/platform-core/src/main.ts:21` 为 `listen(port, host)`，按配置绑定；全 `src` 搜 CORS 命中 **0**。
2. facade **无鉴权**；`userId` 取自 `body.user ?? 'anonymous'`（`facade.controller.ts:52`），可伪造。
3. `config/base.yaml:7` `host: 0.0.0.0`，平台已默认可被局域网访问。
4. `PlatformConfig` 是**显式白名单拼装**（`config.loader.ts`，评审时 `:217` 起）；新增配置键必须同时改类型与拼装，不存在“任意 env 自动进配置”。
5. `config/local.yaml` 只有 `app / server / logging / engine / storage` 几个差异键，形态差异面很小。
6. 桌面端仍是 `loadURL('about:blank')` **占位**，未接门户/引擎管理。
7. 中文路径问题 **Phase 0 已证伪**，不再作为风险项。

### 4.4 关联点（与评审互引）

- **局域网可达后，“facade 无鉴权 + userId 可伪造”就是必须处理项**（现状第 2 + 第 3 条叠加）。这与 `CodeReview-Phase1.md` 的 **I-11（facade/internal 端点未校验 apiKey、模板 `DSH_FACADE_APIKEY` 未落地）** 是同一件事，两处互相引用；I-11 已归入“门户联调/对外演示前必须先修”批次（与 I-12 断连不中止、I-4 调度器空 token 同批）。
- 该批次修完前，**不要**把平台暴露到局域网/对外演示；本地单机自用不受此限。

### 4.5 未决项（不铺工作量）

- 本地引擎形态：**mock 适配器** 还是 **打包 dsh 本体**（含二进制/patch/工作区/凭据分发），尚未定；登记为未决，不在本阶段展开。
- 云上门户 ↔ 个人电脑引擎的连通方式（同源直连不可用时的备选）未立项，先验证再决定。

### 4.6 明确不做（当前范围）

- 不做跨网穿透/中继/打洞作为默认能力。
- 不自研桌面会话 UI。
- 不为本地单用户形态引入多租户、暖池、云端隔离机制。
- 不把形态差异写进代码分支；只允许 `config/<env>.yaml` 与部署方式差异。

---

## 五、Phase 2 段 2 实测遗留与待拍板（2026-11-23 登记）

> 来源：`Phase2-段2-执行报告.md`（同仓库根目录）。本段暖池复测 / MinIO 存档 E2E / 调度器 Node24 amd64 上线已验证；**四库仅完成可达性核查，未真实联调**。状态口径：**已验证**（有真机证据）/ **未验证**（仅构建或设计，未运行）/ **阻塞（B 类·内网）**（缺真实服务、凭据或镜像，按 `docs/local-vs-intranet-scope.md` 留内网）。
>
> **2026-11-23 口径覆盖**：涉及连接四库与 MCPHub 的真实端点/凭据只能到内网做；其余实现与调试必须本机做完。B 类仍要求契约冻结、本地仿真端点跑通、配置开关就位（默认关、缺配置不崩）。本节 §5.1 四项据此统一标为 **B 类（内网）**；A 类工作项见 §5.1.1。

### 5.1 B 类（内网执行，本地只做契约/仿真/配置开关）

1. **WeKnora 知识通路（B 类·内网）**：app 仅 `/health` 200，业务 API 全部 401；登录端点 / 授权方式未实测，机器账号缺失，路由与数据集字段清单未知；docreader gRPC 探针 `exec format error` CrashLoop（被杀的是探针二进制，非应用本体）。待输入：登录方式（账号密码或机器账号 token）、业务 API / 数据集路由与字段清单、集群内 base URL；随后落地 KnowledgePort 适配器与 `gateway.knowledge.*` 配置键。证据：`_probe/phase2/segment2/fourlib-reachability/01-*`、`06-*`。
2. **准绳 zs 规则 / 参数通路（B 类·内网）**：zs-db 集群内可达（rules 8 / params 7 / rule_versions 11 / param_versions 14，pg_trgm 1.6）；zs-api / zs-mcp / zs-web 均 ImagePullBackOff——x86 镜像在 docker daemon 但未导入 k3s containerd，deployment 仍指向生产 Harbor `192.168.11.50:30090`，离线拉取必然超时。待办：x86 三服务镜像导入 containerd（或 retag 本地 30002 并修 deployment image）；起服务后复核 `/healthz`、`/readyz` 与查询 API、鉴权头；取 `zs-secret` 内 `dsn-postgres` / `dsn-app` 与服务令牌；再接 RulePort / ParamPort。证据：`02-*`、`06-ctr-images-zs.txt`、`07-zs-rowcount.txt`。
3. **记忆通路选型（B 类·内网，本地按契约仿真）**：dsh-mnemon 为进程内 DSH 插件，不暴露独立 HTTP REST；引擎头less 镜像未装插件，DSH_HOME 为空。平台侧 `HttpMnemonTransport` 已按 `docs/fourlib-endpoint-contract.md` v1 对齐 `/v1/memory/add`、`/v1/memory/recall`，并支持 `gateway.mnemon.token`；2026-11-23 本地仿真 `memoryRecall=1`（全链冒烟）、门户一轮 `memoryRecall=29`。内网二选一：(a) 头less profile 内置 mnemon 插件（镜像烘焙或持久化 DSH_HOME），传输改进程内调用；(b) 新建独立 mnemon HTTP 适配层，按 v1 契约暴露 `/v1/memory/*`。mem0 server 未部署（CM `mem0-pg-init` 与 4 键 secret 已就位），按选型结果决定是否部署。证据：`04-mem0-*`、`05-engine-*`、`06-engine-find-mnemon.txt`、`07-dshweb-*`；契约 `docs/dsh-mnemon-contract.md`。`MemoryFourLibProvider` 仅保留为离线单测/本地内存实现，不再作为生产记忆通路。
4. **secretRef 解析（B 类·内网）**：存档守卫认可 secretRef 非空作为凭据来源声明，但工厂仍直注 AK/SK；上线前需部署层 / 密钥管理把 secretRef 解析为实际 AK/SK 注入环境变量，并明确生产 Secret 下发与轮换方式。证据：`minio/minio-archive-receipt.md` §6.1。

### 5.1.1 A 类（本地必须做完；到内网只改配置）

> 判据：代码写完 + 本机/测试 VM 跑通 + 可复现证据；到内网只改 `config/<env>.yaml` / 环境变量 / Secret，不改代码、不改清单结构。顺序按用户 2026-11-23 指令，1→11 串行依赖。

| # | 项 | 本地验收 | 当前状态 |
|---|---|---|---|
| 1 | 四库契约冻结 + 本地仿真端点 | `docs/fourlib-endpoint-contract.md` 存在；`node scripts/sim/fourlib-sim.mjs` 支持正常/401/5xx/超时/字段缺失 | 完成（2026-11-23） |
| 2 | 四库远端适配器 | knowledge/rule/param 远端 Port + `gateway.*` 配置键；五类用例对仿真端点通过 | 完成（2026-11-23，51/51） |
| 3 | 本地全链仿真 | `pnpm sim` 拉起仿真四库 + 仿真 MCPHub + platform-core + 调度器，门户走通一轮 | 完成（2026-11-23，门户一轮 memoryRecall=29） |
| 4 | MCP 令牌全链 | per-turn patch、`POST /v1/sessions/{sid}/bind`、下一轮生效；VM 真引擎 Pod 验插件变更/越权/重放 | 完成（2026-11-23，本机 270/28，VM 13 场景） |
| 5 | 工作区存档收口 | `out/` 产物回传并挂门户消息，本地 MinIO + 门户字节一致 | 完成（2026-11-23，PASS） |
| 6 | 门户端到端接线 | 四库/令牌/存档在门户可见可用，本地门户起、完整会话跑通 | 完成（2026-11-23，PASS） |
| 7 | 门户镜像离线供应链 | 本地构建 → `docker save` → `ctr images import` 导回可用，不依赖 registry 监听 | 完成（2026-11-23，完整 api+client 镜像，VM PASS） |
| 8 | xlsx 等 CDN 依赖内部化 | 本地 verdaccio 仿真实源，`pnpm install --offline` 可复现，哈希与 `vendor/sheetjs-ce-0.20.3.tgz` 一致 | 完成（xlsx 包级；全量 closure 留内网 verdaccio，B 类） |
| 9 | 调度进阶 | 全局并发上限、队列水位 2↔8 自动扩缩、降冷唤醒状态恢复；VM 验完缩回 2 | 完成（2026-11-23，本地 66/66，VM 8 项 PASS，终态 2/2） |
| 10 | 审计 PG 生产化 + 配置自检 | 分区/保留/连接池/脱敏；非 local 缺 5 个关键键逐个断言拒启 | 完成（2026-11-23，47/47） |
| 11 | 重出交付包 | A 类定稿后打新包 + MANIFEST，旧包标过期 | 完成（2026-11-23，p3；13,299 条 MANIFEST；67.7MB tar.gz） |

### 5.2 未验证项（构建 / 设计已就位，运行时待验）

5. **引擎 arm64 未构建（未验证）**：dsh-engine 基线 / 桥 arm64 待构建；调度器 arm64 镜像（`node24-arm64-v1`）仅完成构建与 manifest/config blob 架构证明，未导入 containerd、未在 x86 运行。需原生 arm64 节点或多阶段参数化构建，生产鲲鹏 920 / 麒麟 V10 真机验证另立批次（与 §一.9 合并跟踪）。证据：`scheduler-node24/arm64-manifest-proof.txt`、`build-arm64.log`。
6. **门户嵌套仓 dirty（已解决，2026-11-23）**：`packages/portal/librechat` 已作为独立 `librechat-dsh` 工作树存在（remote `gitee https://gitee.com/bulefacehub/librechat-dsh.git`，HEAD `0abef3c`），父仓 gitlink 已清、不再以子模块跟踪；二开改动在独立仓内提交。上游基线 4700c44 / v0.8.9 / 1.3.19。证据：`docs/portal-fork-baseline.md`。
7. **warmpool 仍 phase1-v1（现状已验证，换新待指令）**：线上引擎镜像未含本段新桥 / 存档 / MinIO 适配代码；emptyDir `/workspace` 为集群侧增量补丁；清单 `deploy/scheduler/warmpool-deployment.yaml` 仍是占位镜像，未 apply。换新前需确认 Secret 注入、emptyDir 挂载与工作区 cwd 规则随新副本生效。线上旧代码差异：`/v1/status` 无 `instances` 数组，allocate 响应无 `workspaceGeneration` 字段（源码 HEAD 已有）。证据：`warmpool/receipt.md` §8。

### 5.3 后置与承接项

8. **TAM 遗留栈（后置）**：契约为 serviceId/serviceToken + `x-team/agent/task-id` 头、`/v3/knowledge` 等路径，响应结构与网关 MemoryPort 不一致；上游 LLM `192.168.66.12:32100` 不通，proxy `some_failed`。仅在需要迁移既有记忆 / 知识数据时再评估，不直接替换网关 MemoryPort。
9. **镜像供应链离线固化（硬约束，承接 `docs/engine-image-v1.md` §9.8 / §9.9）**：镜像必须本地固化 / 离线导入，禁止依赖 30002 可用；GC / 重启前核对 `k3s ctr -n k8s.io images ls`；构建 / 导入后镜像 ID 与 tag 记入发布清单，禁止只留 docker daemon 一份；清理大镜像前先查共享层引用与 pin 容器。`dsh/minio:local` 与 zs 镜像的生产离线打包另议。
10. **仓库适配器缺口（A 类，项 2 处理）**：knowledge / rule / param 远端适配器代码与配置键尚未落地；fourlib 当前为内存 `MemoryFourLibProvider`。按新口径本机实现并对仿真端点跑通五类用例，真实端点只留内网改配置。
11. **既有安全批次（对外前需完成，承接 §4.4 与 CodeReview-Phase1 I-11）**：facade Bearer 鉴权（`facade.apiKey`）与调度器 token 已落地，非 local 空值拒绝启动；但 SSO 未实接、`userId` 仍由客户端传入可伪造，适配器 `X-Adapter-Token` 当前未设。需对接门户 SSO / 会话身份绑定、服务端派生 userId、补适配器 token；完成前不要把平台暴露到局域网 / 对外演示，本地单机自用不受限。
12. **暖池按需自动扩容未实现（设计缺口，待拍板）**：`warmPool.size` 决定 Deployment 副本数，`max` 仅用于 `/healthz` 与配置上限，allocate 在空闲实例不足时只排队/429，**不会自动从 2 扩到 8**。当前“常驻2/峰值8”的峰值靠临时把 `MIN/SIZE` 拉回 8、验完再缩；若要求按队列水位自动突发，需新增扩容/回收逻辑，属调度器行为变更，不在本次缩容范围。证据：`scale-down/step23-verify.txt`、`scale-down/receipt.md`。
