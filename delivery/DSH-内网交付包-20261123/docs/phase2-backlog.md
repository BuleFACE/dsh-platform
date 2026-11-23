# Phase 2 待办登记（backlog）

> 本文件只做评审结论登记：**不实现、不排期、不改现有代码**。三节并列，后续按优先级取用。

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

- **会话语义工作区** = Pod 本地 `emptyDir`，挂载 `/workspace`；`cwd` 固定 `/workspace`。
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
| `emptyDir` 挂载 + `cwd` 注入 | 调度器 + 桥各一处小改 |
| turn 末触发存档 / 恢复 / 产物上传 | 桥（engine-bridge） |
| 上传入口与产物下载展示 | LibreChat（仅收发室，不持有工作区目录） |

### 3.3 接口增补（已写入 `docs/phase1-interfaces.md`，标 **Phase 2 预留**）

- `POST /v1/sessions` 的 `cwd` **固定为 `/workspace`**，删除 `/root` 默认值。
- `POST /v1/allocate` 响应补 `workspaceGeneration`。
- 实例状态补 `archiveStatus: idle | ok | failing`。
- 桥内部新增三个内部动作（**不进对外契约**）：turn 末存档、恢复、产物上传。
- `/root/.dsh` 的 PVC 语义重定义为：**仅引擎自身持久数据，不含用户工作区**。

### 3.4 现状核查（代码事实，方案落地范围）

- `packages/scheduler/src/k8s/manifests.ts`：**当前完全没有 `volumes` / `volumeMounts`**；暖池 Pod 未挂任何卷，`/root/.dsh` 落在容器可写层，**Pod 重建即丢**。
- `packages/engine-bridge/src/config.ts:5`：`DEFAULT_CWD = '/root'`；`runner.ts:84` 允许请求覆盖 `cwd`。
- `packages/platform-core/src/engine/dsh-bridge.adapter.ts:113-119`：仅在调用方传 `metadata.cwd` 时才透传 `cwd`。

**结论**：本方案对既有代码只是「**默认值 + 加卷**」两处小改（`DEFAULT_CWD` 改 `/workspace`、调度器清单加 `emptyDir` 与 `volumeMounts`，`cwd` 透传链路已存在），**不涉及 DSH 内核**。

### 3.5 明确不做（本期与 Phase 2 均不取）

- 共享卷 / NFS / CephFS 直接挂 Pod。
- JuiceFS / SeaweedFS（二期再做评估）。
- 改 LibreChat 文件模型（仅做收发室）。
- DSH 侧目录级权限控制。
