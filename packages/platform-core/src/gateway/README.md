# gateway · 四库网关骨架（M2.2）

四端口面向上层只暴露 `ScopeContext`（user / assistant / project actor），端口内部完成 Scope → 存储/后端映射；网关之外不拼装 provider 字段。

## 端口（`ports.ts`）

| 端口 | 方法 | 说明 |
|---|---|---|
| `MemoryPort` | `add(ctx, entry)` / `recall(ctx, query, limit?)` | 记忆写入/召回，正式通路必经 mnemon |
| `KnowledgePort` | `list(ctx)` | 知识合并视图（fourlib merge） |
| `RulePort` | `list(ctx)` | 规则合并视图 |
| `ParamPort` | `resolve(ctx)` | 参数优先级解析 |

`FourLibGateway` 聚合四口；`createGateway({ fourlib, mnemon })` 装配。

## 记忆通路硬约束

- 写入/召回一律经 dsh-mnemon 的 `memory.add` 与召回接口（`DshMnemonClient` + `MnemonTransport`）。
- mem0 等只是挂在 mnemon 之下的 `MnemonBackendProvider`；后端复制在 mnemon 客户端内部完成，网关端口不直连后端。
- `Mem0MemoryProvider` 通过注入 fetch 调 `/v3/memories`、`/v3/search`，测试用 stub，不连外网。
- 压缩（`compressView`）只作用于送入模型的上下文视图，不持有任何仓储/Mongo 引用，绝不回写 LibreChat Mongo。

## 上下文视图（`context-view.ts`）

`assembleContextView(gateway, ctx)` 按 user → assistant → project → platform 合并，输出只读 `ContextView`：memory / knowledge / rules / params / conflicts；冲突标出来源 scope 层，不落库。

## 配置接入点（默认值在 Options，键名待主线统一接线）

- `gateway.mnemon.endpoint` / `gateway.mnemon.timeoutMs`
- `gateway.mem0.endpoint` / `gateway.mem0.apiKeyRef` / `gateway.mem0.timeoutMs`
- 压缩上限：`gateway.context.maxMemory` / `maxKnowledge` / `maxRules` / `maxValueChars`
