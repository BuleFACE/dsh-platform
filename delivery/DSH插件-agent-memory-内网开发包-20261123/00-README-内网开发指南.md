# dsh-plugin-agent-memory · 内网独立开发包

版本：0.1.2　生成日期：2026-11-23
用途：**不依赖主仓、不联网即可开发、测试、打包**的插件独立工作副本。带进内网解压即用。

---

## 一、30 秒上手

```bash
cd plugin
node -v            # 需要 Node 22.x（与生产 DSH 基线一致；Node 24 亦可）
npm test           # 17 个测试文件 / 103 用例，全部应通过
node scripts/build.mjs   # src/ → dist/（ESM 原样拷贝，无转译）
npm pack           # 产出 dsh-dsh-plugin-agent-memory-0.1.2.tgz
```

`node_modules` 已内置（vitest 2.1.9 + yaml 2.9.1，共约 25 MB），**无需联网安装**。
若要重装：`npm install --registry=<内网 npm 镜像>`。

## 二、目录结构

```
DSH插件-agent-memory-内网开发包-20261123/
├── plugin/                     ← 插件本体，独立可跑
│   ├── src/
│   │   ├── index.js            单插件注册点（导出 Config / name / inject）
│   │   ├── stages/prestep/     推理前：召回编排（pipeline.js 是纯函数流水线）
│   │   ├── stages/reflect/     推理后：反思沉淀（scoring.js 五维打分）
│   │   └── shared/             配置、提示词注册、MemoryPort 门面、审计、类型
│   ├── tests/                  17 个测试文件，含 loader-contract / sidecar-switch / scope
│   ├── config/base.yaml        全部可调参数（预算、阈值、轮次、模型、开关）
│   ├── prompts/                外置提示词 + manifest.json（占位符与 schema 校验）
│   ├── cordis.patch.yml        注册补丁（改前先看第四节“踩过的坑”）
│   ├── scripts/build.mjs       构建脚本（纯 Node，零依赖）
│   └── README.md              插件自身说明（更详细的设计说明）
├── docs/
│   ├── agent-memory-plugin.md          设计定稿（含 §13 未闭环清单）
│   ├── agent-memory-plugin-receipt.md  验收回执（含缺陷修复记录）
│   ├── dsh-plugin-runtime-facts.md     宿主运行时勘定事实（F1–F11）★先读这个
│   └── dsh-mnemon-contract.md          记忆服务契约（真实入口与限制）
├── prompts/记忆与反思单插件-执行提示词.md  六段式执行提示词，可整体粘贴复现本轮工作
└── dist-tgz/                   已构建好的 0.1.2 包，可直接装
```

## 三、开发前必须知道的六条事实（都实测过，别再重新踩）

1. **`agent/pre-step` 的 payload 只有 `{agent, messages, turn, step, signal}`**，没有 query / scope / budget。query 自己从最后一条 user 消息取；作用域由上游载体（`scope.json` / `spaceRef`）下发，**插件内不得拼接任何用户标识**。
2. **dsh-mnemon 没有 `memory.add` / `memory.search`**。它只暴露 `mnemonMemory.installContributions`；真实读写走 `ctx.tools.execute({name:"mnemon_remember"|"mnemon_recall", agent})`，且要求**存活 Agent + 已配置 Memory Space + View 已 offer 对应 route**。
3. **`would exceed memory runtime memory capacity` 不是 mem0 配额**，来自 runtime 本地文件上限（memory 10240 B / user 4096 B / 单条 8192 B / 总 1 MiB）。所以：反思产物只写 Memory Space，**禁止写 runtime memory**；prestep 对 runtime 只读。
4. **`agent/turn-stopping` 时工具有条件可用**：有存活 Agent 且配置了 Memory Space 时可调；未配置会被 View 拒绝；无存活 Agent 直接硬阻断。因此 MemoryPort 设计为 **tool 主通路 + queue 降级**，不假装同步成功。
5. **两阶段禁止互相 import**：`stages/prestep` 与 `stages/reflect` 之间无引用（有静态检查与单测锁死），关任一阶段不影响另一阶段。
6. **注入走 `systemPrompt.context()` 函数式投影**，只作用于模型可见视图，不改会话原文、不写 LibreChat MongoDB。

## 四、踩过的坑（改之前先看，省两天）

| 坑 | 现象 | 正确做法 |
|---|---|---|
| patch `name` 与包名不一致 | 安装后 loader 无法激活 | `cordis.patch.yml` 里的 `name` 必须与 `package.json` 的 `name` **完全一致**，且 YAML 中含 `@` 的值**必须加引号** |
| `Config` 不是 Standard Schema | 激活期抛错 | 导出对象需实现 `~standard.validate`，同步返回（返回 Promise 会被拒） |
| 调 `ctx.systemPrompt` | 该服务未注入，异常导致注入全断 | 用 `ctx.systemPrompt.context()` 投影；确认宿主版本确实注入该服务 |
| 写 runtime memory | 触发 1 MiB 容量上限 | 只写 Memory Space |
| 从 `_probe` 相对路径 import | 离开开发机即失效 | 已改为 `devDependencies` 声明（见第六节） |

## 五、改配置与提示词的标准姿势（不用重打包）

- **参数**：改 `config/base.yaml`（预算 5000 总/1200/1500/1500/640、Jaccard 0.85、judge 0.2/512、extract 0.1/1024、maxRounds 2、收敛 0.8、总截止 15s）。headless 每轮新进程，**下一轮生效**，不需要重打包、不需要重装。
- **提示词**：改 `prompts/*.md`，同时更新 `prompts/manifest.json` 里的占位符声明与版本。缺变量或版本不符会在**加载期**被拒（不是运行时静默）。
- 不要往 `src/` 里写常量。任何可调数值都进 `config/base.yaml`，否则违反本插件的解耦约定。

## 六、本包相对主仓的两处修改（重要）

为了让这个目录**脱离主仓独立可跑**，做了两处改动：

1. `tests/loader-contract.test.js`：原来从 `../../../_probe/.../yaml/dist/index.js` 相对路径 import（依赖开发机的探针快照），现改为 `import { parseDocument } from "yaml"`。
2. `package.json`：新增 `devDependencies: { "vitest": "2.1.9", "yaml": "2.9.1" }`，使 `npm install` 能独立还原测试环境。

这两处不改，内网解压后 `npm test` 会直接失败。回主仓合并时请保留。

## 七、装进 DSH 的两种方式

```bash
# 方式一：本地路径安装（内网单机验证最快）
dsh plugin add /path/to/dsh-dsh-plugin-agent-memory-0.1.2.tgz

# 方式二：推进内网 Verdaccio，再按插件名安装
npm publish --registry http://<verdaccio>/ dsh-dsh-plugin-agent-memory-0.1.2.tgz
```

安装后自检：`name` 能被 loader 解析、`Config` 校验通过、patch 开关两组（prestep / reflect）分别开关各跑一轮。

## 八、已知缺口（别对外说“已通过”）

- **Memory Space / View offer 端到端 recall/remember 未联调**——这是“越用越懂用户”的真实门槛，优先级最高。
- judge 主通路 provider/model 回落未实测；committed/dead 队列归档未压测。
- 预算热改无可观测出口；同进程热重载不支持（headless 每轮新进程，属预期）。
- `spaceRef` 上游载体尚未落地。
- 完整清单见 `docs/agent-memory-plugin.md` §13。

## 九、红线

1. 不直连 mem0（SDK、HTTP 都不行）。
2. 不在插件内拼接用户标识或做作用域编码，只透传 `scope` / `spaceRef`。
3. 不改 `dsh-api` 源码。
4. 不写死地址、端口、凭据；不连接生产网。
5. 不升级 DSH 版本（一期锁 0.2.1-rc.3）。

## 十、校验

```bash
sha256sum -c MANIFEST.sha256
```
