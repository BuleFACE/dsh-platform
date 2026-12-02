# 07 DSH 0.2.3-alpha.3 事件接缝 PoC 报告

| 项 | 内容 |
| --- | --- |
| 日期 | 2026-11-30 |
| 目标 | 验证 canonical event backbone 的第一道技术门：alpha.3 插件加载、四类事件获取、NATS 回放和 AG-UI 投影 |
| 环境 | Debian 13.7 x86_64、Node 24.22.3、DSH 0.2.3-alpha.3、NATS 2.10.7 |
| 模型 | 本地 OpenAI 兼容 mock，不调用外部模型 |
| 结论 | **条件 Go**：核心接缝可用，可进入 bridge/C7/NATS 集成；生产前仍需补齐断连、审批、ARM64/麒麟验证 |

## 1 一句话结论

不需要改 DSH 引擎核心。alpha.3 可以通过 Cordis 插件同时获取 `session/event`、`agent/assistant-stream`、`subagent/start`、`subagent/end`，事件可写入 NATS JetStream 并幂等回放，真实事件可投影为 AG-UI 文本、工具和子智能体事件。

## 2 实际验证内容

### 2.1 alpha.3 Loader 与插件加载

- 在 VM 使用 Node 24.22.3 安装 `@deepseek-ai/dsh@0.2.3-alpha.3`。
- 通过 `--patch` 叠加本地 mock 模型和 PoC 事件接收插件。
- headless 正常退出，退出码 0，stderr 为空。
- 插件使用 `ctx.effect(() => ctx.on(...))` 注册，fiber dispose 时移除订阅。

### 2.2 四类真实事件

一次输入 `subagent` 的真实运行共采集 **84 条原始事件、2 个会话**：

| 事件来源 | 数量 | 关键内容 |
| --- | ---: | --- |
| `session/event` | 49 | turn/step、user/system/assistant message、tool call/result、request header/context、subagent catalog |
| `agent/assistant-stream` | 34 | start/chunk/end、文本增量、工具增量、usage、finish |
| `subagent/start` | 1 | runId、parentSessionId、child session id、provider |
| `subagent/end` | 1 | stopReason、lastAssistantMessage |

真实子智能体 `probe` 的 start/end 均被捕获，`subagentRunId` 与父会话归属正确。

### 2.3 NATS JetStream

- Stream：`DSH_SESSIONS`
- Subject：`dsh.session.<sessionId>.event`
- 发布：84 条
- 重复发布 1 条相同 `Nats-Msg-Id`
- Stream 实际消息数：84
- 回放：84 条
- 唯一 eventId：84
- 重复 eventId：0
- sequence 缺号：0
- 会话数：2

结论：Msg-Id 幂等、consumer 回放和 session 内连续 sequence 均通过。

### 2.4 AG-UI 投影

真实 alpha.3 事件转换为 canonical event 后，由 shared AG-UI projector 输出 **21 条 AG-UI 事件**：

- `RUN_STARTED` 1
- `TEXT_MESSAGE_START/CONTENT/END` 2/9/2
- `TOOL_CALL_START/ARGS/END/RESULT` 1/1/1/1
- `SUBAGENT_STARTED/FINISHED` 1/1
- `RUN_FINISHED` 1

验证结果：

- 文本增量可拼接。
- 工具调用通过 `toolCallId` 关联。
- 子智能体 start/end 成对。
- 工具参数按白名单输出。
- 子智能体 prompt 未泄漏到 AG-UI。

## 3 PoC 发现并修复的问题

### 3.1 assistant-stream 不能直接 JSON.stringify 整个 Agent 对象

首次真实运行时，sink 对 assistant-stream 报错：

```text
cannot get property "toJSON" without inject
```

原因：原始 hook payload 包含完整 Agent 对象，Agent 内部有依赖注入服务，不能作为 canonical payload 直接序列化。

修复：插件只保留稳定 Agent 身份 `{ id, sessionId }` 和完整 frame；文本、工具参数、工具结果不截断。插件 16 个测试和 build 均通过。

### 3.2 一次 DSH run 可能包含多个 turn

真实事件中根会话出现多个 `turn/start/turn/end`。不能把每个 `turn/end` 都映射为 `run.finished`，否则会提前终止 AG-UI run，并丢掉后续 subagent end。

PoC 转换器改为只把根会话最后一个 `turn/end` 映射为 `run.finished`。正式 canonicalizer 必须显式区分 turn 与 run 生命周期。

## 4 证据文件

目录：`poc-alpha3-evidence/`

- `events.ndjson`：84 条真实原始事件。
- `agui-events.ndjson`：21 条 AG-UI 投影事件。
- `nats-result.json`：NATS 幂等与回放结果。
- `dsh.out`：headless stdout。
- `dsh.err`：headless stderr。
- `mock.log`：mock 模型请求记录。

## 5 尚未验证

1. HTTP/SSE 客户端断连后，长生命周期 run 在真实 bridge 中继续执行；目前只有 RunSupervisor 单测。
2. 人工审批 `interrupt → command → resume → 继续` 的真实引擎闭环。
3. C7 snapshot＋delta 的实时分发和断线重连。
4. NATS 重启后的恢复与备份/RTO/RPO。
5. ARM64、麒麟 V10、离线安装和 k3s 环境。
6. 生产性能、背压、权限 ACL 和敏感字段全链路审计。

## 6 Go / No-Go

### Go 条件

- alpha.3 通过 headless Loader 加载插件：**通过**。
- session/assistant/subagent 四类事件可获取：**通过**。
- sourceSeq、turn/step、subagentRunId 可保留：**通过**。
- NATS 幂等、回放、sequence 连续：**通过**。
- AG-UI 文本、工具、子智能体投影：**通过**。
- 默认不泄漏 thinking、完整工具参数和内部 prompt：**部分通过，需继续做对抗测试**。

### No-Go / 改路线条件

- 若真实 bridge 断连仍会 kill run，且最小补丁无法解耦，则暂停 canonical 主链路接入。
- 若审批无法形成服务端 command/event，则 AG-UI 只做展示，不宣称支持人工恢复。
- 若 ARM64/麒麟无法加载插件或 NATS，则生产发布 No-Go。

## 7 下一步

1. 在 engine-bridge 接入事件存储接口和 RunSupervisor，保持 legacy 模式可回退。
2. 实现 NATS JetStream adapter，替换 PoC 内存/文件链路。
3. 实现 C7 snapshot＋delta 和 AG-UI SSE/WebSocket 出口。
4. 做一个真实高风险工具审批场景。
5. 本地 Debian 全部通过后，再一次性开麒麟 ARM64 云环境做生产兼容验证。
