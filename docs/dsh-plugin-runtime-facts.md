# DSH 记忆与反思单插件 · 运行时事实基线（0.2.1-rc.3）

> 本文只做事实核查与证据采集，不包含生产插件代码、不改动既有设计文档与部署。
> 所有结论按三档标注：
> - **【已实测】**：测试 VM `192.168.66.10` 上 `docker run --rm` 临时容器真实跑通，证据见 `_probe/plugin/dsh-facts/`；
> - **【源码依据】**：镜像内 `/usr/local/lib/node_modules/@deepseek-ai/dsh/...` 提取源码，行号可复核；本地镜像副本在 `_probe/plugin/dsh-facts/src/`；
> - **【推断待验证】**：证据不足，附验证命令；未跑通前不得当作事实引用。

## 0. 基线信息

| 项 | 值 | 证据 |
|---|---|---|
| DSH 版本 | `0.2.1-rc.3`（`dsh --version`） | `_probe/plugin/dsh-facts/dsh_version.stdout.txt` |
| Node | `v24.22.1`；pnpm `12.15.0`；npm 随容器 | `04_container_layout.stdout.txt` |
| 镜像 | `192.168.66.10:30002/myapps/deepseek-harness:devtools-min-0.2.1-rc.3` | `01_env_check.summary.json` |
| 容器身份 | `uid=0(root)`，`HOME=/root`，`DSH_HOME` 未设置时默认 `~/.dsh` | `04_container_layout.stdout.txt:3-5` |
| 测试 Profile | `headless`（首次 `dsh plugin` 时从模板初始化） | `05_plugin_add.stdout.txt:3` |
| 探针包 | `mem-reflect-probe 0.1.0`（ESM，零运行时依赖），源码 `_probe/plugin/dsh-facts/probe-pkg/` | `home-snapshot/profile-manifest.json` |
| 核查日期 | 2026-11-22 | — |

**未触碰边界**：未连接 `192.168.11.x` 生产网；未改动 VM 上既有 Deployment/Pod/PVC/命名空间；仅使用 `/home/raticat/dsh-facts` 自建目录与 `docker run --rm`；未修改 `D:\DoubaoRepo\DSH产品化\dsh-api` 源码；未在仓库新增插件成品或改 `config/*.yaml`。

## 1. 结论速览

| 编号 | 一句话结论 | 档位 |
|---|---|---|
| Q1 | 插件包靠 package.json 的 `dsh.bundle.patch` 声明补丁层；`dsh plugin --profile <p> add <spec>` 经 pnpm 装入 `$DSH_HOME/profiles/<p>/node_modules`，Bundle 清单写在该 profile 的 `package.json -> dsh.profile.bundles` | 已实测 + 源码依据 |
| Q2 | 插件导出 `name/inject/Config/apply(ctx, config)`；一个包内可分别注册 `agent/pre-step` 与 `agent/turn-stopping`，用 config 布尔各自控制是否注册 | 已实测 + 源码依据 |
| Q3 | 推理前钩子是 `agent/pre-step`（waterfall），payload `{agent, messages, turn, step, signal}`，无 query/history/sessionId/scope/budget 字段；支持 async；无内置超时；抛异常阻断当前 turn | 已实测 + 源码依据 |
| Q4 | 模型可见上下文三条路由：pre-step 返回消息、`agent.inject()` 入收件箱、systemPrompt 分段/投影；pre-step 注入消息 admitted 后以 `user/message` append 落盘，原文不改写 | 已实测 + 源码依据 |
| Q5 | 轮次结束钩子是 `agent/turn-stopping`（serial，await）；无独立"任务结束"事件；完整历史走 `agent.session.deriveMessages()`，最终回答/usage 在末尾 assistant/message；`agent/assistant-stream` 为不等待的 emit | 已实测 + 源码依据 |
| Q6 | headless 下钩子真实触发；**每次调用一个进程**，插件实例不跨进程复用，进程退出后全部内存态丢失；历史只能从磁盘会话恢复 | 已实测 + 源码依据 |
| Q7 | 配置只来自各层 patch 行的 `config:`；不自动加载插件自带 YAML；YAML 标量不做 `${ENV}` 插值，环境变量只能在 `!!js` 表达式里读 `process.env.X`；schema 校验失败对必需插件是启动致命错误 | 已实测 + 源码依据 |
| Q8 | headless 中 hmr 被禁用（`disabled: true, root: []`）；patch/代码改动必须重启进程；包内侧车数据文件可在钩子内每轮重读，下一次进程调用即生效 | 已实测 + 源码依据 |
| Q9 | 插件内调模型走 `ctx.llm`：`prepareCall({provider,model,maxTokens,temperature?,stop?}, signal)` 得 `{config, stream(options)}`；无 key 在请求时抛 `MISSING_CREDENTIAL`；headless 下 llm 服务可用，可注册自定义 adapter | 已实测 + 源码依据 |
| Q10 | 会话生命周期事件 `agent/created`（serial，含 source）/`agent/disposed`（emit）/`agent/status`；暖池跨会话复用的切换行为本轮未在长驻 Profile 实测 | 源码依据 + 待验证 |
| Q11 | 基线冷启动：activate 671–1003ms、pre-step 918–1300ms；已记录整进程 1.376–1.581s（5 轮）；activate 内同步阻塞 1s 按 1:1 叠加到启动链路；activate 内网络 I/O 耗时未测 | 已实测（同步阻塞）+ 部分待验证 |
| Q12 | 不接真实模型的可行 e2e 手段：插件内注册 fake adapter，把 `options.messages/system/tools/route` 落盘快照，返回 canned 流式帧；配合 `--json` 事件流与会话 jsonl 双向核对 | 已实测 |

---

## 2. 逐题核查

### Q1 包形态：package.json 契约、安装落点、加载清单

#### 2.1.1 最小 package.json 契约

| 项 | 取值 | 档位 / 证据 |
|---|---|---|
| 模块类型 | `"type": "module"`（实测 ESM 可加载；CJS 未测，见待验证 V6） | 【已实测】`probe-pkg/package.json`；【源码依据】`cordis-plugin-loader/lib/index.js:214-223`（动态 `import()`） |
| 入口 | `"main": "./index.js"`，`exports` 暴露 `.` 与补丁文件路径 | 【已实测】`probe-pkg/package.json` |
| Bundle 声明 | `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`；`patch` 可为单文件字符串或字符串数组 | 【源码依据】`dsh-app-boot/lib/index.js:493,517-520`；【已实测】装入后进入 bundles 清单 |
| 补丁文件结构 | YAML 顶层数组；新插件行用 `- insert: [ {id, name, config} ]`；非 insert 行必须有 `id`，按 `id` 匹配，`name` 仅作校验 | 【源码依据】`dsh-app-boot/lib/index.js:91-104`；【已实测】`probe-pkg/cordis.patch.yml` |
| 兼容性闸门 | 可选 `engines.dsh` / `peerDependencies`；不声明则不触发版本闸门 | 【源码依据】`dsh-plugin-manager/lib/types/operations.js:355-372` |

实测探针包清单（`_probe/plugin/dsh-facts/probe-pkg/package.json`，原样摘录）：

```json
{
  "name": "mem-reflect-probe",
  "version": "0.1.0",
  "type": "module",
  "main": "./index.js",
  "exports": {
    ".": "./index.js",
    "./cordis.patch.yml": "./cordis.patch.yml",
    "./package.json": "./package.json"
  },
  "files": ["index.js", "cordis.patch.yml", "prompt.txt"],
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } }
}
```

补丁行结构（`probe-pkg/cordis.patch.yml`，顶层数组 + `- insert:` 列表）：

```yaml
- insert:
    - id: mem-reflect-probe
      name: mem-reflect-probe
      config:
        prestepEnabled: true
        reflectEnabled: true
```

#### 2.1.2 安装命令与落点

| 项 | 取值 | 档位 / 证据 |
|---|---|---|
| 命令 | `dsh plugin --profile <p> add <pkg \| tgz \| path>`；`install`/`i` 同为安装子命令；其余参数原样转发 profile 目录内的 pnpm | 【源码依据】`operations.js:153,299-301,380`；【已实测】`dsh_plugin_help.stdout.txt:3-10` |
| Profile 目录 | `$DSH_HOME/profiles/<p>/`；`DSH_HOME` 缺省为 `~/.dsh` | 【源码依据】`dsh-app-boot/lib/index.js:488-503`；`dsh-home-paths/lib/index.js` |
| 目录内容 | `package.json`（profile 清单 + 依赖）、`cordis.patch.yml`（用户补丁层）、`pnpm-workspace.yaml`、`node_modules/` | 【已实测】`05_profile_layout.stdout.txt:3-14` |
| 包实体 | `profiles/<p>/node_modules/<name>/`（pnpm 虚拟 store 硬链） | 【已实测】`05_profile_layout.stdout.txt:8-11` |
| Bundle 清单 | `package.json -> dsh.profile.bundles`（有序数组）；`reconcile` 仅把声明了 `dsh.bundle` 的新依赖推入清单，其余作为普通依赖并告警 | 【源码依据】`operations.js:96-124`；【已实测】`home-snapshot/profile-manifest.json:7-13` |

实测安装输出（`05_plugin_add.stdout.txt`）：

```
dsh: initialized profile headless at /root/.dsh/profiles/headless
dependencies:
+ mem-reflect-probe 0.1.0
Done in 166ms using pnpm v12.15.0
```

Profile 清单实测内容（`home-snapshot/profile-manifest.json`）：

```json
{
  "name": "dsh-profile-headless",
  "private": true,
  "dependencies": { "mem-reflect-probe": "file:/pkg/mem-reflect-probe-0.1.0.tgz" },
  "dsh": { "profile": { "bundles": [
    "@deepseek-ai/dsh-base",
    "@deepseek-ai/dsh-headless",
    "mem-reflect-probe"
  ] } } }
}
```

#### 2.1.3 补丁层组合顺序

【源码依据】`dsh-app-boot/lib/index.js:494-497,1131`：按 `dsh.profile.bundles` 顺序叠加各 bundle 的 patch 列表 → profile 用户层 `cordis.patch.yml` → home 级 `$DSH_HOME/cordis.patch.yml` → 命令行 `--patch` 覆盖层。组合结果可由 `dsh --profile headless --dump-config` 导出（`06_dump_config.stdout.txt`，探针行在第 385-394 行）。

---

### Q2 注册与激活：apply / inject / Config，一包两钩子独立开关

#### 2.2.1 插件导出契约

| 导出 | 说明 | 档位 / 证据 |
|---|---|---|
| `name` | 插件名（loader 诊断用） | 【源码依据】`dsh-time-context/lib/index.js:249`；【已实测】`probe-pkg/index.js` |
| `inject` | 依赖服务名数组；服务经 `ctx.<name>` 属性访问 | 【源码依据】`dsh-time-context/lib/index.js:112`；【已实测】探针 `inject = ["llm"]`，`ctx.llm` 可取到 |
| `Config` | schemastery `z.object({...})`；**可省略**（省略时 config 原样透传） | 【源码依据】`dsh-time-context/lib/index.js:114-117`；【已实测】探针未导出 Config，activate 正常（`runs/e1-no-fake/probe/events.jsonl:1`） |
| `apply(ctx, config)` | 激活入口；监听器在 ctx 上注册，随 fiber 释放 | 【源码依据】`dsh-time-context/lib/index.js:160`；【已实测】`probe-pkg/index.js` |

> 注意：cordis 服务经上下文代理属性解析（`ctx.<name>`），不是普通 map 取值（【源码依据】`cordis/lib/index.js:679-683`）；探针 `inject = ["llm"]` 后以 `ctx.llm` 取得服务（【已实测】`runs/e2a-fake-inject/probe/events.jsonl:2`）。

#### 2.2.2 一包两钩子、各自独立开关（0.2.1-rc.3 可行最小样例）

样例即本轮探针，完整代码：`_probe/plugin/dsh-facts/probe-pkg/index.js`。骨架：

```js
export const name = "mem-reflect-probe";
export const inject = ["llm"];

export function apply(ctx, config) {
  if (config.prestepEnabled) {
    ctx.on("agent/pre-step", async (payload, next) => { /* 推理前 */ });
  }
  if (config.reflectEnabled) {
    ctx.on("agent/turn-stopping", async (payload) => { /* 轮次结束 */ });
  }
}
```

独立开关实测结果：

| 实验 | 配置 | pre-step | turn-stopping | 证据 |
|---|---|---|---|---|
| e2a | 两开 | 触发（注入标记） | 触发 | `runs/e2a-fake-inject/probe/events.jsonl` |
| e2b | `prestepEnabled:false`，reflect 开 | **未触发**（`hook-disabled`） | 触发 | `runs/e2b-prestep-off/probe/events.jsonl:3-4,9` |
| e2c | reflect 关，pre-step 开 | 触发（passthrough） | **未触发**（`hook-disabled`） | `runs/e2c-reflect-off/probe/events.jsonl:3-4,7-8` |

结论：一个包内挂两个互不依赖钩子、两阶段各自独立开关，在 0.2.1-rc.3 headless profile 下成立。

---

### Q3 prestep 钩子：事件名、签名、字段、async、超时、异常阻断

| 项 | 结论 | 档位 / 证据 |
|---|---|---|
| 事件名 | `agent/pre-step` | 【源码依据】`dsh-agent/lib/types/runtime-types.d.ts:304`；【已实测】payload 事件 |
| 分发模式 | **waterfall**；`next()` 保留当前消息，监听器返回替换后的决策 | 【源码依据】`runtime-types.d.ts:294-302`；`dsh-agent-loop/lib/index.js:909-920`；`cordis/lib/index.js:317` |
| 签名 | `(payload: { agent, messages, turn, step, signal }, next: () => Promise<PreStepDecision>) => Promise<PreStepDecision>` | 【源码依据】`runtime-types.d.ts:304-310` |
| 决策形状 | `{ kind: "enter", messages: UserMessage[], startsRequestSeries?: true }` 或 `{ kind: "reject" }` | 【源码依据】`runtime-types.d.ts:92-99` |
| 回调字段 | `agent`、`messages`（本步从收件箱认领的用户消息）、`turn`、`step`、`signal`（本轮 AbortSignal） | 【已实测】`runs/e2a-fake-inject/probe/events.jsonl`：`payloadKeys: ["messages","turn","step","signal","agent"]` |
| 不存在的字段 | **无** `query`、`history`、`sessionId`、`scope`、`budget`；会话 id = `agent.id`；历史 = `agent.session.deriveMessages()`；作用域 = `agent.scope` | 【已实测】同上 payloadKeys；【源码依据】`dsh-agent-loop/lib/types/agent.d.ts:21` |
| async | 支持；监听器返回 Promise，waterfall 逐 Await | 【源码依据】`cordis/lib/index.js:317-330`；【已实测】探针 async 钩子正常进入决策 |
| 单钩子超时 | **无内置超时**；只有 turn abort `signal`，未见到 timeout 包装 | 【源码依据】`dsh-agent-loop/lib/index.js:905-926`（无 setTimeout/超时参数）；`cordis` dispatch 无超时 |
| 异常是否阻断主对话 | **阻断**：pre-step 抛错 → 当前 turn 以 error 结束，`agent/error` 上报，最终输出为空，进程退出码非 0 | 【已实测】e3-throw：`turn_end reason.error "probe: injected pre-step failure"`，RC=1（`07_e3-throw_run.stdout.txt:5-7`；`runs/e3-throw/probe/events.jsonl:8`） |

实测 pre-step 进入记录（`runs/e2a-fake-inject/probe/events.jsonl`，节选）：

```json
{"event":"agent/pre-step:enter","payloadKeys":["messages","turn","step","signal","agent"],
 "turn":1,"step":1,"messageCount":1,
 "messages":[{"role":"user","source":{"kind":"user"},"text":"Reply with one short sentence."}]}
```

---

### Q4 注入 API：进入模型可见上下文的路由、持久化、原文保护

#### 2.4.1 三条可用路由

| 路由 | 写法 | 进入位置 | 档位 / 证据 |
|---|---|---|---|
| ① pre-step 消息替换 | waterfall 返回 `{ kind:"enter", messages:[...decision.messages, marker] }` | 本步冻结进模型请求消息列表 | 【已实测】e2a：快照 `request-1.json` 第 4 条为探针标记；【源码依据】`agent-loop/lib/index.js:909-920,1067-1073` |
| ② `agent.inject(message)` | 不唤醒驱动器，排入下一 pre-step 收件箱；运行中的驱动器在下一个 step 边界认领，idle 时留到 followup/steer 唤醒 | 后续 step 上下文 | 【源码依据】`dsh-agent/lib/types/runtime-types.d.ts:186-209`（`send/followup/steer/inject`）；持久化时机见待验证 V7 |
| ③ systemPrompt 分段/投影 | `ctx.systemPrompt.section({name, order, text})`、`.context(name, provider)`、`.variable(name, provider)`、`.tools(provider)` | 系统提示 / runtime-context 投影，不进历史 user/message | 【源码依据】`dsh-system-prompt/lib/index.js:253-312` |

> 注意：`agent/request` waterfall **只能替换冻结的调用配置**（provider/model/参数），不能改消息（`runtime-types.d.ts:312-319`）。

#### 2.4.2 注入内容是否写入会话持久化文件

【已实测】pre-step 追加的用户消息在 admitted 后作为 `user/message` 事件 append 落盘。e2a 会话明文（`home-snapshot/e2a-session-plain.jsonl`）：

- `seq:8` 原始用户消息原样保留：`"text":"Reply with one short sentence."`，`source.kind:"user"`，`surfaceOp:"append"`；
- `seq:10` 探针标记落盘：`"source":{"kind":"mem-reflect-probe"}`，文本 `"[PROBE-MARKER] PROBE-SIDECAR-V1"`，`surfaceOp:"append"`；
- `seq:15` assistant/message 含 `usage` 与完整流式帧记录。

持久化写入点源码依据：`dsh-agent-loop/lib/index.js:1067-1073`（admission 时对 `decision.messages` 逐条 `session.append("user/message", ...)`）。

#### 2.4.3 如何保证不改写会话原文

- 表面操作模型为 **append-only**： admitted 消息只追加；既有 `user/message` 原文不被 pre-step 路由改写（实测 seq 8 与首次入栈一致）。
- 需要替换既有表面内容时，走专门的 surface replace 通道（如 `tool/result` 的表面替换），普通消息路由不提供原地改写（【源码依据】`dsh-session/lib/types/surface.js:351-372`）。
- runtime-context 类投影在 admission 时按投影生成规则**替换刷新**，不复用旧快照文本（实测 seq 9 为当次 runtime-context 快照）。

---

### Q5 self-iteration 钩子：推理后 / 轮次结束 / 任务结束事件与可取数据

#### 2.5.1 事件清单（0.2.1-rc.3）

| 时机 | 事件名 | 模式 | payload | 档位 / 证据 |
|---|---|---|---|---|
| 模型请求配置就绪后 | `agent/request` | waterfall | `{agent, turn, step, signal}`；返回 `LlmCallConfig` | 【源码依据】`runtime-types.d.ts:327-332` |
| 请求失败 | `agent/request-error` | waterfall | `{agent, turn, step, provider, failure, retryPolicy, signal}` | 【源码依据】`runtime-types.d.ts:348-356` |
| 流式帧（瞬时） | `agent/assistant-stream` | **emit（不等待）** | `{agent, frame: AssistantStreamFrame}` | 【源码依据】`runtime-types.d.ts:366-369`；`agent-loop/lib/index.js:1080` |
| **轮次即将关闭** | `agent/turn-stopping` | **serial（await）** | `{agent, turn, signal}` | 【源码依据】`runtime-types.d.ts:387-391`；`agent-loop/lib/index.js:1001-1004`；【已实测】e2a/e2b/e5 |
| 代理状态翻转 | `agent/status` | emit | `{agent, status: "idle"\|"running"}` | 【源码依据】`runtime-types.d.ts:252-255` |
| 代理创建/销毁 | `agent/created` / `agent/disposed` | serial / emit | 见 Q10 | 【源码依据】`runtime-types.d.ts:227-242` |
| 步/轮错误 | `agent/error` | emit | `{agent, turn, step, error}` | 【源码依据】`runtime-types.d.ts:402-407` |

**不存在独立的"任务结束"事件**；轮次边界只有 `agent/turn-stopping`；目标层另有 `goal/changed`（`dsh-goal-round-driver/lib/index.js:243`）与 `goal/activation-changed`（`dsh-client-ui-goal/lib/client.js:624`），本轮未挂接。

#### 2.5.2 反思钩子能拿到什么

| 数据 | 取法 | 档位 / 证据 |
|---|---|---|
| 完整 messages（含 user/assistant/tool-result） | `agent.session.deriveMessages()` | 【已实测】e2a turn-stopping `messageCount:5`，末尾为 assistant 回答；【源码依据】`dsh-session` surface 映射 `tool/result -> role tool`（`dsh-session/lib/types/index.js:237,244`） |
| 最终回答 | 历史末尾 `assistant/message` 的 content blocks | 【已实测】`lastMessages` 末条 `source.kind:"model"`，文本 `PROBE-FAKE-ANSWER-1` |
| token 计数 | assistant/message 记录的 `usage`（inputTokens/outputTokens/totalTokens）；流式 `usage` 帧经 assistant-stream | 【已实测】会话明文 seq 15；`07_e2a-fake-inject_run.stdout.txt` step_end usage |
| tool calls | 历史中 assistant 消息的 tool-call blocks + `tool/result` 消息 | 【源码依据】`dsh-session/lib/types/repair.js:106,117,151`；本轮 fake 场景未产生真实工具调用，见待验证 V7 |
| 耗时 | 会话事件 `time` 戳自行相减；loop 未在 turn-stopping payload 内给耗时字段 | 【源码依据】payload 仅 `agent/turn/signal`；【推断】用事件时间戳计算 |

#### 2.5.3 是否进程内同步、能否异步不拖慢下一轮首 token

- `agent/turn-stopping` 为 **serial**：监听器返回的 Promise 被等待后，边界才提交（【源码依据】`cordis/lib/index.js:289`；`agent-loop/lib/index.js:1001-1005`）。
- `agent/assistant-stream` 为 **emit**：同步派发，异步 rejection 不回灌主流程（【源码依据】`cordis/lib/index.js:280` 附近 emit 实现）。
- 已 await 的长反思任务会推迟本轮关闭；不会回滚已发出的首 token，但会推迟下一轮何时可开始。监听器内部 fire-and-forget  detached 任务是否完全不阻塞边界，本轮未做受控压测 → 待验证 V3。

---

### Q6 headless 可用性：钩子触发、实例复用、内存态丢失

| 项 | 结论 | 档位 / 证据 |
|---|---|---|
| pre-step 在 headless 触发 | 是。无 key 的 e1 也走到了 pre-step，之后才在请求阶段失败 | 【已实测】`runs/e1-no-fake/probe/events.jsonl:6-7` |
| turn-stopping 在 headless 触发 | 是。fake 出流完成的轮次均触发 | 【已实测】e2a/e2b/e5 事件日志 |
| 进程模型 | 每次 `dsh --profile headless` 启动一个进程；`run()` 创建或采纳一个 agent，drain 到 idle（含子代理等待），flush 会话后 `io.exit(0/1)` | 【源码依据】`dsh-headless/lib/index.js:294-367` |
| 插件实例跨轮复用 | **不复用**：每进程一次 `apply`，实例 UUID 与进程内闭包不跨进程保留 | 【已实测】9 轮 `instance` UUID 各不相同（`runs/*/probe/events.jsonl`） |
| 进程退出后必然丢失 | 闭包变量、内存缓存、未持久化投影、注册的临时 adapter 句柄；跨轮存活必须落会话持久化或外部存储 | 【源码依据】进程一次性模型；【推断】具体丢字段清单见 Q10 |
| 跨轮历史 | `--session-id <id>` 采纳已持久化会话，从磁盘恢复历史；未知 id 报错 | 【源码依据】`dsh-headless/lib/index.js:317-324`；【已实测】`dsh_headless_help.stdout.txt:14-16,22` |

> headless 单进程只 drain 一个任务批次；同一进程内不存在"第二轮对话"，因此 web/tui 长驻 profile 的实例复用行为不在本轮证据范围内（待验证 V2）。

---

### Q7 配置来源：patch 读取机制、独立 YAML、`${ENV}`、schema 失败行为

| 项 | 结论 | 档位 / 证据 |
|---|---|---|
| 配置入口 | 各插件行的 `config:` 字段；按 bundle 层 → profile 用户层 → home 层 → `--patch` 覆盖顺序组合 | 【源码依据】`dsh-app-boot/lib/index.js:494-497,1027,1131` |
| 插件自带独立 YAML | **loader 不自动加载**包内除 `dsh.bundle.patch` 声明外的任何 YAML；插件代码可用 Node fs 自行读取包内数据文件（探针侧车 `prompt.txt` 即此方式） | 【源码依据】`bundlePatchPaths` 只解析 manifest 声明的 patch 文件；【已实测】侧车读取 |
| `${ENV}` 展开 | YAML 普通标量**不做** `${VAR}` 模板插值；环境变量只能写在 `!!js` 表达式内，通过 `process.env.X` 读取 | 【源码依据】`cordis-plugin-loader/src/config/utils.ts:5-9`（`!!js` 在 ctx 作用域内 eval）；`dsh-app-boot/lib/index.js:13,3738-3743`；组合配置实例见 `06_dump_config.stdout.txt`（`!!js process.env.DSH_PERMISSION_MODE ?? ...`） |
| 配置 schema 校验 | 插件 `Config`（schemastery）在 fiber 初始化 `resolveConfig` 校验 | 【源码依据】`cordis/lib/index.js:960,1347,1355` |
| 校验失败行为 | **必需插件失败 = 启动致命错误**：`startup failed: 1 required plugin did not activate`，headless-runner 等待缺失服务，进程非 0 退出；非相关插件在同次启动仍可激活（实测探针自身 activate） | 【已实测】e4：`$.provider expected string but got 123`（`07_e4-schema-bad_run.stderr.txt:3-18`；`08_e4_startup_log.stdout.txt`）；探针自身在同次启动仍 activate（`runs/e4-schema-bad/probe/events.jsonl:1`） |
| 激活期运行时异常 | 单条 entry 激活失败记 `did not activate`；是否致命取决于该 entry 是否被必需服务依赖（必需服务未满足 → startup failed，见 e4） | 【已实测】e4 缺 `agentDefaultModel` → `headless-runner (required) agentDefaultModel` pending（`07_e4-schema-bad_run.stderr.txt:3-18`）；非必需 entry 失败的降级表现未单独实测 → 待验证 V9 |

---

### Q8 热生效：hmr 状态、可执行路径、重启边界

| 项 | 结论 | 档位 / 证据 |
|---|---|---|
| headless hmr 状态 | **已禁用**：组合配置中 `id: hmr`，`disabled: true`，`config.root: []` | 【已实测】`06_dump_config.stdout.txt:12-16`；【源码依据】`dsh-headless/cordis.patch.yml`；`dsh-base/cordis.patch.yml` hmr 行 |
| patch/代码改动能否不重启生效 | **不能**：headless 无 watcher，且进程一启动一退出；配置与插件代码改动必须启动新进程 | 【源码依据】hmr 仅在长驻表面监听 patch/模块根；【已实测】进程模型见 Q6 |
| 提示词/数据文本可行路径 | 插件在钩子内**每轮 stat + read 包内侧车文件**；文件改动在下一次进程调用的 pre-step 读到最新内容 | 【已实测】e5-v1 读到 `PROBE-SIDECAR-V1`，改写后 e5-v2 读到 `PROBE-SIDECAR-V2-MUTATED`（`runs/e5-sidecar-v1/probe/events.jsonl` inject 行；`runs/e5-sidecar-v2/probe/events.jsonl` inject 行） |
| 最小重启命令 | headless：每次 `dsh --profile headless [--patch <yml>] --json "<task>"` 即为全新进程；长驻 profile：重启对应 dsh 进程/服务 | 【已实测】实验命令模板见 `07_run_experiments.py` |

> 边界：e5 的两次读取跨两个独立进程；**同一长驻进程内**改侧车文本是否被钩子重读，机制上成立（代码每次钩子内读文件），但 web/tui 长驻 Profile 未实测 → 待验证 V2。patch 配置在长驻进程内是否靠 hmr 热重载，本轮同样未测。

---

### Q9 插件内部调用 LLM（裁判/压缩模型）

| 项 | 结论 | 档位 / 证据 |
|---|---|---|
| 服务取法 | `ctx.llm`（LlmRuntime，服务名 `llm`） | 【源码依据】`dsh-llm/lib/index.js:1816`；【已实测】e2a `fake-adapter-registered` |
| 预备调用 | `const call = await ctx.llm.prepareCall({ provider, model, maxTokens, temperature?, reasoningEffort?, stop? }, signal, configure?)` → `{ config, stream }` | 【源码依据】`dsh-llm/lib/index.js:2220-2234`；调用样例 `dsh-session-title-llm/lib/index.js:181-190` |
| 出流 | `for await (const chunk of call.stream({ ...call.config, messages, system, sessionId, purpose, signal, tools, toolHistory }))`，`BlockAssembler` 聚合 | 【源码依据】`dsh-llm/lib/index.js:2393-2398`；`dsh-session-title-llm/lib/index.js:191-215` |
| provider/model | 调用参数显式指定；可与主路由不同 | 【源码依据】`prepareCall` 解构 `provider, model`；【已实测】辅助标题调用同样走 probe-fake（`request-2.json`） |
| temperature / maxTokens / stop | 均为 call controls，可透传；实测快照记录 `maxTokens:4096`、`temperature` 未设置时缺省 | 【源码依据】`dsh-llm/lib/types/types.d.ts:528-535`；【已实测】`request-2.json:6` |
| timeout | **GenerateOptions 内无 timeout 字段**；超时由调用方 `AbortSignal` + deadline 控制（标题插件 `timeoutMs` → `deadline(signal, timeoutMs)`） | 【源码依据】`dsh-session-title-llm/lib/index.js:107,208`；`dsh-llm/lib/types/types.d.ts:536` |
| 无 key 行为 | 启动不报错；首次走到该 provider 的请求抛 `MISSING_CREDENTIAL`，提示配 `DEEPSEEK_API_KEY` 或走 credentials 服务 | 【已实测】e1：`no API key for provider route "deepseek-official"`（`07_e1-no-fake_run.stdout.txt:7`） |
| headless 可用性 | 是。`llm` 行在 dsh-base 装载；自定义 adapter 在 headless 注册并成功出流 | 【已实测】e2a |
| 自定义 adapter 契约 | `llm.registerAdapter([provider], adapter)`；注册时 `prepareRoutes` 立即调用 `adapter.providerInfo(provider)` 与 `adapter.providerRetryPolicy(provider)`（见源码）；其余方法在 resolveModel/prepareCall 路径调用 | 【源码依据】`dsh-llm/lib/index.js:1842-1884`；【已实测】完整实现的 probe-fake 在 headless 注册成功并两次出流（`runs/e2a-fake-inject/probe/events.jsonl:2,9-10`）；缺方法时的具体报错文案与启动后果未保留实测工件 → 待验证 V9 |
| purpose 取值 | 类型已知 `compaction` / `session-title`；其他字符串是否被接受未受控验证 → 待验证 V5 | 【源码依据】`dsh-llm/lib/types/types.d.ts:547` |

---

### Q10 生命周期：暖池复用与状态清空

| 项 | 结论 | 档位 / 证据 |
|---|---|---|
| 创建事件 | `agent/created`，serial，`{ agent, source, signal? }`；`source ∈ startup \| resume \| clear \| compact`；监听器不得 `await agent.whenIdle()` 或自身 dispose | 【源码依据】`runtime-types.d.ts:215-231,105` |
| 销毁事件 | `agent/disposed`，emit，`{ agent }`；驱动 quiescence 与作用域回滚之后、会话 detach 之前 | 【源码依据】`runtime-types.d.ts:232-242` |
| 状态事件 | `agent/status`（idle/running）；收件箱 `agent/inbox/inserted/claimed/discarded` | 【源码依据】`runtime-types.d.ts:252-289` |
| 暖池跨会话切换感知 | headless 每进程一 agent，**本轮未测**长驻 profile 下实例被另一会话复用的切换事件与字段 | 【推断待验证】验证命令见待验证 V2 |
| 必须清空的状态 | 以 `agent.id`/`sessionId` 为键的闭包缓存、召回/反思中间结果、临时句柄与订阅；建议在 `agent/disposed` 清理、在 `agent/created`（`source !== "startup"`）重检 | 【推断待验证】字段清单需在长驻 profile 实测 |

---

### Q11 加载成本：冷启动测量与 activate I/O 风险边界

#### 2.11.1 测量方法

【已实测】shell 侧 `export START_MS=$(date +%s%3N)` 注入环境；插件 `activate` 及各钩子事件写 `bootAgeMs = Date.now() - START_MS`；整进程 docker 时长由 SSH 包装器记录并写回 `07_summary.json`（仅 5 轮有记录，见 2.11.2）。脚本：`07_run_experiments.py`、`15_activate_io.py`。

#### 2.11.2 基线实测数字（headless，fake adapter，x86 Debian13 VM）

| 实验 | activate (ms) | pre-step (ms) | turn-stopping (ms) | 整进程 (s) |
|---|---:|---:|---:|---:|
| e1-no-fake | 703 | 946 | — | 1.581（`07_summary.json`） |
| e2a-fake-inject | 709 | 965 | 1021 | 未回写 summary，待复跑测量 |
| e2b-prestep-off | 681 | — | 992 | 1.516（`07_summary.json`） |
| e2c-reflect-off | 689 | 936 | — | 1.541（`07_summary.json`） |
| e3-throw | 671 | 918 | — | 1.460（`07_summary.json`） |
| e4-schema-bad | 682 | — | — | 1.376（`07_summary.json`） |
| e5-sidecar-v1 | 804 | 1109 | 1171 | 未回写 summary，待复跑测量 |
| e5-sidecar-v2 | 1003 | 1300 | 1379 | 未回写 summary，待复跑测量 |

区间归纳（均来自各轮 `events.jsonl` 的 `bootAgeMs`，相对 shell `START_MS`）：**activate 671–1003ms；pre-step 918–1300ms；turn-stopping 992–1379ms**。整进程 docker 时长仅 5 轮回写 `07_summary.json`：**1.376–1.581s**；e2a/e5 三轮整进程时长未被脚本写回，不得引用为事实（待验证 V4 附带复跑）。同机噪声约 ±200ms。

#### 2.11.3 activate 内同步阻塞的传导（e11）

【已实测】`activateDelayMs:1000`（`Atomics.wait` 同步阻塞）：

- activate 入口 `bootAgeMs=2648`；阻塞结束 `activate-blocked bootAgeMs=3649`（**+1001ms，1:1 传导**）；
- 钩子注册 3650ms；agent/created 4313ms；pre-step 4324ms；turn-stopping 4395ms。

证据：`runs/e11-activate-blocked/probe/events.jsonl:1-12`。

#### 2.11.4 风险边界

- activate 在 profile boot 阶段、headless-runner 启动之前执行；**同步**磁盘/网络 I/O 直接叠加到每条冷启动链路（实测同步阻塞 1:1 传导）。
- 异步 I/O 应挂到 ctx effect / 事件回调，不在 `apply` 内 await；activate 内发起网络请求的具体耗时与失败模式未测 → 待验证 V4。
- 暖池复用场景下 activate 只在实例创建时执行一次；该场景冷启动分摊比例未测 → 待验证 V2。

---

### Q12 不接真实模型的 e2e 验证手段

#### 2.12.1 推荐方案：插件内 fake adapter + 请求快照

【已实测】探针在 `apply` 内 `ctx.llm.registerAdapter(["probe-fake"], adapter)`；adapter 的 `prepareCall(...).stream(options)` 在出流前把请求落盘：

- 快照字段：`provider, model, system, temperature, maxTokens, stop, sessionId, purpose, toolNames, messages`；
- adapter 返回 canned 流式帧（block-start / text-delta / block-end / usage / finish-stop）；
- 跑 `dsh --profile headless --json "<task>"`，核对快照 `messages` 含注入标记，再核对会话持久化记录。

实测证据：

| 证据 | 内容 |
|---|---|
| `runs/e2a-fake-inject/probe/snapshots/request-1.json` | 主请求 4 条消息：system-prompt、原始 user、runtime-context、探针标记 `[PROBE-MARKER] PROBE-SIDECAR-V1` |
| `runs/e2a-fake-inject/probe/snapshots/request-2.json` | 辅助标题请求：`purpose:"session-title"`、`maxTokens:4096`、独立 system |
| `home-snapshot/e2a-session-plain.jsonl` | seq 8 原文、seq 10 标记、seq 15 回答与 usage |
| `07_e2a-fake-inject_run.stdout.txt` | `--json` 事件流：session/turn_start/step_start/text/step_end/turn_end/final |

#### 2.12.2 备选核对通道

| 通道 | 用途 | 证据位置 |
|---|---|---|
| `--json` 事件流 | 不看模型内部，核对 turn/step 状态、最终文本、usage、turn_end reason | `07_*_run.stdout.txt` |
| 会话 zstd jsonl | 核对落盘事件序列、source.kind、surfaceOp | `home-snapshot/e2a-session-plain.jsonl`（主机 `zstd -dc` 解压） |
| assistant-stream 帧日志 | 逐帧核对实时输出 | 探针 `agent/assistant-stream` 订阅（`probe-pkg/index.js` 末尾） |
| 投影缓存 | 核对派生消息视图 | `home-snapshot/session-a25fecf8-...-projection.json` |

#### 2.12.3 复现命令（脚本化）

```
python _probe/plugin/dsh-facts/07_run_experiments.py e2a-fake-inject
```

fake adapter 全程不联网；未配置真实 key 不影响该验证路径（对比 e1 的 `MISSING_CREDENTIAL`）。

---

## 3. 待验证项清单

| 编号 | 待验证内容 | 验证命令 / 步骤 | 不成立时的替代 |
|---|---|---|---|
| V1 | registry 包名安装（`add <name>@<range>`）在已配置 registry 下的解析、兼容性闸门（engines/peerDeps）行为 | 临时 profile 内 `dsh plugin --profile <p> add <公开包名>`，观察 `reconcile` 是否入 bundles 与预检日志；离线环境改为 tgz/本地目录安装 | 若 registry 闸门阻断离线安装，全部插件走 tgz/本地目录交付 |
| V2 | web/tui 长驻 Profile 下：进程内配置热重载（hmr）行为、暖池实例跨会话复用的切换事件与可观察字段 | 启动 `dsh --profile web`（或 tui）长驻进程；第二次任务复用同实例；挂 `agent/created`/`agent/disposed`/`agent/status` 记录 source 与 agentId；改 patch 文本观察是否不重启生效 | 若长驻下亦不热重载，配置变更一律走实例重建；跨会话状态按"每会话独立闭包"设计 |
| V3 | ~~`agent/turn-stopping` 内 detached 异步是否不阻塞边界~~ **已部分实测，见附录 A**：await 耗时 1:1 叠加本轮；ref'd detached 任务能执行但会拖住进程存活到触发，不等于退出后兜底；>5s 硬退出兜底、`unref()`、dispose 后服务可达性仍待验证 | 附录 A.4 列剩余验证项命令 | 重/长反思任务走外部队列或下一轮 pre-step 拾取，不依赖进程内 detached 兜底 |
| V4 | activate 内网络 I/O（请求 registry/远端配置）的耗时分布与失败降级；同步 vs 异步挂载边界 | 探针 activate 内分别做同步 fetch 与 `ctx.effect` 异步初始化，采样 ≥10 轮 bootAge 分布 | 若网络 I/O 拖垮冷启动，改为懒加载：首钩子内按需取数并缓存 |
| V5 | `purpose` 传非枚举字符串（如 `"judge"`/`"compression"`）是否被接受，还是被类型/适配器拒绝 | fake adapter 快照打印 options.purpose；分别传 `compaction`、`session-title`、自定义串 | 若自定义 purpose 被拒，辅助调用在消息 source.kind 与 system 内自标用途 |
| V6 | CommonJS 插件包（`"type": "commonjs"` / `.cjs`）在 0.2.1-rc.3 的加载与 interop 行为 | 打包一份 CJS 探针 tgz，按 Q1 流程装入 headless 跑 e2a 同路径 | 若 CJS 异常，交付包统一 ESM |
| V7 | `agent.inject()` 消息在多 step / 被后续 step 认领时的落盘时机；真实工具调用（tool-call blocks + tool/result）在 deriveMessages 中的形状 | 接 fake adapter 返回带 tool_calls 的帧，观察工具循环步骤的历史消息形状；追踪 inject 消息从入箱到 admitted 的事件序列 | 若 inject 不落盘或形状不符，反思数据改走 pre-step 返回消息通道 |
| V8 | credentials / mcp-client 等配置层是否存在 `${ENV}` 风格展开（本轮 loader 补丁层未发现插值） | 离线检查 `dsh-credentials-local`、`dsh-mcp-client` 配置读取代码；构造含 `${VAR}` 的配置行观察是否原样透传 | 若仅 `!!js process.env.X` 可用，部署模板按此写法生成配置 |
| V9 | 自定义 adapter 缺方法（如缺 `providerRetryPolicy`）时：注册报错文案、是否阻塞 llm 服务、是否记 `did not activate`；非必需 entry 激活失败的降级路径 | 在探针包内分别注册去掉 `providerRetryPolicy` / `imageRequestPricing` 的 adapter，跑 headless 一轮，保存 stderr 与 `agent/error`；再把探针行设为非必需、触发其 apply 抛错，观察启动是否继续 | 若缺方法即启动失败，插件交付前必须用静态检查/测试覆盖 adapter 方法清单；若仅路由 NO_ADAPTER，可在调用侧降级报错 |

## 4. 证据索引（绝对路径）

### 4.1 本地证据根目录

`D:\DoubaoRepo\DSHAgent\_probe\plugin\dsh-facts\`

| 类别 | 路径 |
|---|---|
| 共享 SSH 库 | `lib_ssh.py` |
| 环境核查 | `01_env_check.py`、`01_env_check.summary.json`、`which_dsh.*`、`docker_images.*`、`npm_mirror.*`、`04_container_layout.*` |
| 源码提取 | `02_extract_src.py`、`src/`（镜像内 `@deepseek-ai/dsh` 全依赖树本地副本，306 个包）、`02_pkg_list.*`、`02_tar_dsh.*`、`02_app_tree.*` |
| CLI 面 | `03_cli_surface.py`、`dsh_help.*`、`dsh_plugin_help.*`、`dsh_headless_help.*`、`dsh_profile_help.*` |
| 部署 | `05_deploy.py`、`05_plugin_add.*`、`05_profile_layout.*`、`05_pack_tgz.*` |
| 配置树 | `06_dump_config.py`、`06_dump_config.stdout.txt`（组合配置全量）、`06_probe_layout.*` |
| 实验脚本 | `07_run_experiments.py`、`07_summary.json`；`11_sidecar_mtime.py`；`15_activate_io.py` |
| 实验轮次 | `runs/e1-no-fake/`、`runs/e2a-fake-inject/`、`runs/e2b-prestep-off/`、`runs/e2c-reflect-off/`、`runs/e3-throw/`、`runs/e4-schema-bad/`、`runs/e5-sidecar-v1/`、`runs/e5-sidecar-v2/`、`runs/e11-activate-blocked/`（各含 `probe/events.jsonl`、`probe/snapshots/request-*.json`） |
| 持久化工件 | `home-snapshot/profile-manifest.json`、`home-snapshot/profile-cordis.yml`、`home-snapshot/profile-user-patch.yml`、`home-snapshot/profile-pnpm-workspace.yaml`、`home-snapshot/e2a-session-plain.jsonl`、`home-snapshot/session-a25fecf8-...-projection.json` |
| 排障 | `08_persist_inspect.py`、`09_cache_inspect.py`、`10_zstd_check.py`、`12_collect_artifacts.py`、`13_zstd_debug.py`、`14_pull_plain.py` |
| 探针包样例 | `probe-pkg/package.json`、`probe-pkg/index.js`、`probe-pkg/cordis.patch.yml`、`probe-pkg/prompt.txt` |

### 4.2 容器内源码锚点（镜像路径，本地副本同名于 `src/`）

| 主题 | 容器路径:行 |
|---|---|
| Profile/Bundle 布局与补丁顺序 | `/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js:488-530,909-1027,1131` |
| `!!js` 表达式求值 | `/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/cordis-plugin-loader/src/config/utils.ts:5-9` |
| 插件安装/reconcile/兼容性闸门 | `/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-plugin-manager/lib/types/operations.js:96-124,153,299-301,355-372,591-602`；闸门判定 `dsh-app-boot/lib/index.js:252-311` |
| 事件类型与签名 | `/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-agent/lib/types/runtime-types.d.ts:92-105,186-209,215-407` |
| pre-step / turn-stopping 派发 | `/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js:909-920,1001-1005,1067-1073,1080,1191` |
| cordis dispatch（waterfall/serial/emit/配置校验） | `/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/cordis/lib/index.js:280,289,317,679-683,960,1347,1355` |
| LLM 服务与 adapter 注册 | `/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-llm/lib/index.js:1816,1842-1884,2220-2234,2393-2398`；调用选项 `dsh-llm/lib/types/types.d.ts:518-547` |
| goal 层事件 | `/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-goal-round-driver/lib/index.js:243`；`dsh-client-ui-goal/lib/client.js:624` |
| DSH_HOME 默认路径 | `/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-home-paths/lib/index.js:11-16,56` |
| 辅助调用样例（deadline/options） | `/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-session-title-llm/lib/index.js:107,175-221` |
| systemPrompt 注入 API | `/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-system-prompt/lib/index.js:253-312` |
| headless 一次性进程模型 | `/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-headless/lib/index.js:294-367` |
| 官方插件 Config/inject/apply 样例 | `/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-time-context/lib/index.js:112-117,160,249` |
| 会话消息角色/表面操作 | `/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-session/lib/types/index.js:237,244`；`surface.js:351-372` |

### 4.3 VM 侧运行目录（测试 VM `192.168.66.10`）

- DSH_HOME 挂载：`/home/raticat/dsh-facts/dsh-home/`（`profiles/headless/`、`sessions/`、`storages/`、`logs/`）
- 探针包源码与 tgz：`/home/raticat/dsh-facts/pkg/mem-reflect-probe/`
- 实验轮次：`/home/raticat/dsh-facts/runs/<run>/probe/`
- 覆盖层：`/home/raticat/dsh-facts/overlays/<run>.yml`

---

## 附录 A：V3 实测（turn-stopping 异步边界）

> 复核 §3 待验证项 V3：`agent/turn-stopping` 内 await 与不 await（detached）两种写法，在 headless 单 turn 进程模型下的实际行为。本轮仅测试 VM `192.168.66.10`、`docker run --rm` 临时容器；未连生产网，未改既有部署。探针为零运行时依赖 ESM 包，假 adapter 出流，不接真实模型。

### A.1 探针与配置

- 探针源码：`D:\DoubaoRepo\DSHAgent\_probe\plugin\dsh-facts\e12-detached\probe\index.js`（同目录 `package.json`、`cordis.patch.yml`、`prompt.txt`）。
- 新增配置字段：`stoppingAwaitMs`（钩子内 `await sleep(ms)`）、`stoppingDetachedMs`（钩子内不 await，`setTimeout` 写 marker 文件）、`markerFile`。
- 进程打点：`process/beforeExit`、`process/exit`（含 `uptimeMs`）；钩子进入、await 完成、detached 调度、marker 写入均写 `events.jsonl`。
- 覆盖层：`D:\DoubaoRepo\DSHAgent\_probe\plugin\dsh-facts\e12-detached\overlays\*.yml`；runner 脚本：`e12-detached\run_v3.py`；汇总：`e12-detached\16_summary.json`。

### A.2 四组对照结果

时间线取 `events.jsonl` 的 `bootAgeMs`（相对 shell `START_MS`）；wall 时长为 SSH 包装器测得的整轮 docker 时长（含容器启动与 flush 噪声，以内在时间线为准）。四组 `turn_end` 均为 `completed`、`RC=0`、stderr 无 unhandled/异常提示。

| 轮次 | 配置 | stopping-enter (ms) | 关键事件 (ms) | process/exit (ms) | 钩子→退出 span | wall 时长 | marker 落盘 |
|---|---|---:|---|---:|---:|---:|---|
| e12a0-baseline | await 0 / detached 0 | 1457 | beforeExit 1508 | 1509 | **52ms** | 2.038s | 否 |
| e12a-await1000 | await 1000 / detached 0 | 1147 | await-done 2147（`waitedMs=1000`） | 2190 | **1043ms** | 2.685s | 否 |
| e12b-detach2000 | await 0 / detached 2000 | 1080 | scheduled 1080 → marker-written 3082 | 3083 | **2003ms** | 3.576s | 是（`detached-marker.txt`） |
| e12c-detach200 | await 0 / detached 200 | 1102 | scheduled 1102 → marker-written 1302 | 1303 | **201ms** | 1.790s | 是（`detached-marker.txt`） |

事件顺序（detached 两组一致）：`agent/turn-stopping:enter` → `detached-scheduled` → `detached-marker-written` → `process/beforeExit` → `process/exit`。

### A.3 结论（a / b / c）

**a) turn-stopping 内 await 的耗时 1:1 计入本轮完成时延。**【已实测】
- `await-done` 相对钩子进入 +1000ms（`waitedMs=1000`）；钩子→退出 span 1043ms，对照基线 52ms，净增约 **991ms**。
- 监听器 Promise 被 serial 等待，返回前进程不进入关停阶段；已发出的模型首 token 不受影响，但本轮关闭与下一轮可开始时间被同步推迟。
- 证据：`runs\e12a-await1000\probe\events.jsonl:9-12`；对照 `runs\e12a0-baseline\probe\events.jsonl:9-11`。

**b) detached（不 await）任务在 headless 单 turn 进程模型下能存活到执行，但代价是进程存活被延长；不是"进程退出后的兜底后台"。**【已实测】
- 2000ms 与 200ms 两档 marker 均在容器退出前落盘；`beforeExit` 在 `marker-written` 之后才出现，说明 ref'd `setTimeout` 保持事件循环未排空，优雅关停等循环排空后才退出。
- 两轮 stderr 均为空，无 unhandled rejection / 异步异常提示；marker 内容：`detached fired delayMs=2000 at=...` / `detached fired delayMs=200 at=...`。
- 机制源码依据：headless 结束时调用 `io.exit(...)`（`dsh-headless/lib/index.js:362`），`io.exit` 即 `ctx.appExit`（`:375-381`）；启动器把 `appExit` 接到 `shutdown.shutdown(code)`（`src/@deepseek-ai/dsh/lib/profile-boot-C14i-8IN.js:309`）。`shutdown` 先 dispose 应用树，完成后仅 `completeOnce(code)` 设置 `process.exitCode`（`:21-25,51-53`），**不是立即 `process.exit`**；另有 5s 硬退出兜底（`:12,48-50`）。
- 证据：`runs\e12b-detach2000\probe\events.jsonl:9-13`、`runs\e12b-detach2000\probe\detached-marker.txt`；`runs\e12c-detach200\probe\events.jsonl:9-13`、`runs\e12c-detach200\probe\detached-marker.txt`；原始输出 `16_e12b-detach2000_run.*.txt`、`16_e12c-detach200_run.*.txt`。

**c) 反思阶段选型：进程内只做有界同步；重/长任务走外部队列，不依赖进程内 detached 兜底。**【实测 + 源码依据，部分边界见 A.4】
- 有界短任务可在钩子内同步 await，时延 1:1 叠加本轮（实测 1000ms → span +~991ms）。
- detached 任务并未"脱离本轮"：进程被 pending 定时器拖住到任务触发，且 headless 每进程一 turn、进程退出后无任何后台存活；超过关停兜底时长的任务会被强杀（源码常量，未实测，见 A-V1）。
- 因此反思/压缩/外部调用应：在钩子内写持久化条目后立即返回，由外部队列、独立 worker 或下一轮 pre-step 拾取；不在进程内寄望"退出后异步执行"。

### A.4 本轮未覆盖的边界（新增待验证）

| 编号 | 待验证内容 | 验证命令 / 步骤 | 不成立时的替代 |
|---|---|---|---|
| A-V1 | detached 任务超过关停兜底（源码常量 `PROCESS_SHUTDOWN_TIMEOUT_MS=5e3`）是否被硬退出强杀、marker 是否丢失 | 探针 `stoppingDetachedMs=6000` 跑一轮 headless，检查 marker 与 `process/exit` code、stderr | 若 >5s 被杀，所有长任务必须外置队列 |
| A-V2 | 回调句柄 `timer.unref()` 后，detached 定时器是否不再持有事件循环、进程是否在 turn 完成后立即退出 | 探针内 `const t = setTimeout(...); t.unref();` 跑 2000ms 档，对比 span 与 marker | 若 unref 后 marker 丢失，确认进程内不可靠后台只能 ref 短任务 |
| A-V3 | fiber dispose 之后，detached 回调内访问 `ctx` 服务（llm/session 等）是否仍可用；本轮只验证了 fs 写文件与日志 | 回调内尝试 `ctx.llm` 只读取路由/读 session 方法，记录是否抛错 | 若 dispose 后服务不可用，回调内只允许操作已闭包捕获的原始句柄 |
| A-V4 | web/tui 长驻 profile 下同一钩子的 detached 行为（进程不退出，定时器长期存活的影响） | 长驻进程内挂 detached 定时器，观察是否堆积、是否影响后续 turn | 若长驻下定时器堆积，反思任务一律走外部队列 |

### A.5 附录 A 证据索引（本地绝对路径）

- 脚本：`D:\DoubaoRepo\DSHAgent\_probe\plugin\dsh-facts\e12-detached\check_env.py`、`...\e12-detached\run_v3.py`
- 探针包：`...\e12-detached\probe\package.json`、`...\e12-detached\probe\index.js`、`...\e12-detached\probe\cordis.patch.yml`、`...\e12-detached\probe\prompt.txt`
- 覆盖层：`...\e12-detached\overlays\e12a0-baseline.yml`、`e12a-await1000.yml`、`e12b-detach2000.yml`、`e12c-detach200.yml`
- 汇总：`...\e12-detached\16_summary.json`
- 轮次事件与 marker：`...\e12-detached\runs\e12a0-baseline\probe\events.jsonl`；`...\runs\e12a-await1000\probe\events.jsonl`；`...\runs\e12b-detach2000\probe\events.jsonl` + `detached-marker.txt`；`...\runs\e12c-detach200\probe\events.jsonl` + `detached-marker.txt`
- 原始 stdout/stderr：`...\e12-detached\16_<轮次>_run.stdout.txt` / `16_<轮次>_run.stderr.txt`；打包/重装 `16_repack.*`、`16_reinstall.*`；目录准备 `16_dirs.*`
- 源码锚点（本地镜像）：`_probe\plugin\dsh-facts\src\@deepseek-ai\dsh\lib\profile-boot-C14i-8IN.js:12,21-25,46-57,309`；`_probe\plugin\dsh-facts\src\@deepseek-ai\dsh\node_modules\@deepseek-ai\dsh-headless\lib\index.js:362,375-381`
