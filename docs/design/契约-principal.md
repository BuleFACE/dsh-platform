# 契约 principal（主体对象）

> **待批准**（草案 v0，未冻结，冻结前不得据此开工）

- 适用范围：身份面、命令面审计落位、能力面注册操作者
- 上游认证来源：当前为静态令牌映射；后续可替换为 OIDC / mTLS
- 配套契约：`契约-agent.md`、`契约-audit.md`

---

## 一、目的

本契约定义平台内部统一的 principal（主体对象）形状，用于鉴权、授权与审计落位。身份面负责把认证来源解析为 principal；其他面只消费 principal 形状，不直接对接具体认证来源。

## 二、认证来源可替换约定

1. 当前认证来源为静态令牌：令牌映射为固定 principal，映射关系由身份面维护。
2. 将来更换为 OIDC、mTLS 或其他来源时，只替换认证来源解析这一段；principal 对象的字段名、类型、必填项与闭集取值不变。
3. 来源标识记入 `source` 字段，但来源凭据（令牌、证书、密钥等）不得出现在 principal 对象本体，也不得进入审计记录。
4. 认证来源无法解析出 principal 时，按错误码 `P-1005` 处理，不得落匿名 principal。

## 三、字段表

| 字段名 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `subject` | string | 是 | 主体唯一标识；与 `type` 联合定位一个 principal |
| `type` | enum `user` \| `service` \| `agent` | 是 | 主体类型闭集；取值超出闭集拒绝 |
| `tenant` | string | 是 | 所属租户标识；单租户阶段亦必填 |
| `scopes` | string[] | 是 | 授予范围集合；空数组表示仅基础访问；元素不得为空串、不得重复 |
| `source` | string | 是 | 认证来源标识（如 `static-token` / `oidc` / `mtls`）；只记来源，不携带凭据 |
| `revision` | string | 是 | 修订版本，乐观锁使用；每次更新递增 |
| `createdBy` | string | 是 | 审计字段：创建者 principal 标识 |
| `createdAt` | timestamp | 是 | 审计字段：创建时间 |
| `updatedAt` | timestamp | 否 | 审计字段：最近更新时间 |

## 四、必填项规则

1. `subject`、`type`、`tenant`、`scopes`、`source`、`revision`、`createdBy`、`createdAt` 必填；缺失或为空按第五节对应错误码拒绝。
2. `type` 必须在闭集 `user | service | agent` 内：
   - `user`：普通用户主体；
   - `service`：系统内部服务主体，定时任务与后台流程使用；
   - `agent`：智能体主体，与 agent 契约中的 `id` 关联，关联规则由 agent 契约维护。
3. `scopes` 元素非空、无重复；空数组合法，表示仅具备基础访问；超范围访问按 `P-1006` 拒绝。
4. `source` 必须是已登记的来源标识；未登记来源按 `P-1008` 拒绝。
5. `revision` 用于乐观锁：提交更新时携带的 `revision` 必须与服务端一致，否则按 `P-1007` 拒绝。
6. principal 形状随来源替换保持不变；任何为适配新来源而新增、改名或改类型的字段，必须先经契约裁决。

## 五、错误码表

| 码值 | HTTP / 语义 | 触发条件 |
|---|---|---|
| `P-1001` | 400 Bad Request | `subject` 缺失或为空串 |
| `P-1002` | 400 Bad Request | `type` 不在 `user | service | agent` 闭集 |
| `P-1003` | 400 Bad Request | `tenant` 缺失或为空 |
| `P-1004` | 400 Bad Request | `scopes` 含空元素或重复元素 |
| `P-1005` | 401 Unauthorized | 认证来源无法解析出 principal |
| `P-1006` | 403 Forbidden | 所需 scope 不在 principal 授予范围 |
| `P-1007` | 409 Conflict | `revision` 与服务端不一致（乐观锁冲突） |
| `P-1008` | 400 Bad Request | `source` 缺失或为未登记来源标识 |

## 六、变更与冻结

1. 本文件为草案 v0，待批准；冻结前身份面不得据此开工。
2. 冻结后字段、类型与闭集变更必须走契约裁决，留裁决记录。
3. 共用 schema 的修改权归契约 owner；其他线别提出的变更不得直接改文件。
