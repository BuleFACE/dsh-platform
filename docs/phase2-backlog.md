# Phase 2 待办登记（backlog）

> 本文件只做评审结论登记：**不实现、不排期、不改现有代码**。四节并列，后续按优先级取用。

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
