# fourlib · 四库统一作用域（M2.1 / Phase 2 段 1）

memory / knowledge / rule / param 四类资源，统一挂到 `platform / assistant / user / project` 四作用域。
本模块只负责 schema 契约、内存存储底座、跨层合并、参数解析与模板 token 渲染；**不接网关、不做 MCP 令牌、不依赖真实 PG**。

## 1. 作用域与资源类型

| 枚举 | 取值 |
|---|---|
| Scope | `platform` · `assistant` · `user` · `project` |
| ResourceType | `memory` · `knowledge` · `rule` · `param` |

优先级（高 → 低）：`user → assistant → project → platform`（`fourlib.types.ts` `SCOPE_PRIORITY`）。

### ID 约束（内存校验与 SQL CHECK / 唯一约束双侧对齐）

- `scope`、`resourceType` 必须在枚举内；空串、`null`、未知值拒绝（`FourLibValidationError`）。
- `key` 必须是非空字符串。
- `platform` 作用域 `scope_id` 必须为 `NULL`；`assistant / user / project` 必须携带非空 `scopeId`。
- 唯一键：`(resource_type, scope, scope_id, key)`——同一作用域内同 key 只存一条，重复 upsert 为覆盖更新（保留 `created_at`）。

## 2. 上下文与可见层

`ScopeContext = { userId?, assistantId?, projectId? }`。

`contextLayers()` 按优先级展开可见层：上下文缺失的 actor 跳过对应层；`platform` 层恒在。

## 3. 检索合并算法（`mergeResources`）

1. 按 `user → assistant → project → platform` 逐层读取该类型资源；
2. **同层去重**：同一作用域内同 key 只取第一条（唯一约束兜底，合并层再防御一次）；
3. **跨层归组**：同 key 跨层收集到 `layers`，顺序保持优先级；
4. **冲突判定**：各层 `value` 不一致 → `status = 'conflict'`，各方条目全部保留并记录来源 `scope`，**不静默覆盖**；`value` 一致 → `status = 'unique'`；
5. `active` 取最高优先级层的资源，供消费方直接使用；`conflicts` 为全部冲突条目。

## 4. 参数解析（`resolveParams`）

- 顺序同上；高优先 scope 覆盖低优先：同 key 先遇到的高层取值胜出，低层同名参数不覆盖；
- 缺省回退：高层没有该 key 时回退到下一层，直到 `platform`；都没有则该 key 缺席；
- 结果只含当前上下文可见层的参数，不携带其他用户 / 项目的参数。

## 5. 模板 token 渲染（`renderTemplate`）

- 语法：`{{param:key}}`；key 允许字母、数字、`_`、`-`、`.`。
- 取值来自 `resolveParams` 的结果表；渲染器只接收当前上下文可见的参数，不访问其他上下文。
- 未命中策略 `onMissing`：
  - `keep`（默认）：原样保留占位符，key 记入 `missing`；
  - `empty`：替换为空串，key 记入 `missing`；
  - `throw`：抛 `FourLibValidationError`（reason = missing-param）。
- `{{param:}}`、`{{other:x}}` 等非法 / 未知占位不匹配本语法，原样保留。

## 6. 存储底座

`FourLibProvider` 接口（`provider.ts`）：`upsert / list / get / delete`。

- 当前实现：`MemoryFourLibProvider`（内存 Map，单测与本地形态使用）。
- PG provider 后续按同一接口接入；唯一性 / 约束语义以 `migrations/001_fourlib_resources.up.sql` 为准。

## 7. 迁移 SQL

| 文件 | 内容 |
|---|---|
| `migrations/001_fourlib_resources.up.sql` | 幂等建表 `fourlib_resources` + 索引 + CHECK / 唯一约束 |
| `migrations/001_fourlib_resources.down.sql` | 回滚：先删索引再删表 |
| `migrations/schema.ts` | 内嵌同份 up / down DDL 字符串（避免编译产物丢失 .sql），单测校验两份一致 |

## 8. 目录

```
src/fourlib/
├── fourlib.types.ts        # 枚举 / 契约 / 校验
├── provider.ts             # 存储底座接口
├── memory-provider.ts       # 内存实现
├── scope-context.ts         # 上下文 → 可见层
├── merge.ts                 # 跨层合并
├── params.ts                # 参数优先级解析
├── render.ts                # token 渲染
├── fourlib.service.ts       # 组合服务
├── migrations/              # up / down SQL + 内嵌 DDL
└── *.test.ts                # 隔离 / 合并 / 参数 / 渲染 / 边界单测
```

## 9. 本模块不做

- 不接四库网关、不做 MCP 令牌生命周期；
- 不改 `config.loader.ts`、facade / session / engine、scheduler / engine-bridge；
- 不连 VM / 生产；PG provider 与真实库迁移执行留待后续线段。
