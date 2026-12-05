# DSH B30 平台侧契约（v1）

| 项 | 值 |
| --- | --- |
| 文档版本 | v1（B30 第 1 波 · I06） |
| 基线契约 | `docs/contracts/b29-api-v1.md`（B29 v1.1.0） |
| 基线 commit | `76ea941`（batch/30） |
| 适用范围 | 预设（agentPreset）manifest 的 `plugins[]` 字段、合成结果透传、密钥引用口径 |
| 不在本条范围 | facade / 会话装配 / 引擎桥事件契约（分别归其他 issue）；`@dsh/shared` 既有契约形状本条不动 |

> 本文件只写 **B30 相对 B29 的增量**。B29 已定义的端点鉴权、分页、错误信封、digest 口径等，仍以 B29 契约为准，本条不重复抄录。

---

## 1. 背景与语义

B29 的预设 manifest 只承载人设、模型、MCP 服务、工具、技能与限额。B30 最小集需要在预设层面声明「随预设一起固化的插件」，因此在 manifest 上新增可选字段 `plugins[]`。

**预设是进程级常驻**（I01 裁决口径）：一个常驻 base 进程服务一个（预设 × 模型路由）组合。由此确定 `plugins[]` 的语义：

- 插件随预设**固化进 profile**，在预设合成时一并归一进合成结果；
- **不是会话内热挂**：会话创建之后、运行之中，不通过 `plugins[]` 动态增删插件；要改插件面，改 draft 预设并重新发布新版本。

## 2. manifest 字段定义

预设 manifest 是一个对象。B29 既有字段保持不变，B30 仅追加 `plugins[]`：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `systemPrompt` | string | 否 | 人设/指令文本（裁剪后原样透传） |
| `model` | string | 否 | 模型选择标识；缺失时取部署级默认模型 |
| `mcp[]` | array | 否 | MCP 服务清单（B29 既有，本条不动） |
| `tools[]` | string[] | 否 | 允许调用的工具白名单（B29 既有） |
| `skills[]` | string[] | 否 | 技能引用清单（B29 既有） |
| `limits{}` | object | 否 | 代次/时长/预算限额（B29 既有） |
| `plugins[]` | array | 否 | **B30 新增**：随预设固化的插件声明清单；未声明时合成结果为空数组 |

### 2.1 `plugins[]` 元素结构

每个插件元素是一个对象：

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `name` | string | 是 | 插件在预设内的唯一名称（展示与引用键）；须匹配 `^[A-Za-z0-9][A-Za-z0-9_-]*$`；同一预设内不可重复 |
| `package` | string | 是 | 插件包名（npm 包名或本地包标识）；非空白字符串 |
| `config` | object | 否 | 插件配置对象；缺省为 `{}`。非敏感值可为 string / number / boolean / object / array；敏感字段按 §3.2 规则处理 |

示例：

```json
{
  "plugins": [
    {
      "name": "memory",
      "package": "@dsh/plugin-memory",
      "config": { "window": 20, "scope": "session" }
    },
    {
      "name": "kb",
      "package": "@dsh/plugin-kb",
      "config": { "endpoint": "https://kb.local", "apiKey": "${KB_API_KEY}" }
    }
  ]
}
```

## 3. 校验规则

校验在预设合成（`composePreset`）阶段执行，与 `mcp[]` 的归一位置一致；HTTP 读写面仍只做 manifest 对象透传，不额外变形。

### 3.1 形状校验

| 场景 | 错误码 | 说明 |
| --- | --- | --- |
| `plugins` 不是数组（对象/字符串/数字等） | `bad-manifest` | manifest 顶层字段类型错误 |
| 数组元素不是对象 | `bad-plugin` | 插件条目形状非法 |
| `name` 缺失/为空/不匹配命名正则 | `bad-plugin` | 名称非法 |
| `package` 缺失/为空白串 | `bad-plugin` | 包名非法 |
| `config` 存在但不是普通对象（数组/原始值） | `bad-plugin` | 配置形状非法 |
| 同一预设内出现重复 `name` | `bad-plugin` | 插件重名 |

### 3.2 密钥引用规则（D-6 落地口径）

- `config` 中的**敏感字段**（键名命中 `/api[-_]?key|secret|token|password|passwd|credential/i`，大小写不敏感），其值**必须是变量引用占位符**；出现明文密钥一律拒绝。
- 占位符形式：`${VAR}`，其中 `VAR` 为非空标识；兼容既有 `${credential:REF}` 写法。
- 非敏感字段（如 `endpoint`、`window`、`channel`）不做占位符约束，原样保留。
- 扫描递归进入嵌套对象与数组元素；嵌套层的敏感字段同样适用上述规则。

允许：

```json
{ "apiKey": "${KB_API_KEY}", "endpoint": "https://kb.local" }
```

拒绝（合成期抛 `bad-plugin`）：

```json
{ "apiKey": "sk-abc123" }
{ "token": "plain-token" }
{ "nested": { "secret": "plain" } }
```

> 明文令牌、密钥、口令不得出现在预设 manifest 与合成结果中；引用句柄在装载阶段由凭据解析器替换为实际值。

### 3.3 合成结果

合成结果 `ComposedPreset` 在 B29 既有 `{ systemPrompt, model, mcp[], meta }` 基础上追加 `plugins[]`：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `plugins` | `ComposedPlugin[]` | 归一后的插件清单，顺序保持 manifest 声明顺序；无插件时为 `[]` |
| `plugins[].name` | string | 同 §2.1 |
| `plugins[].package` | string | 同 §2.1 |
| `plugins[].config` | object | 归一后的配置对象（浅拷贝，不替换其中的嵌套引用） |

`meta.digest`（sha256 前 32 位）的规范化摘要**纳入 `plugins[]`**：插件清单变化必然导致 digest 变化；同一输入两次合成 digest 不变。

## 4. 与 B29 契约的差异对照

| 维度 | B29 v1.1.0 | B30 v1（本条） | 兼容性 |
| --- | --- | --- | --- |
| manifest 顶层 | 自由结构对象（systemPrompt/model/mcp/tools/skills/limits） | 追加可选 `plugins[]` | 纯加字段；B29 既有字段语义不变 |
| 合成结果形状 | `{ systemPrompt, model, mcp[], meta }` | 追加 `plugins[]` | 加字段，不改既有字段形状；`@dsh/shared` 契约形状不动 |
| 密钥约束 | 未对插件配置作约束（无插件面） | 插件配置敏感字段只允许 `${VAR}` 引用，明文密钥拒绝 | 新增约束，仅作用于 `plugins[].config` |
| 插件装载时机 | 无 | 随预设固化进 profile；不在会话内热挂 | 进程级预设口径（I01 裁决） |
| HTTP 读写面 | manifest 原文透传 | 不变；`GET /v1/presets/:id` 读到的 manifest 原文自带 `plugins[]` | 端点路径、请求/响应信封、分页与鉴权均未改 |
| 旧版本客户端 | — | 不识别 `plugins[]` 的旧版本忽略该字段，不影响既有字段解析 | 向后兼容 |

## 5. 错误码补充

| 错误码 | 触发位置 | 含义 |
| --- | --- | --- |
| `bad-manifest` | 合成期 | `plugins` 顶层不是数组（同 manifest 类型错误口径） |
| `bad-plugin` | 合成期 | 插件条目形状非法 / 重名 / 配置含明文密钥 |

其余错误码（`not-published`、`org-mismatch`、`bad-mcp`、`duplicate-mcp-server`、`model-missing` 等）沿用 B29 契约，本条不改动。

## 6. 未决与边界

- `plugins[].package` 的包来源解析（本地包标识 / 包注册表）由后续插件装载 issue 定义；本条只固化声明与配置校验。
- 插件配置在装载期如何被凭据解析器注入实际值，归引擎桥与会话装配 issue，本条不展开。
- 本条不新增数据库表结构；`plugins[]` 存于既有 `preset.manifest` JSONB 列内。
