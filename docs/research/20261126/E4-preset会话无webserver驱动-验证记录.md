# E4 · preset 会话能否在无 webserver 的引擎里驱动 —— 验证记录

> **注（2026-11-27 整改）**：本文为 11-26 时期的架构基线，保留原文留档。其中与现行口径冲突的部分已由 11-27 裁决取代，现行口径以 `数据归属与外脑接入-20261127.md`、`云盘服务与远程执行器设计-20261127.md` 为准；整改明细见 `整改记录-20261127.md`。
>
> **适用边界**：该记录描述的是 0.2.3-alpha.2 **源码现状**，有效；但"会话控制器依赖 `fileUploads` / `workspaceRegistry` / `attachment-local` 注入"这条**不再适用于新会话层**（D13 引用式附件 + 自建会话层，Q-18）。

- 实验编号：E4
- 日期：2026-11-27（本机时间；探针进程内时间戳见各报告 JSON）
- 范围：只做 E4。未重做 E1'/E2'/E3，未碰 Q 系列、四之二/四之三开发项、P2/P3 内网项；未连测试 VM、内网或生产；未改 `工作清单.md`。

---

## ① 回执摘要

**一句话结论**：`dsh-api-session-controller` 在纯 base 引擎里被 `fileUploads`、`workspaceRegistry` 两个 web-app 专属服务卡住，整行 `pending`、服务 `sessionController` 不提供；**在探针进程内对这两项（连同子插件所需的 `connection`）打最小桩后，controller 可以激活**（`ctx.get("sessionController")` 非 null，构造完成），并能经其 `session.create` / `session.prompt` 走完建会话 + 两轮模型回复 + 冷读；但它仍是挂在 typert/`connection` 网关上的 web 会话控制器，不暴露进程内 `resume` 入口。**预设绑定机制本身不依赖该 controller**：自研进程内薄驱动直调 `agents.create` / `agents.resume` 并在 `setup` 回调里 `agentPresets.mount(agentCtx, id)`，配合自写的进程内 stub LLM provider，已完整跑通「建绑定预设的会话 → 两轮消息（模型回复文本正常收口、状态 idle/turn/end）→ 进程内冷读 resume → 跨进程冷读 → 续聊沿用同一预设」。**预设不必降级为门户层模板；引擎侧须自带薄驱动；controller 即便打桩激活也只宜作 web 会话控制器复用。**

**关键证据**：

- controller 未打桩时的原始告警（`logs/inspect-e4min-stderr.txt`）：
  > `session-controller (@deepseek-ai/dsh-api-session-controller): pending (waiting for services: fileUploads, workspaceRegistry)`
- 打桩后 controller 激活（`logs/stubctl-e4min.json`）：`controllerPresent: true`、`controllerCtor: "SessionController"`、`activationMs: 3299`；经 `session.create` 建会话 `probe-e4-s9`，返回 `agentPreset: "standard"`；两轮 `session.prompt` 均 `outcome: idle`、`hasAssistantMessage: true`、`hasTurnEnd: true`、`errors: []`，冷读 header/投影均 `standard`。
- 薄驱动 + 自写 stub LLM 实测会话 `probe-e4-s4`：创建时 `header.agentPreset = "standard"`；一轮后冷读 `headerAgentPreset = "standard"`；resume 后 `header.agentPreset = "standard"`；二轮后跨进程冷读 `headerAgentPreset = "standard"`、`projectionAgentPreset = "standard"`（`logs/drive-fake-e4min.json`、`logs/read-crossproc-s4.json`）；两轮均有 `assistant/message` 文本、`turn/end`，`errors: []`。
- 反向对照 `probe-e4-s10`（nocontroller profile）：`sessionController: null`、typert 无 `session/*` 端点；薄驱动仍建成预设会话，两轮 idle，跨进程冷读 `standard`（`logs/drive-nocontroller-fake.json`、`logs/read-crossproc-s10.json`）。

### 六项验收点判定表

| # | 验收点 | 判定 | 一句话依据 |
|---|--------|------|-----------|
| 1 | 以 dsh-base 为底写出最小 patch profile（registry + 一个 dsh-agent-preset 行 + session-controller），不挂 webserver/web-runtime/dsh.client | **通过** | 目录 `home/profiles/e4min/`，`package.json` bundles 仅 `@deepseek-ai/dsh-base`，`cordis.patch.yml` 仅插三行；无 webserver/web-runtime/client 行。 |
| 2 | `dsh --profile <新profile> --dump-config` 通过，贴出实际加载行集合，指出有无 web 行 | **通过** | 退出码 0；去重插件名 104 个；无 `dsh-host-webserver`、`dsh-web-app`、`dsh-client-*`、`dsh-web-runtime` 行。 |
| 3 | 实测：创建绑定 preset 会话 → 两轮消息（模型回复正常收口）→ 冷读 → 校验日志记录 preset 且续聊沿用 | **通过（薄驱动 + 进程内 stub provider）** | 发行物/源码副本均无现成 fake/testkit/stub 包；自写最小进程内 stub 适配器（`probe-fake/probe-fake-1`）经 `ctx.llm.registerAdapter` 注入。会话 `probe-e4-s4`：两轮均 `idle`、`assistant/message` 文本落盘、`turn/end`、`errors: []`，header/投影 `standard` 全程；跨进程冷读 `standard`。controller 直连路径在打桩后亦可激活并跑完两轮，见点 5 与第 ③ 节点 3.B。 |
| 4 | 反向对照：去掉 controller 行，枚举所有可建预设会话的通道及报错原文；并证明同一补丁下薄驱动仍能建预设会话 | **通过** | nocontroller profile：`sessionController` 服务 `undefined`（TypeError 原文见 `callctl-nocontroller.json`）；typert 本地端点 34 个，`session/create`、`session/prompt` 均未注册（`localHasSessionCreate/Prompt: false`，`resourceKinds: []`）。薄驱动在同一无 controller 补丁下建成 `probe-e4-s10`，两轮 idle、跨进程冷读 `standard`——薄驱动不依赖 controller。 |
| 5 | session-controller 最小注入依赖表（硬依赖细分为 base 已提供 / 需桩 / 无法桩，附行号与实测依据） | **通过（含打桩复测）** | 见第 ④ 节：静态 inject 12 项中 base 已提供 10、需桩 2（`fileUploads`、`workspaceRegistry`）+ 子插件 `connection` 1；打桩后 controller 激活。无「无法桩」的静态硬依赖；但桩件只是空壳，不具备真实 web 附件/工作区/HTTP 功能。 |
| 6 | 替代路径：自研薄驱动直接 `agents.create`/`resume` + `setup` 内 `mount`；第 3 点失败则必须实测跑通；并说明 headless 拒绝是否构成问题 | **通过（实测跑通）** | 薄驱动 `driver.mjs` 完成创建、两轮 `followup`、flush、dispose、`resume`、二轮、跨进程冷读，预设全程落到 header 与投影。headless 的拒绝在其自有 `resolveAgent` 护栏内，自研引擎不经 headless，不构成问题。 |

---

## ② 被测环境与边界

| 项 | 值 / 说明 |
|----|-----------|
| 操作系统 | Windows 11，pwsh 7；本机 Bash 不可用，全部走 PowerShell。 |
| Node | 便携版 v24.11.0：`D:\DoubaoRepo\tools\node-v24.11.0-win-x64\node.exe`（系统 Node v22 未用于跑 DSH）。 |
| DSH 发行物（只读，未改） | `D:\DoubaoRepo\DSHAgent\runtime\dsh`，CLI 入口 `runtime\dsh\lib\bin.js`，版本 0.2.1-rc.3。 |
| 源码副本（仅 Grep，未改） | `D:\DoubaoRepo\DSHAgent\_probe\plugin\dsh-facts\src\@deepseek-ai\dsh\node_modules\@deepseek-ai\`。 |
| 隔离 | `DSH_HOME=D:\DoubaoRepo\DSHAgent\_probe\e4-sessionctl-20261127\home`；`DEEPSEEK_API_KEY=""`；`DSH_TELEMETRY_DISABLED=1`；未写用户真实 `~/.dsh`；未改 runtime 本体与源码副本。 |
| 模型 | 未接真实模型 API（账号 403 欠费，`DEEPSEEK_API_KEY=""`）。两轮对话由自写的进程内 stub provider `probe-fake/probe-fake-1` 收口：适配器经 `ctx.llm.registerAdapter` 注册，`stream()` 产出固定文本流（`block-start → text-delta → block-end → usage → finish{stop}`），不触网、不需要 key。 |
| 工作目录 | 探针内 `home\work`；会话持久化落在探针 `home\sessions`、投影缓存落在 `home\storages`。 |

**app-boot 如何发现自定义 profile / 补丁（源码核实）**：

- 一个 profile 是 `$DSH_HOME/profiles/<name>/` 目录，内含 `package.json`（清单 `dsh.profile.bundles` 有序 bundle 列表）与 `cordis.patch.yml`（用户补丁层，在所有 bundle 层之后施加）。源码：`dsh-app-boot/lib/index.js:488-509`（`PROFILES_DIR="profiles"`、`PROFILE_PATCH_FILENAME="cordis.patch.yml"`）。
- 组合顺序：空入口列表 → 按 `dsh.profile.bundles` 顺序施加各 bundle 的 patch → profile 自身 `cordis.patch.yml` → home 级用户补丁 → `--patch` 覆盖层 → 遥测开关。源码：`dsh-app-boot/lib/index.js:488-497`；`profile-boot-C14i-8IN.js:236-247`（`composeProfile`）。
- 模块双锚点解析：bundle 名先从 DSH 安装目录解析，再回退 profile 目录（`dsh-app-boot/lib/index.js:499-503`）。本次三行所需包（registry、agent-preset、session-controller）均随发行物安装，无需 profile 内 `node_modules` 额外安装。
- `--profile <p>` 由 `resolveProfileDir` 定位目录（`dsh-app-boot/lib/index.js:546`），`loadProfile` 在 `:1065`；`--patch` 覆盖层走 `loadOverlayPatches`。本次未使用 `--patch`，全部补丁落在 profile 自己的 `cordis.patch.yml`。

---

## ③ 逐验收点记录

### 验收点 1：最小 patch profile

**执行命令（文件落位，探针目录内）**：

```powershell
$probe = "D:\DoubaoRepo\DSHAgent\_probe\e4-sessionctl-20261127"
# home\profiles\e4min\package.json
# home\profiles\e4min\cordis.yml            （空入口列表 []）
# home\profiles\e4min\pnpm-workspace.yaml
# home\profiles\e4min\cordis.patch.yml      （registry / preset-standard / session-controller 三行）
```

`package.json` 清单（`home\profiles\e4min\package.json`）：

```json
{
  "name": "dsh-profile-e4min",
  "private": true,
  "dependencies": {},
  "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base"] } }
}
```

`cordis.patch.yml` 仅插入三行（完整文件见附录路径）：

```yaml
- insert:
    - id: agent-preset-registry
      name: '@deepseek-ai/dsh-agent-preset-registry'
      config: { default: standard }

- insert:
    - id: preset-standard
      name: '@deepseek-ai/dsh-agent-preset'
      config: { id: standard, order: 1, plugins: [ ... ] }

- insert:
    - id: session-controller
      name: '@deepseek-ai/dsh-api-session-controller'
```

**边界核对**：patch 中没有任何 `dsh-host-webserver`、`dsh-web-runtime`、`dsh.client-*`、`dsh-web-app`、`dsh-headless`、`dsh-sdk-app` 行；bundles 只有 `dsh-base`。

**结论**：**通过**。最小 profile 骨架可被 app-boot 发现并作为 `--profile e4min` 加载。

---

### 验收点 2：`--dump-config` 行集合

**执行命令**：

```powershell
$probe = "D:\DoubaoRepo\DSHAgent\_probe\e4-sessionctl-20261127"
$node  = "D:\DoubaoRepo\tools\node-v24.11.0-win-x64\node.exe"
$env:DSH_HOME = "$probe\home"
$env:DEEPSEEK_API_KEY = ""
$env:DSH_TELEMETRY_DISABLED = "1"
& $node "D:\DoubaoRepo\DSHAgent\runtime\dsh\lib\bin.js" --profile e4min --dump-config `
  2>"$probe\logs\dump-e4min-stderr.txt" | Out-File -Encoding utf8 "$probe\logs\dump-e4min-config.txt"
"EXIT=$LASTEXITCODE"
```

**原始输出片段**：

- 退出码：`EXIT=0`；`dump-e4min-stderr.txt` 大小 0B（无告警）。
- 补丁层锚点与三插入行（`dump-e4min-config.txt:361-371`、`:471-472`）：

```text
# == D:\...\home\profiles\e4min\cordis.patch.yml
- id: agent-preset-registry
  name: '@deepseek-ai/dsh-agent-preset-registry'
  config:
    default: standard
- id: preset-standard
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: standard
    order: 1
    plugins:
      ...
- id: session-controller
  name: '@deepseek-ai/dsh-api-session-controller'
```

**行集合统计（测量方法：对 dump 文本逐行提取 `name:` 后去重计数）**：去重插件名 **104** 个，清单存 `logs\dump-e4min-names.txt`。

**web / client 行核对（在 104 个名字里按 `web|client|host|runtime|server|app|headless|sdk` 过滤）**：

```text
@deepseek-ai/dsh-ptc-runtime-node      # 子代理运行时节点，非 webserver
@deepseek-ai/dsh-tool-web
@deepseek-ai/dsh-web-deepseek-api
@deepseek-ai/dsh-web-fetch-http
@deepseek-ai/dsh-web-search-deepseek
@deepseek-ai/dsh-web
@deepseek-ai/dsh-api-gateway           # base 自带 typert 网关骨架
@deepseek-ai/dsh-api-remote-access     # base 自带远程访问服务
@deepseek-ai/dsh-user-approval
```

**结论**：**通过**。实际加载集合里**没有** `dsh-host-webserver`、没有 `dsh-web-runtime`、没有任何 `dsh.client-*` / `dsh-client-ui-*` 行、没有 `dsh-web-app`、`dsh-headless`、`dsh-sdk-app`。上面 `dsh-web*` 均为 base 自带的 web 搜索/抓取工具链；`dsh-api-gateway` 是 base 挂载的 typert 网关骨架，本身不创建 HTTP 监听（其连接依赖由 webserver 侧 `connection`/`webServer` 服务注入，见点 4/5）。

---

### 验收点 3：两轮消息以模型回复正常收口（fake provider 注入 + 全场景冷读）

#### 3.A 现成 fake LLM 排查结论

按要求先在源码副本与发行物内找可复用的 fake adapter / scripted provider / stub stream：

- 包名按 `testkit / llm / adapter / provider / fake / stub / mock` 过滤：`runtime/dsh/node_modules/@deepseek-ai/` 与源码副本 `.../node_modules/@deepseek-ai/` 下只有 `dsh-llm`、`dsh-llm-deepseek`、`dsh-llm-pi-ai`、`dsh-llm-retry`、`dsh-llm-deepseek-account/api-key` 等真实 provider/重试包；**不存在** `dsh-agent-loop-testkit`、`dsh-llm-testkit`、`dsh-adapter-*`、`dsh-provider-*` 之类测试工具包。
- 导出面复核：`dsh-llm/lib/index.js:2429` 的 `export { ... }` 列表内无 `FakeAdapter / ScriptedProvider / stub / mock / testkit` 符号；`dsh-agent-loop/lib/index.js` 内 grep `fake|stub|mock` 无命中，包内也未随包发布 `tests/` 目录（仅有 zod 自带 tests）。
- 结论：**没有随包发布的现成 fake 实现可复用**；按预案自写最小进程内 stub provider。

#### 3.B stub provider 接入方式（注入点 / 包名 / 行号 / 探针文件）

- **注入点**：LLM 运行时服务 `llm` 的公开适配器注册口 `ctx.llm.registerAdapter([providers], adapter)`（`@deepseek-ai/dsh-llm/lib/index.js:1842`；重复 provider 抛 `DUPLICATE_ADAPTER`，`:1872`）。适配器契约基类 `LlmAdapter`（`:1670`），需实现 `providerInfo`（`:1676`）、`resolveModel`（`:1733`）、`stream(options)` 异步生成器；默认 `prepareCall`（`:1749`）即 `stream`。
- **chunk 协议**（抄自真实 `dsh-llm-deepseek/lib/index.js:1967-2026` 的 `translate`）：`block-start{index,blockType:"text"}` → `text-delta{index,text}` → `block-end{index,block:{type:"text",text}}` → `usage{usage}` → `finish{reason:{kind:"stop"}}`；reason kinds `stop/tool-calls/max-tokens`（`:1925-1930`）。助手落盘事件为 `assistant/message`，`data.message.content` 为文本块数组（`dsh-agent-loop/lib/index.js:1148-1156`）。
- **探针实现**：`driver.mjs` 内 `ProbeFakeAdapter extends llmMod.LlmAdapter`（`driver.mjs:47-65`），`registerFakeLlm(ctx, d)` 调 `llm.registerAdapter(["probe-fake"], new ProbeFakeAdapter())`（`driver.mjs:67-73`）；路由名 `probe-fake`、模型 `probe-fake-1`。模型选择同时落到 `installModelSelection(agentCtx, {current: selection})` 与 `agentOptions`（`driver.mjs:181-193`）。
- 适配器 `stream` 取 `options.messages` 最后一条 user 文本，回固定串 `[probe-fake] acknowledged your message: "<前 80 字>"`，产出上述 chunk 序列；不触网、不读 key。

#### 3.C 全场景实测（薄驱动 + stub provider，会话 `probe-e4-s4`）

**命令**：

```powershell
$probe = "D:\DoubaoRepo\DSHAgent\_probe\e4-sessionctl-20261127"
$node  = "D:\DoubaoRepo\tools\node-v24.11.0-win-x64\node.exe"
$env:DSH_HOME = "$probe\home"; $env:DEEPSEEK_API_KEY = ""; $env:DSH_TELEMETRY_DISABLED = "1"
Remove-Item "$probe\home\sessions" -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item "$probe\home\storages" -Recurse -Force -ErrorAction SilentlyContinue
& $node "$probe\driver.mjs" drive e4min "$probe\logs\drive-fake-e4min.json" "probe-e4-s4" "standard"
& $node "$probe\driver.mjs" read  e4min "$probe\logs\read-crossproc-s4.json" "probe-e4-s4"
```

**两轮模型回复原始片段与回合状态（`drive-fake-e4min.json` 的 `drive.phases`）**：

```json
{ "phase": "create",
  "header": { "id": "probe-e4-s4", "cwd": "...\\home\\work", "agentPreset": "standard" },
  "seq": 3, "assistantTexts": [] }

{ "phase": "round1", "ms": 412, "outcome": "idle", "status": "idle", "seq": 19,
  "errors": [], "hasAssistantMessage": true, "hasTurnEnd": true,
  "assistantTexts": [
    "[probe-fake] acknowledged your message: \"Time sampled while preparing turn 1, step 1: 2026-11-27T07:40:00+08:00[Asia/Shan\"" ] }

{ "phase": "cold-read-1", "headerAgentPreset": "standard", "eventCount": 19 }

{ "phase": "resume",
  "header": { "id": "probe-e4-s4", "cwd": "...\\home\\work", "agentPreset": "standard" },
  "seq": 20 }

{ "phase": "round2", "ms": 168, "outcome": "idle", "status": "idle", "seq": 29,
  "errors": [], "hasAssistantMessage": true, "hasTurnEnd": true,
  "assistantTexts": [
    "[probe-fake] acknowledged your message: \"Time sampled ...[Asia/Shan\"",
    "[probe-fake] acknowledged your message: \"E4 round 2: please reply with a second short acknowledgement.\"" ] }

{ "phase": "cold-read-2", "headerAgentPreset": "standard", "eventCount": 29,
  "projectionAgentPreset": "standard" }
```

> 说明：round1 取到的最后一条 user 文本是 `time-context` 注入的时间系统消息（事件流内有多条 `user/message`），故回复引用了时间串；round2 正确引用了用户文本「E4 round 2: ...」。两轮均以 `assistant/message` + `turn/end` 正常收口，`agent/error` 计数 0，不是 provider 报错后的降级结束。

**跨进程冷读（`read-crossproc-s4.json`，独立进程）**：

```json
"read": { "headerAgentPreset": "standard", "eventCount": 29,
          "projectionAgentPreset": "standard" }
```

**预设绑定全程核对**：create / cold-read-1 / resume / cold-read-2 四处 `header.agentPreset` 与投影 `values.agentPreset` 均为 `standard`；`agent-preset/selected` 事件为空（新建路径不写 selected 事件，见第 ⑧ 节问题 3）。

#### 3.D 打桩后经 controller 走同一套两轮（会话 `probe-e4-s9`，细节见点 5）

在 e4min profile 内对 `fileUploads` / `workspaceRegistry` / `connection` 打桩、controller 激活后，经 controller 的 `session.create` + 两次 `session.prompt` 同样跑完：两轮 `idle`、`assistant/message`、`turn/end`、`errors: []`，冷读 header/投影 `standard`。该路径证据与桩面见第 ③ 节点 5.B。

**结论（点 3）**：**通过**。两轮用户消息均提交，且每轮都以模型回复文本正常结束（状态 `idle`、`turn/end` 落盘、无 provider 报错）；预设全程绑定 `standard`。

---

### 验收点 4：反向对照（去掉 controller 行，枚举可建会话通道 + 薄驱动复测）

**profile**：`home\profiles\e4min-nocontroller\`，与 e4min 同一 base 底、同一 registry + preset 行，**仅删除 session-controller 行**（patch 见附录）。

**命令**：

```powershell
& $node "D:\DoubaoRepo\DSHAgent\runtime\dsh\lib\bin.js" --profile e4min-nocontroller --dump-config ...
& $node "$probe\driver.mjs" inspect e4min-nocontroller "$probe\logs\inspect-nocontroller.json"
& $node "$probe\driver.mjs" controller-call e4min-nocontroller "$probe\logs\callctl-nocontroller.json" "probe-e4-x" "standard"
# 同一补丁下薄驱动复测
Remove-Item "$probe\home\sessions" -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item "$probe\home\storages" -Recurse -Force -ErrorAction SilentlyContinue
& $node "$probe\driver.mjs" drive e4min-nocontroller "$probe\logs\drive-nocontroller-fake.json" "probe-e4-s10" "standard"
& $node "$probe\driver.mjs" read  e4min-nocontroller "$probe\logs\read-crossproc-s10.json" "probe-e4-s10"
```

#### 4.1 去掉 controller 后，逐条核对可建预设会话的通道

| # | 通道 | 实测结果 / 报错原文 | 证据 |
|---|------|--------------------|------|
| 1 | controller 服务 `ctx.get("sessionController").create(...)` | 服务不存在，取到 `undefined`：`TypeError: ctx.get("sessionController") returned undefined: the dsh-api-session-controller row is not active in this profile, so no remote session/create binding is mounted.`（栈 `driver.mjs:212`） | `callctl-nocontroller.json` → `controllerCall.present: false`、`errors[0]` |
| 2 | typert 本地远程端点 `session/create`、`session/prompt` | 未注册：`localHasSessionCreate: false`、`localHasSessionPrompt: false`、`resourceKinds: []`；34 个本地端点中无任何 `session/*`（清单含 `goals/*`、`agentPresets/*`、`subagents/prompt`、`llm/*`、`commands/execute`、`pluginManager/*` 等） | `inspect-nocontroller.json` → `channels.localEndpoints` |
| 3 | `commands/execute` 斜杠命令通道 | 端点存在，但它是命令执行入口，不承担会话创建；无 `session create` 命令绑定可建预设会话。 | 同上端点清单 |
| 4 | headless one-shot runner（`dsh-headless`） | 本 profile 未挂载 headless；源码护栏在 `dsh-headless/lib/index.js:221-227`，`:223` 对跑在 agent preset 下的会话抛 `... runs under agent preset ... one-shot runner does not compose`。工厂层 `agents.create/resume` 无此判断，但 headless 通道本身不能用于预设会话。 | 源码核实（未在本进程调用） |
| 5 | 直连工厂 `agents.create` / `agents.resume`（薄驱动） | **可用**。同一 nocontroller 补丁下建成 `probe-e4-s10`，两轮 idle、跨进程冷读 `standard`。 | `drive-nocontroller-fake.json`、`read-crossproc-s10.json` |

#### 4.2 薄驱动在无 controller 补丁下仍建成预设会话（`probe-e4-s10`）

`drive-nocontroller-fake.json` 盘点：`sessionController: null`；`drive.phases`：

```text
create      header.agentPreset = standard, seq=3
round1      outcome=idle, status=idle, seq=20, assistantTexts=1, errors=[]
cold-read-1 headerAgentPreset=standard, eventCount=20
resume      header.agentPreset=standard, seq=21
round2      outcome=idle, status=idle, seq=30, assistantTexts=2, errors=[]
cold-read-2 headerAgentPreset=standard, projectionAgentPreset=standard, eventCount=30
```

跨进程冷读 `read-crossproc-s10.json`：`headerAgentPreset=standard`、`projectionAgentPreset=standard`、`eventCount=30`。

**失败点定位**：

- 失败包：`@deepseek-ai/dsh-api-session-controller`（`runtime\dsh\node_modules\@deepseek-ai\dsh-api-session-controller\lib\index.js`）。
- 该包是 controller 远程方法的唯一挂载者：构造器 `super(ctx, "sessionController", { namespace: "session" })` 注册服务并 `ctx.typert.resources.register("session", ...)`（`index.js:2952-2953`）；预设组合 `composeAgent(presetId)` 在 `:351-363`。去掉该行后上述代码整体不执行，根上下文无 `sessionController` 服务，typert 网关无 `session` 命名空间端点。
- 对照 stderr：nocontroller 只剩 spill-local 一条未激活告警，不再有 controller pending 行——pending 告警与 controller 行一一对应。

**结论**：**通过**。(i) 去掉 controller 后，除直连工厂外，不存在任何能创建预设会话的现成通道；controller 服务、`session/create`、`session/prompt` 均缺失，报错/未注册证据如上表。(ii) 同一补丁下薄驱动不经 controller 仍建成绑定 `standard` 的会话并跑完两轮 + 冷读，证明**薄驱动不依赖 controller**。本对照同时表明：「controller/typert 入口缺失」不等于「预设能力不可用」。

---

### 验收点 5：session-controller 最小注入依赖表

静态 inject 声明：`dsh-api-session-controller/lib/index.js:2917-2930`。下表「base 实测」列来自 `inspect-e4min.json` 的 `ctx.get(key)` 盘点。

#### A. 静态 inject（cordis 接线级硬依赖；缺任一 → 整行 pending，控制器不构造）

| 服务名 | 源码行号 | 提供方包 | base 实测 | 分类 | 实测依据 / 备注 |
|--------|---------|----------|-----------|------|----------------|
| `agentDefaultModel` | `:2918` | `dsh-agent-default-model`（base） | 在位 `<AgentDefaultModelConfig>` | base 已提供 | 读当前默认 provider/model；`inspect-e4min.json`。 |
| `agents` | `:2919` | `dsh-agent`（base） | 在位 `<AgentRegistry>` | base 已提供 | 工厂持有 create/resume/resolveAgent。 |
| `attachments` | `:2920` | `dsh-attachment-local`（base） | 在位 `<LocalAttachmentStore>` | base 已提供 | 附件限额与读取。 |
| `fileUploads` | `:2921` | `dsh-client-file-upload`（**web-app**，patch `dsh-web-app/cordis.patch.yml:245-246`） | **null（缺失，阻断）** | **需桩**（base 不提供；进程内最小桩可满足激活，见 5.B） | stderr 明确 pending 等待；消费点 `index.js:942`（`resolve`）、`:948`（`bindPrompt`）、`:1044`（`retirePrompt`）、构造器 `:2958`（`registerAgentResolver`）。属 web 侧附件回执能力。 |
| `fs` | `:2922` | `dsh-fs`（由 base 的 fs 沙箱链提供） | 在位 `<SandboxedFileSystem>` | base 已提供 | `/api/file` 读取与本地路径操作使用。 |
| `llm` | `:2923` | `dsh-llm`（base） | 在位 `<LlmRuntime>` | base 已提供 | provider 列表 / 调用配置解析。 |
| `remoteAccess` | `:2924` | `dsh-api-remote-access`（base） | 在位 `<RemoteAccessService>` | base 已提供 | 远程访问主体/鉴权。 |
| `sessions` | `:2925` | `dsh-session`（base） | 在位 `<SessionStore>` | base 已提供 | 会话存储/进入。 |
| `sessionProjections` | `:2926` | `dsh-session-projection`（base） | 在位 `<SessionProjectionRegistry>` | base 已提供 | 投影/边界查询。 |
| `sessionQuery` | `:2927` | `dsh-session-query-sqlite`（base） | 在位 `<SqliteSessionQueryEngine>` | base 已提供 | 历史会话检索。 |
| `typert` | `:2928` | `dsh-typert-protocol`/registry（base） | 在位 `<TypertRegistry>` | base 已提供 | 远程方法/资源注册载体。 |
| `workspaceRegistry` | `:2929` | `dsh-workspace`（**web-app**，patch `dsh-web-app/cordis.patch.yml:91-92`） | **null（缺失，阻断）** | **需桩**（base 不提供；进程内最小桩可满足激活，见 5.B） | stderr 明确 pending 等待；消费点 `:759`（`get(workspaceId)`）、`:769`（`archivedSessionIds`/`sessionIds`）、`:1102`（`list()`）、归档 gate `:2513`、`:2529`。属 web 侧工作区分组/归档能力。 |

**静态 inject 小结（硬依赖三分类）**：12 项静态 inject 中——**base 已提供 10**（`agentDefaultModel`、`agents`、`attachments`、`fs`、`llm`、`remoteAccess`、`sessions`、`sessionProjections`、`sessionQuery`、`typert`）；**需桩 2**（`fileUploads`、`workspaceRegistry`，base 不提供，但进程内最小桩可满足激活，见 5.B）；**无法桩 0**（静态接线层面没有既缺服务、又无法用进程内空壳顶替的项）。这两项在控制器内部只服务于「web 附件回执」和「工作区分组/归档」，与预设组合本身无关，但被静态 inject 粗耦合进了会话创建路径。

> **旁注（2026-11-27 整改，Q-18）**：上表 `attachments`（`dsh-attachment-local`，:301）、`fileUploads`（:302）、`workspaceRegistry`（:310）三项静态注入依赖，是 0.2.3-alpha.2 源码现状；新会话层（D13 引用式附件 + 壳内自建会话界面 + L2 会话 API）不携该注入依赖，此接线结论不迁移到新架构。

#### 5.B 打桩复测：controller 能否激活（缺口 2）

**桩件接入**：在探针 `driver.mjs` 的 `stubctl` 模式内，boot 之后经 cordis 公开服务口 `ctx.provide(name, value)`（`cordis/lib/index.js:800`；晚到 provide 会 `notify` 并 `_refresh` 依赖 fiber，`:832-845`）提供三个最小桩：

- `fileUploads`：`registerAgentResolver(resolver)` 返回 disposer；`resolve()` 返回 `undefined`；`bindPrompt()` 返回带 `commit()` 与 `[Symbol.dispose]()` 的空绑定守卫；`retirePrompt()` 空实现（`driver.mjs` `buildControllerStubs`）。
- `workspaceRegistry`：`archivedSessionIds: []`；`get()` 返回 `undefined`；`list()` 返回 `[]`；`attachSession()` 空实现。
- `connection`：`fetch.register(route)` 返回空 disposer（供 `/api/file` 子插件注册路由）。

**命令与结果（`logs/stubctl-e4min.json`，会话 `probe-e4-s9`）**：

```powershell
& $node "$probe\driver.mjs" stubctl e4min "$probe\logs\stubctl-e4min.json" "probe-e4-s9" "standard"
```

```json
"before": { "fileUploads": false, "workspaceRegistry": false, "connection": false, "sessionController": false },
"activationMs": 3299,
"controllerPresent": true,
"controllerCtor": "SessionController",
"controllerCreate": { "sessionId": "probe-e4-s9", "agentPreset": "standard" }
```

- **激活结论**：桩三件后 `ctx.get("sessionController")` 非 null，controller 构造完成（`SessionController` 实例）。经 controller `session.create` 建成 `standard` 预设会话；两次 `session.prompt` 均 `outcome: idle`、`hasAssistantMessage: true`、`hasTurnEnd: true`、`errors: []`；冷读 header/投影 `standard`（round1 seq19 / round2 seq27）。
- **卡点 / 未竟项**：
  - controller 顶层**不暴露 `resume` 远程方法**：`ctl.resume is not a function`（`TypeError`，`stubctl-resume`；`resume` 在 `agents` 子控制器 `:370`，未挂到顶层 SessionController 远程面）。故「冷恢复」这一腿未走 controller，两轮都在同一 live agent 上完成。
  - 子插件 `SessionFileReferences` 仍 inject `fileReferences`（base 未提供），属子插件独立 pending，不影响主 controller 实例构造；本次未再为其打桩。
  - 桩件是空壳：`resolve` 不返回真实附件、`workspaceRegistry` 无真实工作区、`connection` 不发 HTTP；只验证「激活与会话/预设路径不被这两项静态依赖阻断」，不代表 web 附件/工作区/文件下载功能可用。

#### B. 运行时 `ctx.get`（方法内可取空，缺失时降级或走分支）

| 服务名 | 源码行号 | 用途 | 分类 | 实测 / 依据 |
|--------|---------|------|------|------------|
| `agentPresets` | `:352`、`:471`、`:499`、`:2378`、`:2407` | 解析/挂载预设；为空时返回空白组合 | 可为空 | composeAgent 在 `:352` 取到空即不挂预设；base 实测在位 `<AgentPresetRegistry>`。 |
| `settings` | `:637` | provider API-key 预检 | 可为空（空则抛 `session/provider-credentials-unavailable`，仅影响 key 预检分支） | `hasProviderApiKey`，`:636-649`；base 实测在位 `<SettingsForms>`。 |
| `credentials` | `:638` | 同上，凭据描述 | 可为空（同上分支） | base 实测在位 `<LocalCredentialProvider>`。 |
| `sessionTitle` | `:829` | 会话标题生成 | 可为空 | 取空则跳过标题服务；base 实测在位 `<SessionTitleService>`。 |
| `sessionQuery` | `:2013` | 历史/观察会话解析（防御性再取） | 可为空（已在静态 inject，此处二次 `ctx.get`） | base 在位。 |
| `sessionProjectionCache` | `:2095`、`:3301` | 投影缓存快取快照 | 可为空（可选链 `?.`） | base 在位 `<SessionProjectionCache>`。 |
| `skills` | `:2379` | 技能注册表回退（优先取预设组内 `skills`） | 可为空 | 先 `presets?.serviceFor(live,"skills")`，回退 `ctx.get("skills")`；base 在位 `<SkillRegistry>`。 |
| `sessionPersistence` | `:3208`、`:3294` | fork/恢复前的持久化状态检查 | 可为空（可选链 `?.stat`） | base 在位 `<JsonlSessionPersistence>`。 |

#### C. 控制器内部子插件的额外 inject（web 传输耦合）

| 子插件 | 源码行号 | inject | 分类 / 依据 |
|--------|---------|--------|-------------|
| `/api/file` HTTP 路由 | `index.js:2475-2487` | `connection`、`fs`、`attachments` | **需桩（子插件级）**：`connection` 是 webserver 提供的 HTTP 连接对象，base 不提供；5.B 已用最小桩满足其 `fetch.register` 接线，真实 HTTP 传输仍需 webserver。 |
| 归档会话 gate `ArchivedSessionGate` | `index.js:2508-2517` | `agents`、`sessions`、`workspaceRegistry` | 再一次耦合 `workspaceRegistry`。 |

---

### 验收点 6：替代路径结论（自研薄驱动）

#### 6.1 源码层面：controller 之外，预设挂载落在什么 API 上

- 控制器把预设解析与挂载封在 `composeAgent(presetId)`（`dsh-api-session-controller/lib/index.js:351-363`）：返回 `{ agentPreset: resolvedId, setup: async (agentCtx, agent) => { installSelection(agentCtx, ...); await presets.mount(agentCtx, resolvedId); } }`。
- 注册表挂载：`agentPresets.mount(ctx, id)`（`dsh-agent-preset-registry/lib/index.js:686-695`）→ `retain(id)`（`:632-653`）→ `bind(ctx, generation)`（`:654-667`）。
- resume 路径把同一 `composition.setup` 透传给 `agents.resume`（controller `:399-403` 复用既有组合；薄驱动按同一 setup 再挂一次）。
- 工厂层：`agents.create(options)` / `agents.resume(options)` 只吃 `{ sessionId | resumeSessionId, meta, agentOptions, setup }`，预设绑定完全发生在 `setup` 回调内，工厂不认识预设概念（`dsh-agent/lib/index.js:453-471`）。

**结论**：绕过 controller、由自研薄驱动直接调 `agents.create` / `agents.resume` 并在 `setup` 里 `agentPresets.mount(agentCtx, id)`，接口上成立。

#### 6.2 实测：薄驱动跑通完整场景（stub provider 收口）

**驱动脚本**：`driver.mjs`（附录路径），进程内 `runProfile` 启动同一 app-boot 路径，`setup` 回调复刻 controller 的组合动作；模型步由点 3.B 的 `probe-fake` stub provider 收口。

**命令**：

```powershell
$probe = "D:\DoubaoRepo\DSHAgent\_probe\e4-sessionctl-20261127"
$node  = "D:\DoubaoRepo\tools\node-v24.11.0-win-x64\node.exe"
$env:DSH_HOME = "$probe\home"; $env:DEEPSEEK_API_KEY = ""; $env:DSH_TELEMETRY_DISABLED = "1"
Remove-Item "$probe\home\sessions" -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item "$probe\home\storages" -Recurse -Force -ErrorAction SilentlyContinue
# 场景：创建 + 两轮 + 进程内冷读 resume + 二轮；stub provider 收口
& $node "$probe\driver.mjs" drive e4min "$probe\logs\drive-fake-e4min.json" "probe-e4-s4" "standard"
# 跨进程冷读：另起一个只读进程
& $node "$probe\driver.mjs" read  e4min "$probe\logs\read-crossproc-s4.json" "probe-e4-s4"
```

**回合概览（`drive-fake-e4min.json`，两轮模型回复原始片段见点 3.C）**：

| 阶段 | 结果 |
|------|------|
| create | `header.agentPreset = standard`，seq=3 |
| round1 | `outcome/status = idle`，seq=19，`assistant/message`×1，`turn/end`，`errors: []`，412 ms |
| cold-read-1 | `headerAgentPreset = standard`，eventCount=19 |
| resume | `header.agentPreset = standard`，seq=20，`resumeMs = 31 ms` |
| round2 | `outcome/status = idle`，seq=29，`assistant/message`×2，`turn/end`，`errors: []`，168 ms |
| cold-read-2 | `headerAgentPreset = standard`，`projectionAgentPreset = standard`，eventCount=29 |
| 跨进程冷读 s4 | `headerAgentPreset = standard`，`projectionAgentPreset = standard`，eventCount=29 |

**耗时（实测，`drive-fake-e4min.json`）**：创建 `createMs = 3193 ms`；一轮 `round1 = 412 ms`；resume `resumeMs = 31 ms`；二轮 `round2 = 168 ms`。

> 首版 `drive-e4min.json`（会话 s3）是空 key 下模型步 `no API key` 降级收尾的对照记录，保留在日志目录；正式判定以 stub provider 收口的 s4 为准。

**判定**：薄驱动路径 **通过（实测跑通）**。绑定预设的会话可创建、可提交两轮消息（模型回复文本正常收口）、可在持久化后 resume（进程内）、可被另一进程冷读；续聊沿用同一 `standard` 组合（resume 后 header.agentPreset 仍为 `standard`，投影 `agentPreset=standard`）。

**薄驱动 vs controller 的差异（controller 额外做了什么，自研薄驱动少了什么）**：

| 能力 | controller | 本次薄驱动 | 说明 / 源码 |
|------|-----------|-----------|-------------|
| 预设解析 + 挂载 | `composeAgent` `:351-363` | 复刻：`resolve` + `setup` 内 `mount` | 等价。 |
| 工作区解析 / 挂接会话 | `workspaceRegistry.get` / `attachSession` `:759,776` | 无 | 薄驱动只用显式 `cwd`；无工作区分组。 |
| 空白会话复用策略 | `reusable(...)` `:769` | 无 | 薄驱动每次新建身份。 |
| 附件 / 文件回执绑定 | `fileUploads.resolve/bindPrompt/retirePrompt` `:942,948,1044` | 无 | 纯文本场景不需要。 |
| 图片准入序列化 | `serializeImageAdmission` `:795,965` | 无 | 未接图片输入。 |
| 会话命令注册 | `SessionCommandController` `:2957` | 无 | 命令斜杠能力未带。 |
| 会话级模型选择变更 + 默认落盘 | `selectForNextRequest` / `saveSelection` `:808-809` | 无（仅创建时装一次默认选择） | 运行中换模型未实现。 |
| 标题服务 | `sessionTitle` `:829` | 未主动调用（标题由循环内默认流程生成，投影可见 title） | 差异较小。 |
| 历史 / 控制 / 状态控制器、promotions | `SessionHistoryController`、`SessionControlController`、`:2963-2966` | 无 | 对外观察/暂停恢复等 RPC 能力未带。 |
| 归档会话 gate | `ArchivedSessionGate` `:2508-2517` | 无 | 无工作区归档概念。 |
| typert 远程方法/资源暴露 | 构造器 `:2952-2953` | 无（进程内直调，不走 wire） | 自研引擎若需跨进程 RPC，需另选传输。 |
| provider API-key 预检 | `hasProviderApiKey` `:636-649` | 无 | 未做前置凭据检查。 |

#### 6.3 headless one-shot 拒绝对自研引擎是否构成问题

- 拒绝点：`dsh-headless/lib/index.js:221-227`，`assertAdoptable` 在 `:223` 抛出：`session "..." runs under agent preset "...", which the one-shot runner does not compose`。
- 该护栏属于 **headless 这一个 one-shot 运行器自己的 `resolveAgent` 链路**（`:221` 起），`agents.create` / `agents.resume` 工厂层本身没有这个判断。
- 自研引擎不加载 `dsh-headless`、不走其 `resolveAgent`，**该拒绝不构成问题**。E4 的薄驱动正是绕过 headless 直接使用工厂 API，实测可 resume 绑定预设的会话。

---

## ④ session-controller 最小注入依赖表

完整三表（A 静态 inject 12 项 / B 运行时可空 8 项 / C 内部子插件 inject）含逐项行号、提供方包、base 实测值与消费点，见第 ③ 节「验收点 5」A/B/C 表。此处给汇总：

**静态 inject（cordis 硬接线，缺一则整行 pending；`index.js:2917-2930`）三分类**

| 分类 | 服务 | 实测 |
|------|------|------|
| **base 已提供（10）** | `agentDefaultModel`、`agents`、`attachments`、`fs`、`llm`、`remoteAccess`、`sessions`、`sessionProjections`、`sessionQuery`、`typert` | 在位，无需桩。 |
| **需桩（2 主 + 1 子插件）** | `fileUploads`（web-app `dsh-client-file-upload`）、`workspaceRegistry`（web-app `dsh-workspace`）；子插件 `/api/file` 另需 `connection` | base 不提供；5.B 用进程内最小桩满足接线后 controller 激活。桩为空壳，无真实 web 附件/工作区/HTTP 功能。 |
| **无法桩（0）** | — | 静态接线层面没有既缺服务、又不能用进程内空壳顶替的项。 |

**运行时 `ctx.get` 可为空（8）**：`agentPresets`、`settings`、`credentials`、`sessionTitle`、`sessionQuery`（防御性再取）、`sessionProjectionCache`、`skills`、`sessionPersistence`。

**内部子插件额外耦合**：`/api/file` 路由 inject `connection`（web HTTP 连接，base 不提供，已桩接线）；归档 gate inject `workspaceRegistry`；`SessionFileReferences` inject `fileReferences`（base 未提供，子插件独立 pending，未桩）。

---

## ⑤ 替代路径结论（汇总）

1. **session-controller 定位仍是 web 会话控制器，不宜作为无 web 引擎的会话驱动**：裸 base 下它被 `fileUploads`、`workspaceRegistry` 静态卡死整行 pending；进程内打最小桩（含子插件 `connection`）后可激活、可经 `session.create/prompt` 跑完两轮，但桩件只是空壳，其能力仍挂在 typert/`connection` 网关上，顶层不暴露 `resume`，附件回执、工作区分组、归档 gate、文件下载均未具备真实功能。
2. **预设机制可在无 web 引擎内完整可用**：注册表（`agentPresets`）、预设声明、`mount` 绑定、header 落盘、投影归约、resume 复用，全链路不依赖 controller，薄驱动实测通过。
3. **自研引擎应自带一个进程内薄驱动插件**：职责 = 解析预设 → `installModelSelection` → `setup(agentCtx, agent)` 内 `agentPresets.mount(agentCtx, id)` → 调 `agents.create` / `agents.resume`；工作区、附件回执、命令、模型切换、归档 gate、远程 RPC 等按引擎需要逐步补齐，不要整体搬运 controller。
4. **预设插件清单必须按宿主能力裁剪**：依赖 host 级服务（如 `tool-subagent` 的 `modelSelectionSettings`、`schedule`）的子行在无 web 引擎里会被注册表判 `broken` 并导致 `retain` 抛 `agent-preset/invalid`；本次标准预设裁掉了 delegation 子代理组与 schedule 行后才可挂载。

---

## ⑥ 变通之处

| # | 原路径 | 失败证据 | 换路理由 | 新路径结果 |
|---|--------|---------|---------|-----------|
| 1 | 期望 controller 在 base-only profile 直接激活，经其远程方法建会话 | stderr：`session-controller ... pending (waiting for services: fileUploads, workspaceRegistry)`；`sessionController: null` | 两个缺失服务是 web-app 专属（`dsh-client-file-upload`、`dsh-workspace`），base 不提供；补齐它们会牵出整条 web 依赖链 | 改为进程内薄驱动直调 `agents.create`/`agents.resume`（点 6），实测跑通。 |
| 2 | 直接照搬 web-app `standard.patch.yml` 全量预设声明 | 首次 inspect roster `broken`：① `plan-mode ... needs a non-empty section`；② `tool-subagent ... modelSelectionSettings requires .../model-selection-settings in the Host scope` | ① 是我裁剪时漏抄 `section` 文本导致 schema 校验失败；② 是子代理模型选择设置依赖 host 级服务，无 web 引擎拿不到 | ① 补回 `section` 原文；② 裁掉 delegation 子代理组与 `tool-schedule`；重测 roster `broken` 为空，`mount` 成功。 |
| 3 | 寻找现成进程内 fake/stub LLM provider 注入模型路由 | 发行物与源码副本按 `testkit/llm/adapter/provider/fake/stub/mock` 查包名与 `dsh-llm` 导出面、`dsh-agent-loop` 源码/tests，**无现成 fake adapter / scripted provider / stub stream**；账号 403 欠费不可用真实模型 | 无现成件可复用，按预案自写最小进程内 stub provider；不触网、不需要 key | 自写 `ProbeFakeAdapter`（继承 `LlmAdapter`），经 `ctx.llm.registerAdapter(["probe-fake"], ...)` 注册；两轮以 `assistant/message` 文本 + `turn/end` 正常收口，`errors: []`（点 3.C，会话 s4）。 |
| 7 | 打桩后首次跑 controller，`registerAdapter` 即报错 | `TypeError: adapter.providerRetryPolicy is not a function`（`dsh-llm/lib/index.js:1876`，纯对象未继承基类） | 适配器除 `providerInfo/resolveModel/stream` 外还继承基类的 `providerRetryPolicy/listModels` 等默认方法 | 桩适配器改为 `extends llmMod.LlmAdapter`，复用基类默认实现后注册通过。 |
| 8 | controller `session.prompt` 首轮被拒 | `RemoteError: prompt rejected`，内层 `reason: TypeError: Object not disposable.`（`index.js:948/956`，`bindPrompt` 返回值进入 `__addDisposableResource`） | 桩 `bindPrompt` 初版只给了 `dispose()` 方法；资源守卫要求 `[Symbol.dispose]` | 桩绑定守卫改为提供 `commit()` + `[Symbol.dispose]()`，prompt 准入通过。 |
| 9 | 经 controller 调 `resume` | `TypeError: ctl.resume is not a function`（顶层 SessionController 远程面未挂 `resume`；`resume` 在 `agents` 子控制器 `:370`） | controller 顶层只暴露 `create/prompt/selectModel/rename/list/...`，冷恢复不走顶层远程方法 | 记录为 controller 能力缺口；本探针 resume 腿仍由薄驱动 `agents.resume` 完成，未强行走 controller。 |
| 4 | 期望 resum 前直接调 `agent.dispose()` | `TypeError: agent1.dispose is not a function`（`driver.mjs:190` 类报错，首次 drive） | 工厂返回的是句柄 `{ agent, dispose }`，`dispose` 在句柄上，不在 loop machine 上（`dsh-agent-loop/lib/index.js:1796-1799`） | 改为 `handle.dispose()` 释放句柄与注册项后再 `agents.resume`，resume 成功。 |
| 5 | 冷读优先手工解压 `session.v4.jsonl.zstd` | 日志为 zstd 压缩；按任务口径优先走 DSH 自有读取 API | 避免自写 zstd 解析引入误差 | 用 `sessionQuery.observeSession` 读 header/投影，并独立核对 `session_projcache/sessions/<id>.json` 缓存文件。 |
| 6 | 本机 Temp 目录 `mkdtemp` EPERM | `spill-local ... EPERM: mkdtemp 'C:\Users\MR\AppData\Local\Temp\dsh-spill-XXXXXX'` | 已知环境噪音（hint 已注明），非产品缺陷；spill 存储未激活不影响预设绑定主路径 | 记录为环境告警；未改 Temp 策略、未绕过。 |

---

## ⑦ 对「预设是否应降级为门户层模板」既有口径的影响

**本次实验不支持把预设降级成门户层模板；口径维持「预设作为引擎内组合能力保留」，但需要补一条实现约束。**

- 既往担心：headless/sdk 通道「装得上、用不了」，预设可能只能在门户层做模板。E4 证明卡点是 **`dsh-api-session-controller` 的 web 耦合**，不是预设数据/挂载机制本身：注册表、预设声明、`mount`、header 落盘、投影归约、resume 复用在无 web 引擎内均可工作（点 6 实测）。
- 实现约束（新增）：自研引擎**不能复用 session-controller 作为会话驱动**；需在引擎侧实现薄驱动（`agents.create/resume` + setup 内 `presets.mount`），并按宿主能力维护一份可挂载的预设插件清单（剔除等待 host 服务的子行）。
- 门户层仍可承担「预设模板选择/编辑/下发」的交互职责，但预设的**运行时组合与绑定必须在引擎侧可复现**，不能只靠门户拼装。

---

## ⑧ 新暴露的问题

1. **controller 静态 inject 粗耦合 web 能力**：`fileUploads`（附件回执）、`workspaceRegistry`（工作区/归档）与会话创建被同一 `static inject` 绑定（`index.js:2917-2930`）；缺任一整行 pending，无法只挂「会话+预设」子集。
2. **注册表把 pending 也算 broken，缺少部分降级**：`diagnostic` 把 `failed` 与 `pending` 合并为 `broken`（`dsh-agent-preset-registry/lib/index.js:538-543`），`retain` 见 `broken` 即抛 `agent-preset/invalid`（`:643-649`）。一个等待 host 服务的子行会让整份预设不可挂载，不能跳过该行继续。
3. **新建会话不写 `agent-preset/selected` 事件**：`mount` 只做绑定，不追加事件；`selected` 事件由 `select()` 在显式切换时追加（`:760`）。新建路径的预设只落在 `header.agentPreset` 与投影 `values.agentPreset`。上层若只盯 `agent-preset/selected` 事件会漏判新建会话。
4. **controller 构造期即触碰 web 依赖**：`registerAgentResolver`（`:2958`）、`/api/file` 路由（`:2482`，依赖 `connection`）、归档 gate（`:2513`）。5.B 打桩后构造可完成，但对外仍挂在 typert/`connection` 网关上；桩 `connection` 只满足 `fetch.register` 接线，不构成真实 HTTP 传输。
5. **标准预设的子代理组依赖 host 级模型选择服务**：`tool-subagent` 的 `modelSelectionSettings` 需要 `dsh-tool-subagent/model-selection-settings` 在 Host 作用域提供，无 web 引擎缺失。
6. **环境噪音**：本机 Temp `mkdtemp` EPERM 使 `spill-local` 未激活；大消息溢出落盘能力在本探针不可用，需在正式环境确认 Temp 权限。
7. **controller 顶层远程面不含 `resume`**：`resume(sessionId, supplied)` 定义在 `agents` 子控制器（`:370`），顶层 `SessionController` 未把它挂成远程方法（实测 `ctl.resume is not a function`）；跨进程冷恢复不能经 controller 远程口发起。
8. **打桩激活 ≠ web 能力可用**：`fileUploads`/`workspaceRegistry`/`connection` 桩为空壳，`resolve` 不返回真实附件、`workspaceRegistry` 无真实工作区记录；`SessionFileReferences` 还 inject 未桩的 `fileReferences`（子插件独立 pending）。激活只证明静态接线可被满足，不证明附件回执/工作区/文件下载功能成立。

---

## ⑨ 未覆盖事项

- **stub provider 只覆盖纯文本单轮收口**：`probe-fake` 返回固定文本流，未验证工具调用、多轮工具循环、压缩（compaction）、图片/多模态输入、真实 token 计数与重试策略；工具链行为需后续接真实模型或更完整 scripted provider 再验。
- **controller 打桩复测未覆盖全部子能力**：仅桩 `fileUploads`/`workspaceRegistry`/`connection` 满足主控制器激活；`SessionFileReferences` 依赖的 `fileReferences` 未桩（子插件独立 pending）；controller 顶层 `resume` 不可用，冷恢复腿未走 controller；桩件为空壳，真实附件/工作区/HTTP 文件下载未验。
- **未手工解压 zstd 原始日志逐行核对**：冷读校验走 `sessionQuery.observeSession` 与投影缓存 JSON 两条 DSH 自有路径。
- **子代理 / fork / 工作流预设组未验证**：该组在本次被裁剪；`dsh-workflow-ptc`、`dsh-tool-subagent` 等在无 web 引擎的可用性未测。
- **未复测 sdk-app 通道挂 controller**：前序记录已证 sdk 路径「装得上、用不了」，本次按范围边界未重做。
- **多轮之后的预设修订 / 切换（`select`、`recompose`）未测**：本次只验创建与 resume 沿用同一组合。

---

## ⑩ 附录：探针产物清单（绝对路径）

探针根目录：`D:\DoubaoRepo\DSHAgent\_probe\e4-sessionctl-20261127\`

**脚本**

- `D:\DoubaoRepo\DSHAgent\_probe\e4-sessionctl-20261127\driver.mjs` — 进程内启动 + 盘点 / 薄驱动 / 冷读 / controller 调用 / 打桩复测探针（`inspect` / `drive` / `read` / `controller-call` / `stubctl` 五种模式；内含自写 stub LLM 适配器 `ProbeFakeAdapter` 与 controller 桩件 `buildControllerStubs`）。

**Profile 补丁（e4min：base + registry + preset-standard + session-controller）**

- `D:\DoubaoRepo\DSHAgent\_probe\e4-sessionctl-20261127\home\profiles\e4min\package.json`
- `D:\DoubaoRepo\DSHAgent\_probe\e4-sessionctl-20261127\home\profiles\e4min\cordis.yml`
- `D:\DoubaoRepo\DSHAgent\_probe\e4-sessionctl-20261127\home\profiles\e4min\cordis.patch.yml`
- `D:\DoubaoRepo\DSHAgent\_probe\e4-sessionctl-20261127\home\profiles\e4min\pnpm-workspace.yaml`

**Profile 补丁（e4min-nocontroller：base + registry + preset，无 controller）**

- `D:\DoubaoRepo\DSHAgent\_probe\e4-sessionctl-20261127\home\profiles\e4min-nocontroller\package.json`
- `D:\DoubaoRepo\DSHAgent\_probe\e4-sessionctl-20261127\home\profiles\e4min-nocontroller\cordis.yml`
- `D:\DoubaoRepo\DSHAgent\_probe\e4-sessionctl-20261127\home\profiles\e4min-nocontroller\cordis.patch.yml`
- `D:\DoubaoRepo\DSHAgent\_probe\e4-sessionctl-20261127\home\profiles\e4min-nocontroller\pnpm-workspace.yaml`

**转储与盘点日志**

- `...\logs\dump-e4min-config.txt` — e4min `--dump-config` 全量树（15735B）。
- `...\logs\dump-e4min-names.txt` — 去重插件名清单（104 个）。
- `...\logs\dump-e4min-stderr.txt` — 0B，无告警。
- `...\logs\dump-nocontroller-config.txt` — 对照 profile 全量树（13030B）。
- `...\logs\dump-nocontroller-stderr.txt` — 0B。
- `...\logs\inspect-e4min.json` / `inspect-e4min-stderr.txt` — e4min 服务盘点 + controller pending 告警。
- `...\logs\inspect-nocontroller.json` / `inspect-nocontroller-stderr.txt` — 对照盘点（含 `channels` 端点/资源枚举）。
- `...\logs\callctl-e4min.json` / `callctl-e4min-stderr.txt` — e4min 内 controller 调用失败记录。
- `...\logs\callctl-nocontroller.json` / `callctl-nocontroller-stderr.txt` — 对照 controller 调用失败记录（TypeError 原文）。
- `...\logs\drive-e4min.json` / `drive-e4min-stderr.txt` — 首版薄驱动场景（空 key，模型步降级收尾，留作对照）。
- `...\logs\drive-fake-e4min.json` / `drive-fake-e4min-stderr.txt` — **点 3**：薄驱动 + stub provider 两轮正常收口（会话 `probe-e4-s4`）。
- `...\logs\read-crossproc-s4.json` / `read-crossproc-s4-stderr.txt` — s4 跨进程冷读。
- `...\logs\stubctl-e4min.json` / `stubctl-e4min-stderr.txt` — **点 5.B**：打桩后 controller 激活 + `session.create`/两轮 `prompt`（会话 `probe-e4-s9`）。
- `...\logs\drive-nocontroller-fake.json` / `drive-nocontroller-fake-stderr.txt` — **点 4**：nocontroller 补丁下薄驱动建成预设会话（会话 `probe-e4-s10`）。
- `...\logs\read-crossproc-s10.json` / `read-crossproc-s10-stderr.txt` — s10 跨进程冷读。
- `...\logs\read-crossproc-s3.json` / `read-crossproc-s3-stderr.txt` — 首版跨进程冷读（降级对照）。

**落盘会话与投影**

- `...\home\sessions\--D-DoubaoRepo-DSH~4EA7~54C1~5316~91CD~6784-_probe-home-work--\probe-e4-s10\session.v4.jsonl.zstd`（21582B，现存唯一落盘会话；s4/s9 的会话文件在后续清场时被移除，其回合/回复证据保留在对应 JSON 报告内）
- `...\home\storages\session_projcache\sessions\probe-e4-s10.json`（投影缓存，`values.agentPreset = "standard"`）
