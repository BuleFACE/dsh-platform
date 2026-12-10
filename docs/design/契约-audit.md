# 契约 audit（审计记录）

> **待批准**（草案 v0，未冻结，冻结前不得据此开工）

- 适用范围：命令面写型命令、身份面 actor 落位、观测面写操作告警
- 记录原则：只追加，不改写；链路标识 `requestId` 全型保留
- 配套契约：`契约-principal.md`、`契约-agent.md`

---

## 一、目的

本契约定义审计记录的字段形状与携带规则，保证每一次写型操作可追溯到执行主体、动作、对象、结果与链路。身份面负责落 `actor`；命令面负责在写型命令上带齐 `actor` 与 `requestId`；观测面与验收脚本的写操作异常按本契约告警驳回。

## 二、谁必须带、谁可省

1. **写型命令**：必须同时带 `actor` 与 `requestId`；缺 `actor` 按 `AU-3001` 拒绝，缺 `requestId` 按 `AU-3002` 拒绝。
2. **只读查询**：可省 `actor`，但必须保留 `requestId`；无 `requestId` 的只读记录同样拒绝落账。
3. **系统内部定时任务**：以固定 service principal 落 `actor`，不得留空冒充匿名；`actor` 为空或非 service principal 按 `AU-3008` 拒绝。
4. **actor 与认证来源不一致**：拒绝落审计记录，按 `AU-3007` 处理；不允许用换填 `actor` 的方式绕过鉴权。
5. 审计记录只追加，不改写、不删除；落账后发现的问题另补记录并关联原 `requestId`。

## 三、字段表

| 字段名 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `actor` | string | 条件必填 | 执行主体 principal 标识；写型命令必填，只读查询可省；定时任务必须为固定 service principal |
| `action` | string | 是 | 动作标识；取值闭集由契约裁决维护 |
| `target` | string | 是 | 操作对象标识（会话、命令、智能体、插件等上位对象） |
| `result` | enum `success` \| `failure` \| `denied` | 是 | 操作结果闭集；取值超出闭集拒绝 |
| `ts` | timestamp | 是 | 事件时间，取服务端落账时间；格式非法拒绝 |
| `requestId` | string | 是 | 链路标识；所有类型记录保留，用于串联同一链路 |
| `tenant` | string | 否 | 租户标识；可从 principal 带入，缺失时不阻断落账 |

## 四、必填项规则

1. 写型命令：`actor`、`action`、`target`、`result`、`ts`、`requestId` 全部必填；`tenant` 选填。
2. 只读查询：`actor` 可省；`action`、`target`、`result`、`ts`、`requestId` 必填。
3. `action` 必须在裁决维护的动作闭集内；闭集外动作按 `AU-3003` 拒绝。
4. `target` 不得为空；`result` 限 `success | failure | denied` 三值，越界按 `AU-3005` 拒绝。
5. `ts` 不得缺失，时间格式必须合法；缺失或非法按 `AU-3006` 拒绝。
6. `requestId` 贯穿链路；同一 `requestId` 下的多条记录按 `ts` 排序，不得复用其他链路的标识。
7. `actor` 取值必须与认证来源解析结果一致；不一致按 `AU-3007` 拒绝落账。
8. 定时任务的 `actor` 必须是已登记的 service principal；为空、为 user 或为未登记主体按 `AU-3008` 拒绝。

## 五、错误码表

| 码值 | HTTP / 语义 | 触发条件 |
|---|---|---|
| `AU-3001` | 400 Bad Request | 写型命令缺 `actor` |
| `AU-3002` | 400 Bad Request | 缺 `requestId`（含只读查询记录） |
| `AU-3003` | 400 Bad Request | `action` 不在裁决维护的闭集 |
| `AU-3004` | 400 Bad Request | `target` 缺失或为空 |
| `AU-3005` | 400 Bad Request | `result` 不在 `success | failure | denied` 闭集 |
| `AU-3006` | 400 Bad Request | `ts` 缺失或时间格式非法 |
| `AU-3007` | 422 Unprocessable Entity | `actor` 与认证来源不一致，拒绝落审计 |
| `AU-3008` | 400 Bad Request | 定时任务 `actor` 为空或非 service principal |

## 六、变更与冻结

1. 本文件为草案 v0，待批准；冻结前命令面与身份面不得据此落审计。
2. 冻结后字段、类型与闭集变更必须走契约裁决，留裁决记录；动作闭集由契约 owner 维护。
3. 审计记录的查询与导出口径另文规定，不在本契约内放宽写权限。
