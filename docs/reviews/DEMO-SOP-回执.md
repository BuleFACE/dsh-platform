# DEMO-SOP 回执 · 预设 systemPrompt 真正渲染进 SDK profile patch（「管家」SOP 注入演示）

- 分支：`issue/demo-sop`（本地基线提交 `4d68ba7`，内容等于远端 main `8259f4d`）
- 工作树：`D:\DoubaoRepo\wt-demo-sop-main\BuleFACE-dsh-platform-8259f4d`
- 范围：仅渲染层一处改动；只改两个源文件 + 本回执，不动 lockfile、不动其它包、不 push、不新建分支
- 环境：Windows 11 + PowerShell 7；Node v22.23.2（仓库 engines `>=24 <25`，仅告警，不阻断）；pnpm 9.15.9（`corepack pnpm`）

## 一、改动内容

### 1. `packages/engine-bridge/src/profile-render.ts`

原实现：`preset.systemPrompt.trim() !== ''` 时只 push 一行头部注释（`# systemPrompt 留痕：…归后续 issue`），正文不进 patch。

改为：在两行 header 注释之后、`- id: "agent-preset-registry"` 之前，输出**顶层覆盖行**（与注册表行同级缩进，不塞进 `- insert:` 列表）：

```yaml
- id: "system-prompt"
  config:
    personaPrefix: <yamlQuote(preset.systemPrompt.trim())>
```

口径：

- 标量仍走文件内现有 `yamlQuote`（= `JSON.stringify`）；缩进与既有顶层行一致：`- id:` 顶格、`  config:` 两空格、`    personaPrefix:` 四空格。
- 不新增插件、不读盘、不查库；`systemPrompt` 为空串 / 全空白时分支保持原样，**不输出任何 system-prompt 行**。
- 顺带把 `RenderPreset.systemPrompt` 的字段注释从「仅写入头部注释留痕」更新为新口径（同文件内注释变更，允许）。

### 2. `packages/engine-bridge/src/profile-render.test.ts`

- 两个既有用例的整段快照（无插件用例、mcp+常规插件用例）中旧注释行，同步替换为新的三行顶层 `system-prompt` 段；快照强度不变（仍是整段 `toBe` 逐字比较，未用 `toContain` 模糊放过）。
- 新增用例 1：`systemPrompt` 为 `''` / `'   '` / `'\t\n  '` 三种空形态时，产物中**整段** `- id: "system-prompt"` 不出现，且 `personaPrefix`、`system-prompt` 字样均不出现。
- 新增用例 2：多行 SOP 渲染为单行双引号标量，换行以 `\n` 转义；断言整段快照，验证不产生 YAML block scalar（`|`）、也不真换行打断行结构。

## 二、为什么选 `personaPrefix`，而不新增插件

- dsh 侧 `system-prompt` 是 **base 常驻内置行**，profile patch 方言按同 id 覆盖即可改其配置；平台侧**不往 runtime 塞新插件**，只做同 id 覆盖。
- 这符合 B30 既定口径：**预设 → profile 单向渲染，插件只经平台改**。渲染器产物里 `system-prompt` 与 `agent-preset-registry` 一样都是覆盖行，`- insert:` 下只挂 mcp-client / 本地脚本两类新插件。
- `personaPrefix` 是该内置行 persona 段的前缀配置位，预设 SOP 作为前缀注入 persona 段，装配归属不扩散到 runtime 插件清单。

## 三、验收（命令与实测结果）

### 1. 定向渲染测试

命令：

```powershell
corepack pnpm --filter @dsh/engine-bridge exec vitest run src/profile-render.test.ts
```

结果：**全绿**。

```
RUN  v2.1.9 …/packages/engine-bridge
 ✓ src/profile-render.test.ts (12 tests) 6ms
 Test Files  1 passed (1)
      Tests  12 passed (12)
```

### 2. 包级测试

命令：

```powershell
corepack pnpm --filter @dsh/engine-bridge test
```

结果：**382 passed / 1 failed（383 总）**；33 个测试文件通过、1 个文件失败。

- 唯一失败用例：`src/credentials-materialize.test.ts`「权限：文件 0600、父目录 0700」——`expect(fileMode).toBe(0o600)`，Windows/NTFS 上报 438（`0o666`）。**已用 git stash 在基线上复现同一失败**：与本次改动无关，是 Windows 不支持 Unix mode 位的既有平台问题（该用例在 Linux 测试 VM 上应通过）。
- 前置环境：本工作树初始 `@dsh/shared/dist` 未构建，18 个引用 `@dsh/shared` 的套件在 vite 解析期即报 `Failed to resolve entry for package "@dsh/shared"`。先执行 `corepack pnpm --filter @dsh/shared build`（产出物为 gitignored 的 `dist/`，不入库、不改 lockfile）后，这些套件正常收集；上述 shared 缺失失败在基线上同样存在。

### 3. 类型检查

包内无 `typecheck` 脚本；正式类型入口为 build 配置（`tsconfig.build.json`，排除 `*.test.ts`）：

命令：

```powershell
corepack pnpm --filter @dsh/engine-bridge build
# 等价：corepack pnpm --filter @dsh/engine-bridge exec tsc -p tsconfig.build.json
```

结果：**exit 0**，无类型错误。

附注：直接 `tsc -p tsconfig.json --noEmit` 会把测试文件纳入 program，存在一批基线既有的测试侧类型报错（`unknown` 收窄、rootDir 跨包、mjs 缺声明等），**无一指向本次改动的两个文件**；正式构建口径以上述 build 配置为准。

### 4. Lint（尽力）

命令：

```powershell
corepack pnpm --filter @dsh/engine-bridge exec eslint src/profile-render.ts src/profile-render.test.ts --max-warnings=0
```

结果：**exit 0**，无告警。

## 四、真实 SOP 样例渲染片段（带换行）

样例预设：`name=演示管家`，`model=echo-model`，一条 streamable-http mcp 插件；systemPrompt 为 5 行中文 SOP（含「」全角引号与分号）。渲染产物：

```yaml
# B30-I25 · SDK profile patch（进程级固化；预设 × 模型路由单向渲染，本产物不落盘，落盘归 I10）
# preset: "ps_demo_sop" · org: "org-1" · route: "echo" · model: "echo-model"
- id: "system-prompt"
  config:
    personaPrefix: "你是「演示管家」，负责 SOP 注入演示。\n职责边界：\n1. 只受理演示工单，不越权操作生产环境；\n2. 引用知识库前先核对条目有效期；\n3. 答复结尾注明依据条目编号。"
- id: "agent-preset-registry"
  disabled: false
- insert:
    - id: "mcp-docs-mcp"
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: "docs-mcp"
        transport: "streamable-http"
        url: "https://mcp.local/docs"
        headers: {}
```

肉眼核对：

- `- id: "system-prompt"` 段存在，位于 header 注释之后、注册表行之前，顶层同级缩进；
- SOP 正文完整（5 行齐全，全角字符无丢失）；
- 换行在单行双引号标量内以 `\n` 转义，未真换行打断 YAML 行结构，未使用 block scalar；
- 注册表行与 `- insert:` 下 mcp 行与基线字节一致，无附带改动。

## 五、已知边界

1. **插值模板约束**：`personaPrefix` 是严格插值模板，SOP 正文禁止出现 `{{...}}` 占位形态（会被模板引擎按变量插值解析）；正文如需书写双花括号，须先在合成期转义或改写。
2. **部署级生效**：persona 属部署级配置，进程级常驻 base 进程启动时固化；**改 SOP 后需重启 engine-bridge（对应常驻 base 进程）才生效**，不会热更新到已驻留进程。
3. **段落归属**：`personaPrefix` 只是 persona 段的前缀，不是独立 section；流程类规则（步骤、边界、引用要求）注入后可能与引擎既有 instructions 段混排，长流程 SOP 的分段归并效果仍需在真机上观察。

## 六、剩余风险

- 包级测试在本机 Windows 上留 1 个既有 mode 位失败用例（`credentials-materialize`），需在 Linux 测试 VM 上复核通过；本次改动不涉该链路。
- `personaPrefix` 与内置 system-prompt 行后续配置项（如 persona 正文后缀、instructions 段）的合并顺序，以 base 侧内置行实际装配为准；本回执只覆盖渲染产物形状，未改 runtime 合并逻辑。
- 多行 SOP 的转义正确性由快照用例与本次样例双重锁定；若后续 SOP 引入反斜杠、引号等特殊字符，`JSON.stringify` 口径下转义仍成立，但需补样例回归。
