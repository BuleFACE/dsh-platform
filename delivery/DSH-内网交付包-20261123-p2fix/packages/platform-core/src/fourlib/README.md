# fourlib · 四库统一作用域（M2.1 / Phase 2 段 1）

memory / knowledge / rule / param 四类资源，统一挂到 `platform / assistant / user / project` 四作用域。
本模块负责 schema 契约、内存 / PG 两种存储底座、归属断言、跨层合并、参数解析与模板 token 渲染；**不做 MCP 令牌、不依赖审计 / 会话线**。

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

## 6. 存储底座与归属模型

`FourLibProvider` 接口（`provider.ts`）：`upsert / list / get / delete`。

- `MemoryFourLibProvider`：内存 Map，单测与本地形态使用。
- `PgFourLibProvider`（`pg-provider.ts`）：真实 PG 实现；所有 `list / get / upsert / delete`
  均为参数化 SQL，谓词恒带 `resource_type + scope + scope_id`（get/delete 再带 `key`），
  禁止全表扫描后内存过滤。
- 归属注册表（`ownership.ts` / `pg-ownership.ts` / `MemoryOwnershipRegistry`）：
  - `assistant ∈ user`：`fourlib_assistant_ownership(assistant_id PK, owner_user_id NOT NULL)`；
  - `project ∈ user / assistant`：`fourlib_project_ownership(project_id PK, owner_user_id NOT NULL, assistant_id?)`，
    `assistant_id` 外键指向 assistant 归属表；
  - 组装侧 `assertContextOwnership`（merge / resolveParams / render 前断言）与
    写入侧 `assertWriteOwnership`（`upsertFor` 落库前断言）双侧校验；
  - 归属未登记的主体视为本地 / mock 未纳管对象放行；PG 装配路径下写入前先登记归属。

## 7. 迁移 SQL

| 文件 | 内容 |
|---|---|
| `migrations/001_fourlib_resources.up.sql` | 幂等建表 `fourlib_resources` + 索引 + CHECK / 唯一约束（含 platform 层部分唯一索引） |
| `migrations/001_fourlib_resources.down.sql` | 回滚：先删索引再删表 |
| `migrations/002_fourlib_ownership.up.sql` | 幂等建两张归属表：主键 + CHECK + 外键 + 索引 |
| `migrations/002_fourlib_ownership.down.sql` | 回滚：先删 project 表再删 assistant 表 |
| `migrations/schema.ts` | 内嵌同份 up / down DDL 字符串（避免编译产物丢失 .sql），单测校验两份一致 |

迁移入口：`node dist/fourlib/migrate.js`（连接串走 `fourlib.pg.url` / `DSH__FOURLIB__PG__URL`）。

## 8. 目录

```
src/fourlib/
├── fourlib.types.ts        # 枚举 / 契约 / 校验
├── provider.ts             # 存储底座接口
├── memory-provider.ts      # 内存实现
├── ownership.ts             # 归属模型 / 组装侧 + 写入侧断言 / 内存注册表
├── pg-pool.ts              # PG 连接池最小抽象（惰性加载 pg）
├── pg-provider.ts          # PG provider（参数化 SQL + 作用域谓词）
├── pg-ownership.ts         # PG 归属注册表
├── scope-context.ts        # 上下文 → 可见层
├── merge.ts                # 跨层合并
├── params.ts               # 参数优先级解析
├── render.ts               # token 渲染
├── fourlib.service.ts      # 组合服务（可选注入归属注册表）
├── migrate.ts              # 迁移 runner 入口
├── migrations/             # up / down SQL + 内嵌 DDL
└── *.test.ts               # 隔离 / 归属 / 合并 / 参数 / 渲染 / PG 集成测试
```

## 9. 本模块不做

- 不做 MCP 令牌生命周期、不直连审计 PG；
- facade / session / engine、scheduler / engine-bridge 不在本模块改动范围；
- 生产 PG 连接串由配置 overlay / 环境变量注入，代码内不写死地址与凭据。
