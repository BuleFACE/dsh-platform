# @dsh/dsh-plugin-agent-memory

记忆与反思单插件（冻结设计：`docs/agent-memory-plugin.md`）。一个 npm 包、一个注册点、
两个可独立开关的阶段模块：

- **prestep**（`agent/pre-step`，waterfall）：推理前召回编排——query 提取、四路开关、
  门槛过滤、归一、2-gram Jaccard 去重、半衰期衰减、预算裁剪、四段包裹，经
  `systemPrompt.context` 动态 context 投影注入（不落盘、不改历史）；全链路 try/catch fail-open。
- **reflect**（`agent/turn-stopping`，serial await）：回答后生成 → 自评 → 修正；
  不收敛/低置信/临时类候选沉淀到审计与候选文件，不写入 Space。

两阶段只依赖共享层，源码互不 import；记忆出入口统一经 `MemoryPort` 门面，主通路为
`ctx.tools.execute` 代调 `mnemon_recall` / `mnemon_remember`，前置不满足时本地队列
降级，下一轮 prestep 补写。

## 目录结构

```
packages/dsh-plugin-agent-memory/
├── src/
│   ├── index.js                     # 唯一注册点：name / inject / Config / apply
│   ├── shared/
│   │   ├── types.js                  # DTO、scope 载体 v1/v2 解析、2-gram/Jaccard、路径解析
│   │   ├── config/                   # 加载→深合并→schema 校验→冻结（fail-fast）
│   │   ├── prompt-registry/         # manifest + {{var}} 双向校验 + 版本比对 + 条件块渲染
│   │   ├── memory-port/             # tool / queue / auto 三通路 + 错误码归一 + 幂等队列
│   │   └── audit/                   # session 分片 JSONL + 指标 + 哈希/截断/掩码脱敏
│   └── stages/
│       ├── prestep/                  # 召回编排（index + pipeline）
│       └── reflect/                  # 反思沉淀（index + scoring）
├── config/base.yaml                 # §3.2 全部默认值/范围（包内侧车）
├── prompts/                         # 冻结提示词（manifest v2 + 三份 reflect .md）
├── scripts/build.mjs                # src/ → dist/ 原样拷贝（ESM，无转译）
├── tests/                           # vitest，TC-01 ～ TC-24
├── cordis.patch.yml                 # dsh.bundle.patch 插件行声明
└── package.json
```

## 注册契约（对齐 DSH 0.2.1-rc.3 实测面）

| 导出 | 说明 |
| --- | --- |
| `name` | `@dsh/dsh-plugin-agent-memory`（与 `package.json` `name` 一致；loader 按 patch 行 `name` 导入模块） |
| `inject` | `["llm", "tools", "systemPrompt"]`（llm 供裁判/抽取调用；tools 供 MemoryPort 工具代调；systemPrompt 供记忆上下文动态投影，未声明则服务不可达） |
| `Config` | Standard Schema v1 描述符；`Config["~standard"].validate` 同步返回 `{value}` 或 `{issues}`，启动期 fail-fast |
| `apply(ctx, config)` | 唯一激活入口；按 `stages.prestep.enabled` / `stages.reflect.enabled` 分别注册钩子；关闭一个不注册、不影响另一个 |

## 路径解析规则（D3 / D4）

- 所有侧车相对路径统一相对**包目录**解析，不依赖进程 cwd；绝对路径原样使用。
  - `prompts.dir`、`write.queuePath`、`observability.auditPath`、`observability.metricsPath`：相对包目录拼接一次。
  - `configDir`：相对包目录解析；`scopeCarrier.path` 作为 `configDir` 的子路径只拼一次，
    杜绝 `<configDir>/<configDir>/scope.json` 的二次拼接（默认 `<packageDir>/data/scope.json`）。
- 解析后的冻结配置由 `shared/config#resolveSidecarConfig` 归一；单测见 `tests/path-resolution.test.js`。

## Standard Schema 契约（D2）

- 宿主 cordis `resolveConfig` 调用 `Config["~standard"].validate(config)`：
  - 必须**同步**返回 `{ value }` 或 `{ issues: [{ path: string[], message }] }`，**不允许 Promise**；
  - 返回 `issues` 时宿主抛 `ValidationError`，属启动致命错误；
  - `Config` 本身必须存在并带 `~standard.version = 1`、`vendor = "dsh"`。
- 契约回归见 `tests/loader-contract.test.js` 与 `tests/config.test.js`。

## 注入契约（D8）

- `inject` 必须声明 `systemPrompt`；否则宿主不挂载该服务属性，`agent.inject` 兜底也不可达。
- 仅 prestep 开启时，`apply` 阶段一次性注册动态 context：
  `ctx.systemPrompt.context({ name: "agent-memory", order: 100, text: () => pendingInjectionText })`。
  `text` 为函数，宿主在每轮 systemPrompt 组装期求值并读取闭包当前文本；headless 每轮新进程，闭包不跨轮污染。
- `order` 用有限数 `100`，不调用 `getContextOrder` 取未登记的自定义名。
- 兜底：主路由注册/调用失败时走 `agent.inject(...)`；兜底内外均 try/catch，任何分支不得抛异常中止 turn，
  不可用记 `degrade=injection_unavailable`。用例见 `tests/injection.test.js`。

## 侧车开关语义（D6）

- **patch 层**：`apply` 注册期按 `enabled` 与 `stages.*.enabled` 决定是否注册钩子。
- **侧车层**：两个钩子每轮先 `stat+read` 重载配置，复查总开关与阶段开关；
  关闭则本轮立即放行（prestep 走 `next()`，reflect 直接返回），不再触达检索/LLM/写入通路。
- 开关来自 base ＞ overlay ＞ patch 的合并结果，每轮重读、不缓存；用例见 `tests/sidecar-switch.test.js`。

## 队列分片键（D7）

- headless 每轮新 sessionId，队列**不按 sessionId 分片**；分片键为持久 scope 键：
  `p-<sha256(level:userId??projectId??assistantId) 截断 24 位>`，anon 兜底 `anon`。
- 记录内带 `scope`；`listQueued` 遍历全部分区（排除 `committed/`、`dead/`），
  `markCommitted` / `moveToDead` 按记录内 scope 定位分区；跨进程、跨 turn、同一 scope 可补写为 `committed`。
- 分片键不拼记忆 SDK 标识或其内部用户/代理字段。

## Prompt manifest schema（Q1）

`prompts/manifest.json` 每条模板：

```json
{
  "id": "reflect-extract",
  "version": "v2",
  "file": "reflect/extract.md",
  "required": ["history", "turnMeta", "maxCandidates", "existing"],
  "optional": [],
  "output": { "format": "json", "schema": { "type": "object", "properties": { } } }
}
```

- 变量清单、版本、输出 schema **以 manifest 为准**；文件头注释仅做版本交叉校验。
- 加载期报错：缺必填变量、正文出现未声明占位符、manifest/头部版本不一致、输出 schema 非法（非 json / 缺 `properties`）。
- prestep 召回为纯规则管线，不调模型；`prestep/relevance-rank` 模板已移除，不留死文件。

## 五分钟本地校验

> 仓库 engines 要求 Node 24（`>=24 <25`）；Node 22.23.2 已复测测试全绿，仅作兼容证明。
> 本包无 `dependencies`，安装不需要联网拉取运行时包。

### 1. 校验配置（不启动 DSH，直接跑加载器）

在本包目录下：

```powershell
node --input-type=module -e "import { loadConfig } from './src/shared/config/index.js'; const c = loadConfig({}); console.log('config OK, top-level keys:', Object.keys(c).length)"
```

未知键、越界值、非法枚举、库额度之和超总预算都会在启动期 fail-fast，并抛出带完整
配置路径的中文文案（见 `tests/config.test.js`、`tests/sidecar.test.js`）。

### 2. 跑单测

```powershell
# Node 24（仓库默认）
node D:\DoubaoRepo\DSHAgent\node_modules\vitest\vitest.mjs run --no-file-parallelism

# 或在包内 pnpm 可用时
pnpm test
```

Node 22 兼容复测：使用 PATH 默认 `node v22.23.2` 执行同一条 vitest 命令即可。

### 3. 构建

```powershell
node scripts/build.mjs      # 产物落 dist/，main 指向 ./dist/index.js
```

### 4. 打 tgz 并验证可被独立安装后 import

```powershell
pnpm pack                                   # 产出 dsh-plugin-agent-memory-<version>.tgz
# 在一个空临时目录：
npm i <上一步生成的 .tgz 绝对路径>
node --input-type=module -e "const p = await import('@dsh/dsh-plugin-agent-memory'); console.log(p.name, typeof p.apply, typeof p.Config)"
```

## 配置与侧车热生效

- 优先级：DSH patch 行 `config:` ＞ `<configDir>/plugin.yaml`（overlay）＞ `config/base.yaml`。
- 配置、提示词、scope 载体、队列均为包内侧车；钩子内每轮 `stat` + `read`，**不缓存旧值**，
  改完下一轮进程即生效，无需重打包。
- YAML 普通标量**不做** `${ENV}` 插值；环境变量只能在 patch 行 `!!js` 表达式内读取。
- 阈值、预算、top_k、最大轮次、模型名/温度、超时、开关全部来自配置，代码内不写常量。

### 离线可打包性说明

- **运行时依赖为零**：未引入任何 npm 运行时包，也没有原生二进制依赖；打包进 tgz 的
  只有 `dist/`、`config/`、`prompts/`、`cordis.patch.yml`、`README.md`。
- 配置解析使用包内置的极简 YAML 子集解析器（支持注释、布尔、嵌套映射、标量、简单列表；
  **不支持**锚点/别名、多文档、复杂类型），侧车文件保持在该子集范围内即可。
- 内网打包：在可联网机器执行 `pnpm pack`，将 tgz 拷贝到内网解压安装；无需 registry 镜像。

## 测试矩阵（TC-01 ～ TC-24）

| 编号 | 判据 | 覆盖用例 |
| --- | --- | --- |
| TC-01 | 双钩子按开关注册 | `tests/hooks.test.js` |
| TC-02 | 配置 schema 校验通过且产物冻结 | `tests/config.test.js` |
| TC-03 | 三份 reflect 模板加载成功；manifest schema 加载期校验 | `tests/prompt-registry.test.js` |
| TC-04 | 侧车变更下一轮生效；patch＞overlay＞base | `tests/sidecar.test.js` |
| TC-05 | 阶段分区：关闭一方不构造另一方读取路径 | `tests/hooks.test.js` |
| TC-06 | 5000 预算分项裁剪与取舍顺序 | `tests/pipeline.test.js` |
| TC-07 | 2-gram Jaccard 近重复合并；低相关度不误并 | `tests/pipeline.test.js` |
| TC-08 | 评分加权与收敛公式 | `tests/scoring.test.js` |
| TC-09 | 准入门槛（置信度/分类/空内容） | `tests/scoring.test.js` |
| TC-10 | scope 载体 v1/v2 解析与校验 | `tests/scope.test.js` |
| TC-11 | 注入走 systemPrompt.context 动态投影（text 为函数），session.append 零调用；主路由不可用降级 agent.inject | `tests/injection.test.js` |
| TC-12 | 跨轮队列持久化：入队 → 新实例补写 → committed | `tests/sidecar.test.js` |
| TC-13 | 无凭据/地址纪律：不写死 host/port/token | `tests/secrets.test.js` |
| TC-14 | 阶段目录分区与禁字段名 | `tests/boundary.test.js` |
| TC-15 | tool / queue / auto 通路选择 | `tests/memory-port.test.js` |
| TC-16 | View 未 offer / 缺 Agent / 子代理未回写错误码归一 | `tests/memory-port.test.js` |
| TC-17 | 审计脱敏：query 只记哈希，凭据/地址掩码 | `tests/audit.test.js` |
| TC-18 | 未知键/越界值/非法枚举 fail-fast 文案断言 | `tests/config.test.js` |
| TC-19 | 提示词缺必填变量 / manifest 版本不一致 → 加载失败 | `tests/prompt-registry.test.js` |
| TC-20 | 两阶段独立开关（关其一，另一钩子正常） | `tests/hooks.test.js` |
| TC-21 | prestep 任意内部异常均 fail-open，turn 不被中止 | `tests/failopen.test.js` |
| TC-22 | auto 通路：有 agent→tool；无 agent/View 拒绝→queue | `tests/memory-port.test.js` |
| TC-23 | `src/`、`config/`、`prompts/` 无 mem0 直连痕迹 | `tests/boundary.test.js`、`tests/secrets.test.js` |
| TC-24 | `stages/prestep` 与 `stages/reflect` 互不引用（import 图静态守卫） | `tests/boundary.test.js` |

## 边界纪律（自检）

- 包内 `rg -i 'mem0|/v3/memories|user_id=|agent_id=' src config prompts` 必须为空，
  该断言由 TC-23 在测试内静态执行。
- stages 代码不出现 `memoryBodyId` / `spaceRef` / `user_id` / `agent_id` 字段名，
  也不由 userId 派生任何 Space 标识；spaceRef 仅由共享层原样透传。
- 队列重试节奏 1s / 5s / 15s，耗尽入 `dead/`；补写成功归档到 `committed/`，活动队列不再保留。
- LLM 调用无 timeout 字段，全部以 `AbortSignal` 截止（reflect 单次 8000ms、总截止 15000ms）。
