# 附加核实：dsh-sdk-app（JSON-RPC stdio）能否驱动带 agent preset 的会话（2026-11-27）

> 本记录是 DSH Agent的**附加独立核实项**，结论单独成节，**不并入 E1'–E3 判定**。
> 核实范围仅限本机 Windows 11 + 便携 Node v24.11.0；未触碰内网、测试 VM（192.168.66.10）与生产环境；未修改 `runtime\dsh` 本体，未修改 `研究记录-20261126\工作清单.md`。
> 核实对象：发行物 `runtime\dsh`（0.2.1-rc.3）内的 `@deepseek-ai/dsh-sdk-app` 及其 stdio JSON-RPC 服务端 `@deepseek-ai/dsh-sdk-jsonrpc-server`。

## 回执摘要

- **一句话结论：不能。** 在 0.2.1-rc.3 发行物内，`dsh-sdk-app`（sdk profile）**无法驱动带 agent preset 的会话**：协议握手与会话创建通道都不携带 preset/bundle 选择参数，组合层也未挂载预设注册表；实测带 `agentPreset` 额外参数建会话时，参数被静默忽略，落库会话无任何 agent preset 标记。
- **关键证据：**
  1. SDK 服务端方法表无 preset 通道：`dsh-sdk-jsonrpc-server\lib\index.js:275-301`，`handleRequest` 仅分发 `initialize / session/prompt / session/resume / session/wait / session/working-directory/get|set / shutdown`；全文件检索 `preset|bundle|profile` 仅命中一条注释（`index.js:348`），无预设字段。
  2. 会话创建不透传 preset：`dsh-sdk-jsonrpc-server\lib\index.js:320-340`，`createSession` 的 `agentOptions` 只含 `provider/model/reasoningEffort/maxTokens`（:321-326），`meta` 仅写 `cwd`（:333），**没有 setup 回调、没有 `meta.agentPreset`**；对照 Web/API 路径 `dsh-api-session-controller\lib\index.js:351-363`，预设绑定必须在 setup 回调里调用 `presets.mount(agentCtx, resolvedId)`（:361）并回写 `agentPreset`（:358）。
  3. sdk 组合树未挂预设注册表：`--dump-default-config --profile sdk` 转储树只有 `sdk-app-startup`、`sdk-jsonrpc-server` 两行（探针目录 `sdk-profile-tree.txt:368-374`）；注册表 `agent-preset-registry` 仅由 `dsh-web-app\cordis.patch.yml:591-594` 挂载，headless、sdk 两棵组合树均无。
  4. 实测取证：`raw-jsonrpc.txt` 第 3–7 行，建会话请求带 `agentPreset:"standard"` 仍被受理成功（返回 cwd），预设参数被忽略；第 8–11 行，`agentPresets/list`、`session/create` 两个预设相关方法均返回 `-32603 unknown DeepSeek Harness SDK runtime method`。
- **记录文件绝对路径：** `D:\DoubaoRepo\DSHAgent\研究记录-20261126\附加-预设会话驱动-sdk-app-验证记录.md`

---

## 一、被测环境与边界

| 项 | 值 / 说明 |
|---|---|
| 项目根 | `D:\DoubaoRepo\DSHAgent` |
| dsh 发行物 | `D:\DoubaoRepo\DSHAgent\runtime\dsh`，版本 0.2.1-rc.3（`runtime\dsh\package.json`） |
| 便携 Node（DSH 要求 node>=24<25） | `D:\DoubaoRepo\tools\node-v24.11.0-win-x64\node.exe`，实测 `v24.11.0`；系统 `node` 为 v22.23.2，**不得**用于跑 DSH 代码 |
| 探针工作目录 | `D:\DoubaoRepo\DSHAgent\_probe\e4-sdk-preset-20261127\`（脚本、原始日志、转储树均在此） |
| 探针隔离 HOME | `DSH_HOME=<探针目录>\home`，不污染用户默认 `~/.dsh`；`DEEPSEEK_API_KEY` 置空，`DSH_TELEMETRY_DISABLED=1` |
| 未做事项 | 未发起真实模型调用（按任务许可，停在会话组装/受理阶段取证）；未改 runtime 本体；未碰内网/VM/生产 |

## 二、源码核实：协议、装配路径与 preset 能力边界

### 2.1 sdk-app 入口与启动方式

- `@deepseek-ai/dsh-sdk-app` 本体只是一个**启动提供方**插件，不含传输层：`dsh-sdk-app\lib\index.js:36-43` 的 `apply(ctx, config)` 解析命令行，成功后 `ctx.provide(SDK_APP_STARTUP_SERVICE, { accepted: true })`（:40），并把 stdin EOF 接到启动器的有界关闭流程（:39）。
- 真正的 stdio 传输在 `@deepseek-ai/dsh-sdk-jsonrpc-server`：其 `apply`（`dsh-sdk-jsonrpc-server\lib\index.js:366-403`）以 `process.stdin / process.stdout` 构造 `JsonRpcLineTransport`（:370-377），挂 `jsonrpc.serve` 副作用启动传输（:396-402）。
- 帧格式：**换行分隔的 JSON-RPC 2.0**。带 `id`+`method` 为请求，仅 `id` 为响应，仅 `method` 为通知；畸形行忽略，handler 失败回 `-32603`，无 handler 回 `-32601`（`dsh-sdk-protocol\lib\index.js:5-8, 196-212, 224-233`）。
- 启动装配：CLI `bin.js --profile sdk` 经 app-boot 按 profile 模板拼 bundle。模板定义见 `dsh-app-boot\lib\index.js:551-556`：

  ```js
  // dsh-app-boot/lib/index.js:552-556
  acp:         { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-acp-app"] },
  web:         { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"] },
  headless:    { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless"] },
  sdk:         { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-sdk-app"] },
  "sdk-minimal": { bundles: ["@deepseek-ai/dsh-sdk-minimal"] }
  ```

  即 **sdk 与 headless 都走 app-boot 的 base 完整组合路径，差异只在 base 之上的模式 bundle**；二者都不是 web/host 那条带 HTTP、注册表与 UI 的装配。

### 2.2 JSON-RPC 方法与握手流程（以服务端源码为准）

服务端请求分发表（`dsh-sdk-jsonrpc-server\lib\index.js:275-301`）：

| 方法 | 方向 | 关键参数（源码读取项） | 会话作用 |
|---|---|---|---|
| `initialize` | client→server | `cwd`(:123)、`provider`(:124)、`model`(:125)、`reasoningEffort`(:126)、`maxTokens`(:135) | 握手；解析模型路由，记录 cwd/provider/model；**无 preset/bundle/profile 参数** |
| `session/prompt` | client→server | `sessionId`、`contentBlocks`(:157-163) | 取/建会话后投递用户消息 |
| `session/resume` | client→server | `sessionId`(:176) | 恢复已持久化会话；resume 选项仅 `resumeSessionId`+`agentOptions`（:328-330） |
| `session/wait` | client→server | `sessionId`(:190) | 等待存活 Agent 及子体空闲 |
| `session/working-directory/get` | client→server | `sessionId`(:291) | 取会话目录；内部经 `getOrCreateSession` 建会话 |
| `session/working-directory/set` | client→server | `sessionId`、`path`(:293-296) | 改会话目录 |
| `shutdown` | client→server | — |  dispose 全部 Agent 与订阅后退出 0（:239-267, 380-395） |

服务端→客户端通知：`session.event`(:75)、`session.status`(:86)、`subagent.started`(:98)、`subagent.finished`(:108)。

握手时序：client 发 `initialize` → 服务端先 `await ctx.get("loader")?.await()`（:389）再处理请求 → 校验/解析 provider、model（:127-136）→ 返回 `{ serverInfo: { name: "deepseek-harness-sdk-runtime", version: "0.0.1" } }`（:143-146）。

### 2.3 preset 在代码库里的真实绑定路径（对照基准）

预设（agent preset）= 注册表 `agentPresets` 里登记的一组子插件组合；会话级绑定发生在 Agent **未发布前的 setup 回调**里：

1. API/Host 路径创建会话前由 `composeAgent(presetId)` 解析预设：`dsh-api-session-controller\lib\index.js:351-363`

   ```js
   // dsh-api-session-controller/lib/index.js:351-363
   async composeAgent(presetId) {
       const presets = this.ctx.get("agentPresets");
       if (presets === void 0) return { setup: (_agentCtx, agent) => { this.installSelection(agent); } };
       const resolvedId = (await presets.resolve(presetId)).id;
       return {
           agentPreset: resolvedId,
           setup: async (agentCtx, agent) => {
               this.installSelection(agent);
               await presets.mount(agentCtx, resolvedId);
           }
       };
   }
   ```

   - `presets.mount(ctx, id)` 在 `dsh-agent-preset-registry\lib\index.js:686-695`：`retain(id)` 保留修订代次 → `bind(ctx, generation)` 把 Agent 作用域挂到该组合（:654-667）；绑定后向会话日志追加 `agent-preset/selected` 事件（:760）。
   - resume 路径同样把 `composition.setup` 透传给 `agents.resume`（`dsh-api-session-controller\lib\index.js:399-403`）。

2. 注册表服务 `agentPresets` 由哪棵组合树挂载：**仅 web-app**。
   - `dsh-web-app\cordis.patch.yml:590-594`：

     ```yaml
     - insert:
         - id: agent-preset-registry
           name: '@deepseek-ai/dsh-agent-preset-registry'
           config:
             default: standard
     ```

   - 预设声明（`dsh-agent-preset` 插件行）在 web-app 的 `presets/*.yml` 分层补丁中；`dsh-base`、`dsh-headless`、`dsh-sdk-app` 三处补丁均未挂注册表，也未声明预设。

### 2.4 headless one-shot 的拒绝条件定位（对照已知问题）

文件：`dsh-headless\lib\index.js`。拒绝集中在 `assertAdoptable`（:221-227）：

```js
// dsh-headless/lib/index.js:209-227
function currentPreset(header, events, sessionId) {
	let preset = header.agentPreset;
	for (const event of events) {
		if (event.type !== "agent-preset/selected") continue;
		const selected = event.data?.agentPreset;
		if (typeof selected !== "string" || selected === "") throw new Error(`session "${sessionId}" records a malformed agent-preset/selected event and cannot be adopted`);
		preset = selected;
	}
	return preset;
}
/** Reject a Session the one-shot runner must not adopt. */
function assertAdoptable(header, events, sessionId, cwd) {
	const preset = currentPreset(header, events, sessionId);
	if (preset !== void 0) throw new Error(`session "${sessionId}" runs under agent preset "${preset}", which the one-shot runner does not compose`);
	if (header.origin === "subagent" || header.parentSession !== void 0) throw new Error(`session "${sessionId}" is a subagent or forked session and cannot be driven directly`);
	if (header.cwd === void 0) throw new Error(`session "${sessionId}" recorded no working directory, so it cannot be adopted`);
	if (header.cwd !== cwd) throw new Error(`session "${sessionId}" was recorded in "${header.cwd}", not "${cwd}"`);
}
```

- **:223** 拦的是：会话创建头 `header.agentPreset` 非空，或日志中存在 `agent-preset/selected` 事件的**预设会话**——one-shot 运行器不组装该组合。
- 同函数还拦：subagent/fork 派生会话（:224）、无 cwd 记录（:225）、cwd 不一致（:226）。
- 触发点：`resolveAgent` 采用持久会话前的三处校验（:247、:258、:264）；新建会话在跑完一轮后也补一次校验（:324）。新建无 `--session-id` 的会话由 `agents.create` 直建（:317-322），headless 自身也不传任何 preset setup。
- 性质判定：这是 **headless 采用/恢复既有会话路径上的门槛**；它与 SDK 通道的缺口是两道独立门槛——SDK 侧连"选择预设"的入参和绑定动作都不存在。

### 2.5 sdk 侧不支持预设会话的三处缺口（源码层）

1. **协议层无字段**：`initialize` 与各会话方法的参数 schema 里没有 preset / presetBundle / profile 选择项；服务端方法表也没有 `agentPresets/*` 类枚举/选择方法（对照注册表对外暴露的 typert 方法是 `agentPresets/list|read|select`，见 `dsh-agent-preset-registry\lib\typert.host.js:41,57,90`，这些挂在 Host 网关上，不在 SDK JSON-RPC 表内）。
2. **创建路径无绑定动作**：`createSession`（`dsh-sdk-jsonrpc-server\lib\index.js:320-340`）既不回写 `meta.agentPreset`，也不提供/调用 preset-mounting 的 setup 回调；`agents.create` 收到的选项只有身份、`meta.cwd`、`agentOptions`。resume 路径同样不透传 setup（:328-330）。
3. **组合层无注册表**：sdk bundle 补丁（`dsh-sdk-app\cordis.patch.yml:11-21`）只插启动提供方与 JSON-RPC server；base 不挂 `agentPresets` 服务，运行时即便收到 preset 标识也无处解析、无处挂载。

## 三、实测：起 sdk-app，握手 → 建会话 → 取证

### 3.1 执行命令（可复现）

探针脚本：`D:\DoubaoRepo\DSHAgent\_probe\e4-sdk-preset-20261127\probe-client.mjs`（ESM，spawn 子进程跑 dsh CLI，按换行 JSON-RPC 收发，全量帧落 `raw-jsonrpc.txt`，stderr 落 `raw-stderr.txt`）。

```powershell
# 0) 前置：便携 Node 版本核对（必须 v24.x，不能用系统 v22）
$probe = "D:\DoubaoRepo\DSHAgent\_probe\e4-sdk-preset-20261127"
$node  = "D:\DoubaoRepo\tools\node-v24.11.0-win-x64\node.exe"
& $node -v    # v24.11.0

# 1) sdk profile 帮助（启动提供方解析自检，不占 stdin/stdout）
$env:DSH_HOME = "$probe\home"
& $node "D:\DoubaoRepo\DSHAgent\runtime\dsh\lib\bin.js" --profile sdk --help

# 2) 转储三棵默认组合树，比对预设注册表行
& $node "D:\DoubaoRepo\DSHAgent\runtime\dsh\lib\bin.js" --profile sdk      --dump-default-config | Out-File -Encoding utf8 "$probe\sdk-profile-tree.txt"
& $node "D:\DoubaoRepo\DSHAgent\runtime\dsh\lib\bin.js" --profile web      --dump-default-config | Out-File -Encoding utf8 "$probe\web-profile-tree.txt"
& $node "D:\DoubaoRepo\DSHAgent\runtime\dsh\lib\bin.js" --profile headless  --dump-default-config | Out-File -Encoding utf8 "$probe\headless-profile-tree.txt"

# 3) 跑 stdio 探针：initialize → 带预设参数建会话 → 探测预设方法 → shutdown
& $node "$probe\probe-client.mjs"
```

### 3.2 原始输出

**来源：`runtime\dsh\lib\bin.js --profile sdk --help`**（启动提供方正常解析，未占用传输流）：

```text
Usage: dsh --profile sdk [options]

Serve DeepSeek Harness SDK clients over stdio JSON-RPC.

Options:
  -h, --help  show this help

Example:
  dsh --profile sdk     serve one SDK runtime until its client disconnects
```

**来源：组合树转储比对**（`sdk-profile-tree.txt` / `web-profile-tree.txt` / `headless-profile-tree.txt`）：

```text
# sdk-profile-tree.txt（# == @deepseek-ai/dsh-sdk-app 段）
# == @deepseek-ai/dsh-sdk-app
- id: sdk-app-startup
  name: '@deepseek-ai/dsh-sdk-app'
  config:
    profile: sdk
- id: sdk-jsonrpc-server
  name: '@deepseek-ai/dsh-sdk-jsonrpc-server'
  inject:
    - sdkAppStartup
    - loader

# web-profile-tree.txt（注册表 + standard 预设声明；sdk/headless 两树均无对应行）
- id: agent-preset-registry
  name: '@deepseek-ai/dsh-agent-preset-registry'
  config:
    default: standard
- id: preset-standard
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: standard
    order: 1
```

`sdk-profile-tree.txt` 与 `headless-profile-tree.txt` 全文检索 `preset`，仅命中 `dsh-permission-presets`（沙箱权限预设，与 agent preset 无关），无 `agent-preset-registry`、无 `dsh-agent-preset` 声明行。

**来源：探针全量帧 `raw-jsonrpc.txt`**（`>>` client→server，`<<` server→client）：

```text
>> {"jsonrpc":"2.0","id":"probe_1","method":"initialize","params":{"cwd":"D:\\DoubaoRepo\\DSH Agent\\_probe\\e4-sdk-preset-20261127","provider":"deepseek-official","model":"deepseek-flash"}}
<< {"jsonrpc":"2.0","id":"probe_1","result":{"serverInfo":{"name":"deepseek-harness-sdk-runtime","version":"0.0.1"}}}

>> {"jsonrpc":"2.0","id":"probe_2","method":"session/working-directory/get","params":{"sessionId":"probe-e4-s1","agentPreset":"standard","bundle":"standard"}}
<< {"jsonrpc":"2.0","method":"session.event","params":{"sessionId":"probe-e4-s1","event":{"type":"permission/preset","seq":0,"time":1795715724687,"data":{"preset":"workspace-write"}}}}
<< {"jsonrpc":"2.0","method":"session.event","params":{"sessionId":"probe-e4-s1","event":{"type":"sandbox/mode","seq":1,"time":1795715724688,"data":{"mode":"workspace-write"}}}}
<< {"jsonrpc":"2.0","method":"session.event","params":{"sessionId":"probe-e4-s1","event":{"type":"approval/policy","seq":2,"time":1795715724689,"data":{"policy":"ask"}}}}
<< {"jsonrpc":"2.0","id":"probe_2","result":{"cwd":"D:\\DoubaoRepo\\DSH Agent\\_probe\\e4-sdk-preset-20261127"}}

>> {"jsonrpc":"2.0","id":"probe_3","method":"agentPresets/list","params":{}}
<< {"jsonrpc":"2.0","id":"probe_3","error":{"code":-32603,"message":"unknown DeepSeek Harness SDK runtime method: agentPresets/list"}}

>> {"jsonrpc":"2.0","id":"probe_4","method":"session/create","params":{"sessionId":"probe-e4-s2","agentPreset":"standard"}}
<< {"jsonrpc":"2.0","id":"probe_4","error":{"code":-32603,"message":"unknown DeepSeek Harness SDK runtime method: session/create"}}

>> {"jsonrpc":"2.0","id":"probe_5","method":"session/resume","params":{"sessionId":"probe-e4-presumed"}}
<< {"jsonrpc":"2.0","id":"probe_5","error":{"code":-32603,"message":"session \"probe-e4-presumed\" not found"}}

>> {"jsonrpc":"2.0","id":"probe_6","method":"shutdown","params":{}}
<< {"jsonrpc":"2.0","id":"probe_6","result":{}}
```

**来源：持久化会话投影缓存**（`home\storages\session_projcache\sessions\probe-e4-s1.json`）：投影 `rows` 含 title、sandboxMode、permissions、workingDirectory、subagent 等，**无 `agentPreset` 行**；其中 `permissions.preset = "workspace-write"` 是沙箱权限预设，非 agent preset。会话日志本体为 zstd 压缩（`session.v4.jsonl.zstd`），未解压；投影缓存与帧事件两侧均未见 `agent-preset/selected` 事件。

**来源：`raw-stderr.txt`**（非阻断噪音，与 preset 判定无关）：

```text
dsh: warning: 1 entry did not activate
spill-local (@deepseek-ai/dsh-spill-local): Error: EPERM: operation not permitted, mkdtemp 'C:\Users\MR\AppData\Local\Temp\dsh-spill-XXXXXX'
```

该告警为本机临时目录权限导致 spill 存储未激活，不影响握手、建会话与方法分发结论。

### 3.3 实测小结

| 取证点 | 结果 |
|---|---|
| sdk-app 能否被便携 Node 拉起、完成 stdio 握手 | 能：`initialize` 正常返回 `serverInfo` |
| 建会话请求携带 `agentPreset` / `bundle` 额外参数 | 会话被受理成功，但额外参数被静默忽略；落库会话无 agent preset 标记 |
| SDK 通道是否提供预设枚举/选择方法 | 不提供：`agentPresets/list`、`session/create` 均为 `-32603` 未知方法 |
| sdk 组合树是否挂载预设注册表/预设声明 | 未挂载；对照 web 树有 `agent-preset-registry` 与 `preset-standard` |
| 进程退出 | `shutdown` 返回 `{}`，子进程退出码 0 |

## 四、结论与差距分析

### 4.1 结论

**当前 0.2.1-rc.3 的 `dsh-sdk-app`（sdk profile）不能驱动带 agent preset 的会话。** 这不是"某个 preset 装不上"的局部故障，而是 SDK 通道在协议、创建路径、组合层三层都没有预设接入点：

- 协议：`initialize` 与会话方法无 preset/bundle 入参，无预设枚举/选择方法；
- 创建：`agents.create/resume` 不透传 preset 标识与 mount setup，会话头不记录 `agentPreset`，日志不产生 `agent-preset/selected`；
- 组合：sdk（及 headless）树未挂 `agentPresets` 注册表，运行时没有可解析、可挂载的预设 roster。

因此，若集群/桌面侧把 headless 或 sdk-app 当引擎，Agent 预设类插件在这两条通道上均"装得上、用不了"：headless 在采用既有预设会话时被 `assertAdoptable` 硬拒（`dsh-headless\lib\index.js:223`）；sdk-app 则从一开始就拿不到、也绑不上预设。

### 4.2 与 E1'–E3 的关系

本项为附加核实，**不并入 E1'–E3 判定**；仅作为"引擎通道对 Agent 预设支持度"的独立证据留存。

### 4.3 若后续要让 SDK 通道支持预设，需要补齐的方向（仅列缺口，不展开设计）

1. 协议：在 `initialize` 或会话创建类方法中增加预设标识入参（或新增 `agentPresets/list`、`agentPresets/select` 类方法）；
2. 服务端：`createSession`/resume 透传 `meta.agentPreset` 与 preset-mounting setup，在 Agent 发布前调用 `presets.mount(agentCtx, id)`；
3. 组合：sdk（及相应引擎 profile）补丁中挂载 `agent-preset-registry` 并载入预设声明；
4. 兼容：若引擎要恢复既有预设会话，需补齐与 web 路径一致的预设组装能力，否则会复现 headless :223 同类拒绝。

### 4.4 未覆盖事项

- 未发起真实模型请求，未验证预设组装后的首轮模型对话（按任务许可停在组装/受理阶段）；
- 未测试通过 `--patch` 外挂注册表到 sdk 树的极端情形：即便外挂注册表，SDK 服务端仍无 per-session 选择入参与 mount 调用，预设仍不会落到具体会话；
- 未核验 `sdk-minimal` profile（其为独立裁剪树，不叠 base）；如需纳入矩阵可另开一项核实。

## 附录：探针产物清单（`D:\DoubaoRepo\DSHAgent\_probe\e4-sdk-preset-20261127\`）

| 文件 | 内容 |
|---|---|
| `probe-client.mjs` | stdio JSON-RPC 探针脚本（可复现） |
| `raw-jsonrpc.txt` | 全量请求/响应/通知帧原始记录 |
| `raw-stderr.txt` | 子进程 stderr 原始记录（含 spill-local EPERM 告警） |
| `summary.json` | 探针步骤结构化摘要 |
| `sdk-profile-tree.txt` / `web-profile-tree.txt` / `headless-profile-tree.txt` | 三 profile 默认组合树转储 |
| `home\` | 探针隔离 DSH_HOME（会话投影缓存、profile 初始化骨架） |
