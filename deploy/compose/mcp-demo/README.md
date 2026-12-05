# mcp-demo · MCP 演示占位服务（B30-I20）

> ⚠⚠ **演示占位，不是 MCP 本体** ⚠⚠
>
> 本目录只承载 B30 演示 / e2e 06 步用的最小 Streamable HTTP MCP 端点：能连上、能列出工具、
> 能调通两个纯计算工具。**不做鉴权、不做审计、不做工具授权 / 配额 / 会话管理**；生产 MCP
> 服务端实现归后续批次，不得把本目录代码当平台 MCP 本体复用。

## 1. 用途

B30 e2e 此前 06 步报 `CONFIG_ERROR: http transport 必须给 --url（或 $DSH_MCP_URL）`，根因是
仓内原本没有任何 MCP 端点，只靠一个不入仓的临时 stdio 夹具证明过链路。本服务把这个端点落到
仓内、随 compose 起，供：

- e2e `06-mcp-probe` 直连打真端点，`tools/list` 拿到 >0 工具；
- 手工演示 MCP 链路（预设 patch 里 insert 一条 `dsh-mcp-client` 行 → probe）；
- 单测覆盖两个工具各自调通并返回结构化结果。

## 2. 文件

| 文件 | 职责 |
|---|---|
| `server.mjs` | 零三方依赖（node 内置 `node:http`）的 Streamable HTTP MCP 服务；`initialize` / `tools/list` / `tools/call` / 通知 |
| `server.test.mjs` | `node:test` 单测：握手、列工具、echo / add 调通、错误通道、通知 202、未知路径 404 |
| `mcp-client.insert.example.yaml` | 示例夹具：patch 顶层 `- insert:` 一条 `@deepseek-ai/dsh-mcp-client` 行（`serverName: demo-mcp`）指向本端点 |

## 3. 两个演示工具

| 工具 | 入参 | 结构化结果 |
|---|---|---|
| `echo` | `{ text: string }` | `{ text, echo, length }` |
| `add` | `{ a: number, b: number }` | `{ a, b, sum }`；非有限数字走 `isError: true` |

## 4. 运行

### 本机直跑（默认绑回环，不对外监听）

```powershell
node deploy/compose/mcp-demo/server.mjs
# 端点：http://127.0.0.1:8300/mcp
```

环境变量：`DEMO_MCP_HOST`（默认 `127.0.0.1`）、`DEMO_MCP_PORT`（默认 `8300`）。

### compose 形态

服务名 `mcp-demo`，只挂 `dsh-net`；宿主侧只回环映射 `127.0.0.1:8300:8300`，**不发布到
局域网 / 公网网卡**。容器内绑 `0.0.0.0` 仅表示容器网络内可达，不等于对外暴露。

### 探测

```powershell
node scripts/b30/e2e/mcp-probe.mjs --service demo-mcp --transport http --url http://127.0.0.1:8300/mcp
# 期望：toolCount=2，tools=add, echo，RESULT=OK（退出码 0）
```

## 5. 测试

```powershell
node --test deploy/compose/mcp-demo/server.test.mjs
```

## 6. 边界与不做的事

- **配置接法（2026-12-06 VM 实测）**：headless profile 未挂 `dsh-mcp-manager`，patch 改不存在的
  `mcp-manager` 条目会报 `patch: entry "mcp-manager" not found`；本批夹具走 `- insert:` 一条
  `dsh-mcp-client` 行（见 `mcp-client.insert.example.yaml`）。`dsh-mcp-manager` 的 `config.servers`
  schema 留作 B31 参考，本批不用。
- 鉴权 / 审计 / token 透传 / 工具白名单授权：**均不做**，留后续真 MCP 接入批次；
- 不存状态、不接四库 / MCPHub；重启即丢全部会话（stateless JSON-RPC）；
- 镜像取上游 `node:22-alpine`（变量 `DEMO_MCP_IMAGE` 可覆盖），本目录不构建镜像；
- 白名单：`deploy/compose/**`；未改 `packages/**`、`clients/**` 任何产品代码。
