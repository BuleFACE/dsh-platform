# 05 · 记忆通路与 MCPHub

> 这一步有两件强耦合的事：记忆到底走"进程内插件"还是"独立 HTTP 适配层"，以及 MCPHub 真网关能不能把令牌链跑通。选定记忆路线前不要动 MCP 部分，否则插件实例要重打。

## A. 记忆通路选型（必须先拍板）

现状：`dsh-mnemon` 是**进程内 DSH 插件**，不暴露独立 HTTP REST；headless 引擎镜像没装插件、`DSH_HOME` 为空；网关的 `HttpMnemonTransport` 期望独立 HTTP endpoint。两条路：

- **路线 (a) 镜像内置插件**：把 mnemon 插件烘进引擎镜像（或持久化 `DSH_HOME`），传输层改进程内调用。改动集中在镜像与桥。
- **路线 (b) HTTP 适配层**：新建独立 mnemon 服务，暴露 `/memory.add`、`/memory.recall`，按 `docs/dsh-mnemon-contract.md` 的契约响应。改动集中在新服务。

判定建议：能改镜像就选 (a)，运维不想多一个组件就选 (a)；只有镜像不能动（比如插件授权/来源受限）才选 (b)。**选完写进回执，并说明为什么。**

若同时要 mem0：`mem0-pg-init` ConfigMap 与 4 键 secret 已在测试环境就位，部署 mem0 server 后核 `gateway.mem0.endpoint` 与 `apiKeyRef`；不部署就把 `mem0.endpoint` 留空（空表示不挂 provider，不拒绝启动）。

## B. MCPHub 真网关

1. **部署/接入 MCPHub**，拿到 true endpoint。
2. **认证收口（最重要）**：移除自签 token/用户体系，改为**校验 MCPHub 注入的 header**；MCPHub 侧配置对应 headers 与环境变量。这一步做反了，令牌链全是假的。
3. **白名单生效**：`DSH__MCP__ENDPOINTWHITELIST`、`DSH__MCP__TOKENREFNAMESPACEWHLIST`（只允许平台预置命名空间），插件声明的 endpoint 只能落在白名单内。
4. **插件实例预装**：`mcp-p-dsh` 插件实例按 Profile 打包/烘焙进镜像（本地未通就是卡在这），并把 `DOUBAO_API_KEY` 注入（走 Secret，不进镜像层）。
5. **`cordis.patch.yml` 改法**：`kubectl cp` 从 Pod 拷出原文件 → 在**现有内容上增量修改** → 回写。禁止用示例文件整体替换（会抹掉现场已有配置）。

## 验收判据

- 记忆：选定的路线在真机上跑通 `add` / `recall`，且 `memoryRecall` 在门户一轮对话里被真实触发（不是只调通接口）。
- MCP：13 个场景状态码全部符合预期；三级交集（平台允许 ∩ 插件声明 ∩ 令牌 scope）取交集正确，任一级收窄即生效。
- 令牌：派生令牌 TTL 跟会话走；重放被拒；吊销主令牌后派生立即失效。
- 审计：`mcpPrincipal` 记录含插件、令牌主体（hash，不落明文）、工具名、结果。
- 插件变更**下一轮生效**（per-turn 合成生效），不是进程内热改。

## 回执要点

记忆路线选择与理由、MCPHub endpoint（host:port）、13 场景结果表、三级交集用例、`patch.yml` 改动 diff（脱敏）。

## 禁止

- 不把主令牌下发到 Pod 或浏览器；插件只用派生令牌。
- 不写明文 token；不整体替换 `cordis.patch.yml`。
- 不在记忆路线未定时先打插件镜像。
