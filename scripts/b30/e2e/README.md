# B30-I15 · 端到端验收脚本

把 B30 最小集整条链路串起来：compose 起栈 → 建服务账号 / 预设 → 插件配置回写 →
restart-required 重启池键进程 → MCP probe → SDK 第一轮事件流 → 同会话续接第二轮 →
逐步 PASS / FAIL / SKIP 汇总，末行一行机读结论。

> 口径来源：`docs/aaas/16-B30-B31-最小集运行与issue草案-v1.md` §4.3 I15、§8 风险 10/11、
> §1 裁决表；平台契约 `docs/contracts/b30-api-v1.md`；桥接 NDJSON 事件契约见
> `packages/engine-bridge/src/runner.ts` 与 `sdk-bridge.test.ts`。
>
> 本轮**回声 provider**（`DSH_ECHO_PROVIDER=1`，缺省即 1），不接真模型；接真模型的切换点见第 8 节。

## 1. 文件清单

| 文件 | 职责 | 依赖 |
|---|---|---|
| `e2e-run.mjs` | 主编排：步骤登记、参数校验、调用 CLI / probe / SDK driver、dump / 事件流 / 回放自检、汇总与机读结论 | Node 内置模块，零三方包 |
| `selfcheck-lib.mjs` | 自检纯函数库：四标记核对、`history=<n>` 解析、回放 sessionId / seq 连续性 / 收尾标记断言；不读写盘、不发网络请求 | Node 内置模块，零三方包 |
| `mcp-probe.mjs` | 独立 MCP 探针：`initialize` 握手 → `tools/list`，打印服务名 / transport / 连接态 / 工具总数 / 全部工具名；三态分别退出码 | Node 内置模块，零三方包 |
| `sdk_round.py` | SDK 单轮 / 续接驱动：打开会话 → 提交 turn → 收 NDJSON 事件 → 输出汇总 JSON（含 `historyCount`） | 标准库 + 仓内 `dsh_sdk`（可不装 wheel，用 `DSH_SDK_PATH` 指过去） |
| `README.md` | 本说明 | — |

## 2. 参数与环境变量

命令行参数优先于环境变量；缺省值对齐 compose 单机编排（`deploy/compose/docker-compose.yml`）。

| 变量 / 参数 | 缺省 | 含义 | 敏感 |
|---|---|---|---|
| `DSH_BASE_URL` / `--base-url` | `http://127.0.0.1:3100` | platform-core 地址 | 否 |
| `DSH_BRIDGE_URL` / `--bridge-url` | `http://127.0.0.1:8100` | engine-bridge 地址 | 否 |
| `DSH_COMPOSE_FILE` | `deploy/compose/docker-compose.yml` | compose 文件路径（相对仓根） | 否 |
| `DSH_COMPOSE_PROJECT` | `dsh-b30` | compose 项目名 | 否 |
| `DSH_COMPOSE_SKIP` | `0` | `1` = 栈已在运行，跳过 compose 起栈 / 重启（k3s `dsh23` 形态用这个） | 否 |
| `DSH_ORG` | `org-a` | 服务账号所属组织 | 否 |
| `DSH_AGENT_NAME` | （空，全量覆盖） | 本轮 agent 名；给了就**完全覆盖**缺省名，不参与 suffix 组装 | 否 |
| `DSH_AGENT_SUFFIX` | （空） | 缺省名 `e2e-agent-b30-<suffix>` 的 suffix 显式值；解析顺序：本变量 → `IMAGE_TAG` 去 `b30-` 前缀前 7 位 → 仓内 HEAD 短 sha（无 `.git` 跳过）→ `local` | 否 |
| `IMAGE_TAG` | （空） | 测试镜像 tag（形如 `b30-d1fda7b`）；未给 `DSH_AGENT_SUFFIX` 时取去前缀后前 7 位作 suffix | 否 |
| `DSH_AGENT_FROM` | `tool-assisted` | 内置模板（`workspace` / `tool-assisted`） | 否 |
| `DSH_PLUGIN_NAME` | `mcp-kb` | 插件条目名 | 否 |
| `DSH_PLUGIN_PACKAGE` | `@deepseek-ai/dsh-mcp-client` | 插件包名 | 否 |
| `DSH_ECHO_PLUGIN_NAME` | `local-echo` | 预设声明的回声 provider 插件条目名；模板预设不带，必须由预设显式声明 | 否 |
| `DSH_ECHO_PLUGIN_PATH` | `/app/runtime/dsh/plugins/llm-echo.mjs` | 回声插件闭包内**绝对路径**；相对路径会被渲染器打进 `unrendered[]`，不进 `- insert:` | 否 |
| `DSH_MCP_NAME` | `demo-mcp` | probe 展示用服务名 | 否 |
| `DSH_MCP_TRANSPORT` | `streamable-http` | 预设条目 transport：`stdio` / `streamable-http`；旧值 `http` 在 00-config 自检阶段即报错并提示改用 `streamable-http`，不静默接受 | 否 |
| `DSH_MCP_URL` | `http://127.0.0.1:8300/mcp` | streamable-http transport 的 MCP 端点 URL；缺省指向 compose 内 `mcp-demo` 演示占位服务（B30-I20，不是 MCP 本体） | 否 |
| `DSH_MCP_COMMAND` / `DSH_MCP_ARGS` | （空） | stdio transport 的命令与逗号分隔参数 | 否 |
| `DSH_PYTHON` | （空） | SDK driver（`sdk_round.py`）解释器显式路径；缺省探测顺序 `DSH_PYTHON` → `python3` → `python`，都没有则 07/08 判 `NO_PYTHON` | 否 |
| `DSH_ECHO_PROVIDER` | `1` | 回声 provider 开关；取值 `1/0/true/false` | 否 |
| `DSH_INTERNAL_TOKEN` | （空） | 内部令牌：仅 `/internal/*` 内部面认 `X-Internal-Token`（turn 回流等）；**v1 业务面（`/v1/agents`、`/v1/presets` 等）只认 Bearer**，内部令牌不能替代 login 跑通 03/03b/04 | **是**，不入日志 / 回执 |
| `BOOTSTRAP_CLIENT_ID` / `DSH_CLIENT_ID` | （空） | 服务凭据登录 clientId；给了就由 `02b-login` 先 `dsh login` 落平台令牌 | 否 |
| `BOOTSTRAP_CLIENT_SECRET` / `DSH_CLIENT_SECRET` | （空） | 服务凭据登录 clientSecret；只经子进程环境 / 命令行传，回执日志不回显 | **是**，不入日志 / 回执 |
| `DSH_SCOPE` | `agent:rw,preset:rw` | 服务凭据登录申请的 scope（必须落在该 client 的白名单内） | 否 |
| `DSH_TIMEOUT` | `30000` | 单次 HTTP 超时毫秒 | 否 |
| `DSH_CLI_BIN` / `DSH_CLI_ARGS` | `dsh` / 空 | CLI 入口覆盖；未装 wheel 时可设 `DSH_CLI_BIN=python`、`DSH_CLI_ARGS=-m,dsh_cli.__main__` | 否 |
| `DSH_E2E_WORKDIR` | 系统临时目录 `dsh-b30-e2e` | 两轮事件汇总 JSON 落盘目录（默认在 OS 临时目录，不在仓内落产物） | 否 |
| `DSH_E2E_PATCH_FILE` | — | dump 自检显式指定的渲染产物 YAML（宿主路径）；缺省先取桥 `/tmp/dsh-patches` 最新产物，再兜底合成夹具 | 否 |
| `DSH_E2E_SESSION_ID` | — | 事件流 / 回放自检显式指定会话 ID（破坏验证时指向不存在会话）；缺省用 07 拿到的 sessionId | 否 |
| `DSH_NATS_URL` | `nats://127.0.0.1:4222` | NATS 地址（CLI 路径探活 / stream 信息用） | 否 |
| `DSH_EVENT_STREAM` | `DSH_SESSIONS` | 会话事件 JetStream 流名（组织事件流 `ORG_EVENTS` 归 I28b） | 否 |
| `DSH_BRIDGE_CONTAINER` | `dsh-engine-bridge` | dump 自检 `docker exec` 目标容器 | 否 |
| `DSH_NATS_CONTAINER` | `dsh-nats` | NATS CLI 探测容器（容器内无 `nats` CLI 时自动回退桥 events 接口） | 否 |
| `DSH_E2E_DUMP_HOME` | `/tmp/dsh-i26-home` | dump 自检给闭包的临时 `DSH_HOME`（不碰真机 `DSH_HOME`） | 否 |

> 凭据纪律：`DSH_INTERNAL_TOKEN`、门户令牌只从环境 / 本地凭据目录读取；脚本回显命令行时
> 不拼接任何令牌值，回执与日志里只写变量名。

## 3. 本机 dry-run（不连真机、不起子进程）

本机没有 docker / kubectl / gh / alpha.3 二进制，**真机端到端不在本机跑**；dry-run 只做参数
校验并打印将要执行的命令序列，退出码反映参数是否合法。

```powershell
# 在仓库根目录下（任意路径，脚本按自身位置定位）
node scripts/b30/e2e/e2e-run.mjs --dry-run
```

- 参数合法：末行 `E2E_DRYRUN=OK`，退出码 0。
- 参数 / 配置非法：末行 `E2E_DRYRUN=CONFIG_FAIL`，退出码 2。

probe 也可独立单跑（dry-run 不触发它；此处仅示例用法）：

```powershell
node scripts/b30/e2e/mcp-probe.mjs --service demo-mcp --transport http --url http://127.0.0.1:8300/mcp
```

## 4. 测试 VM 实跑

### 4.1 前置检查

1. **先看盘**：`df -h`。根盘可用低于 30G 即停（草案 §4.2 镜像口径；VM 上单盘承载
   docker + containerd + 仓库），不要在盘紧时拉镜像。
2. **镜像来源**：三枚自建镜像全部取 `-test` 仓库名（`platform-core-test` /
   `engine-bridge-test` / `dsh-runtime-test`），tag `b30-<提交号前 7 位>`；VM 只拉取，
   不构建、不打 tag、不 push。
3. **compose 端口**（宿主侧）：platform-core `3100`、engine-bridge `8100`、
   mongo `27017`、nats `4222`、postgres `5432`。
4. **凭据注入**：参照 `deploy/compose/compose.env.example` 备好 `.env`；e2e 进程另需
   `DSH_INTERNAL_TOKEN`（与桥 `DSH_INTERNAL_TOKEN` 同一值）。
5. **CLI 登录（03/03b/04 的唯一通路）**：编排 `02b-login` 步骤在 03 之前用
   `BOOTSTRAP_CLIENT_ID/SECRET`（或 `DSH_CLIENT_ID/SECRET`）跑 `dsh login`，把平台令牌落到本地凭据目录。
   03 / 03b / 04 打的是 v1 业务面，只认 Bearer 平台令牌；**内部令牌兜底只对 `/internal/*` 内部面有效，
   不能替代 login 跑通这三步**。未给服务凭据时 `02b-login` 记 SKIP，后续 v1 步骤仍会因 401/403 收口为鉴权失败，
   不要把它误读成"没凭据也能建 agent / 写插件"。未装 Python wheel 时把
   `clients/python/dsh-sdk`、`clients/python/dsh-cli` 加进 `PYTHONPATH`，或用
   `DSH_CLI_BIN=python` + `DSH_CLI_ARGS=-m,dsh_cli.__main__`。
6. **SDK 路径**：driver 用 `DSH_SDK_PATH=clients/python/dsh-sdk` 指向仓内包即可，不必安装。

> **鉴权口径（复跑前必读）**：两套令牌各管一面，不互通。
>
> - **平台令牌（Bearer）**：`02b-login` 用服务凭据换得、落本地凭据目录；`/v1/agents`、`/v1/presets`
>   等 v1 业务面只认它。03 建 agent、03b 读明细、04 写插件 **只能**走这条路。
> - **内部令牌（`X-Internal-Token`）**：只被 `/internal/*` 内部面接受（turn 回流、内部读预设等）；
>   CLI 在本地无平台凭据时会拿它兜底发请求，但 v1 业务面收到内部头仍回 401/403，**不能**替代 login 跑通 04。

### 4.2 起栈与执行

```bash
# 1) 起栈（在 deploy/compose/ 下，或直接用编排文件路径）
docker compose -f deploy/compose/docker-compose.yml -p dsh-b30 up -d
docker compose -f deploy/compose/docker-compose.yml -p dsh-b30 ps

# 2) 跑端到端（真机模式）
export DSH_BASE_URL=http://127.0.0.1:3100
export DSH_BRIDGE_URL=http://127.0.0.1:8100
export DSH_INTERNAL_TOKEN=<内部令牌，不回显>
export DSH_ECHO_PROVIDER=1
node scripts/b30/e2e/e2e-run.mjs --run
```

若 VM 上走 k3s 命名空间 `dsh23`（而非 compose），栈已在集群内：

```bash
export DSH_COMPOSE_SKIP=1
node scripts/b30/e2e/e2e-run.mjs --run
```

### 4.3 每步期望输出与失败判读

| 步骤 | PASS 判据 | FAIL 判据 | SKIP 条件 |
|---|---|---|---|
| `00-config` | 地址可解析、transport 合法（`stdio` / `streamable-http`；`http` 报废弃并提示改名）、回声开关取值合法、run 模式有内部令牌 | 任一配置非法 | — |
| `01-health` | platform-core 与 bridge `/healthz` 均 200 | 任一健康端点非 200 / 不可达 | — |
| `02-compose-up` | `compose up -d` 退出码 0，`ps` 六服务在列 | 起栈非零退出 | `DSH_COMPOSE_SKIP=1` |
| `02b-login` | `dsh login` 退出码 0，本地凭据目录落平台令牌 | login 非零退出 | 未给服务凭据 clientId/secret（此后 v1 步骤只能 401/403 收口；内部令牌不覆盖 v1 面） |
| `03-agent-create` | 先 `agent ls` 按同名探测：命中复用其 `agentId`（`AGENT_REUSED=<id>`）；未命中才创建（`AGENT_CREATED=<id>`，`--from` 落 draft 预设并绑定 presetId）。平台列表契约只认 `orgId` 查询参数，取回后在内存按 `name` 精确匹配 | ls / create 非零退出 / 无 agentId | — |
| `03b-agent-show` | 详情回带 `presetId`，且回读 `agentId` 与创建一致 | show 非零 / 响应非 JSON / agentId 不一致 / 未带 presetId | — |
| `04-plugin-set` | 用 03b 回读的 presetId 回写 MCP 条目成功：`@deepseek-ai/dsh-mcp-client`，`serverName=mcp-kb`，`transport=streamable-http`，`url=http://127.0.0.1:8300/mcp` | CLI 非零退出 / 03b 未回读到 presetId | — |
| `04b-plugin-echo` | 用同一 presetId 回写回声插件条目：`local-echo`，package=闭包内绝对路径 `/app/runtime/dsh/plugins/llm-echo.mjs`，`config.mode=echo`；模板预设不带回声脚本，**必须由预设显式声明**，否则渲染产物无 `llm-echo.mjs` 行 | CLI 非零退出 / 03b 未回读到 presetId / 包名写成相对路径 | — |
| `05-restart-pool` | bridge 重启后有界轮询 `/healthz`（200ms 间隔、30s 上限）拿到 200 | 重启非零 / 30s 上限内非 200（报最后状态码与探测次数，判据不放宽） | compose 跳过形态 |
| `06-mcp-probe` | probe 退出码 0，工具数 > 0 | 退出码 1（连不上）/ 2（0 工具）/ 3（配置错） | 不允许 SKIP：probe 未拿到工具整体判 FAIL |
| `07-round-1` | driver 退出码 0 且汇总 JSON 可解析；事件数 > 0、类型全在白名单；出现收尾事件（`final` / `stream.done` / `turn/end`）；桥容器 `/tmp/dsh-patches/*.yml` 至少列出一份产物；桥日志命中 `预设解析命中 via=agent` / `via=direct` / `mount=skipped reason=platform-id`。**mount 成功不再是判据**（I42：平台标识跳过引擎 mount、只走 patch 渲染），桥返回的 mount 状态文本只在 detail 如实带出，不参与判定 | 无可用 Python 解释器 → `NO_PYTHON`；driver 非零退出 / 汇总 JSON 不可解析；无事件 / 未知事件类型 / 缺收尾事件；产物目录列不出 yml → `DUMP_PATCH_DIR_MISSING`；桥日志未命中预设链路 → `BRIDGE_PRESET_LOG_MISSING` | — |
| `event-stream`（I26′） | `DSH_SESSIONS` 流内可取到本会话事件（回放事件数 > 0，且至少一条 `sessionId` 与 07 一致） | 流内取不到本会话事件 / 404 / 空流 → `EVENT_STREAM_EMPTY`；无会话 ID 同样判 FAIL，不降级 SKIP | — |
| `replay-assert`（I26′） | 末条 `sessionId` 一致；业务 `sequence` 从 0 连续无洞；回放含本轮收尾标记（`run.finished` / `turn/end` / `status.phase=turn_end` / `step.finished:phase=final` / legacy `final`） | `SESSION_MISMATCH` 归属不一致；`SESSION_SEQ_GAP` seq 断洞；`TURN_END_MISSING` 看不到收尾；`EVENT_STREAM_EMPTY` 回放为空 | — |
| `08-round-2-resume` | 打印两轮 `history` 计数，且第二轮**严格等于第一轮 + 2**（B30-I43：第二轮 messages = 第一轮 messages + 第一轮 assistant 回复 + 第二轮 user 消息）。**不再断言第二轮回带第一轮标记词**——回声 provider 按契约只回声最后一条真实 user 输入，该判据必然 FAIL，属证据选错 | `HISTORY_MISSING` 第一轮取不到 `history=<n>`；`HISTORY_MARKER_UNPARSEABLE` 第二轮 `finalText` 取不到计数；`HISTORY_NOT_INCREMENTED` 两轮都有计数但未按 +2 | 第一轮无 sessionId |
| `dump-selfcheck`（I26） | 渲染产物喂闭包 `--dump-config`，四标记全部命中并逐条打印命中行 | 产物目录 / 文件不存在或投递失败 → `DUMP_PATCH_DIR_MISSING`；任一标记缺失 → `DUMP_MARK_MISSING:<标记名>`（不是 SKIP、不是 warn）；无 docker / 闭包路径 → `DUMP_CHECK_UNAVAILABLE` | — |

### 4.4 退出码

| 码 | 含义 |
|---|---|
| 0 | 全部步骤 PASS（dry-run 为参数合法） |
| 1 | run 模式存在 FAIL 步骤 |
| 2 | dry-run 参数 / 配置非法 |

末行机读结论：

- dry-run：`E2E_DRYRUN=OK` 或 `E2E_DRYRUN=CONFIG_FAIL`
- run：`E2E_RESULT=PASS passed=<n> failed=<n> skipped=<n>` 或 `E2E_RESULT=FAIL ...`

### 4.5 错误码判读表

**产品侧终态码**（桥 / 平台 NDJSON 或 HTTP 响应；e2e 读到即如实记录，不顺手改产品代码）：

| 错误码 / 字样 | 含义 | 出处口径 |
|---|---|---|
| `PRESET_NOT_FOUND` | 预设不存在：解析器未装配 / 查不到 manifest；带预设会话 fail-loud 收尾，不静默跑无预设；平台侧绑定预设不存在回 404 | `runner.ts` / `preset.controller.ts` |
| `PRESET_SOURCE_UNAUTHORIZED` | 预设源鉴权失败：401 / 403，内部令牌未被平台接受 | `preset-resolver-http.ts` |
| `PRESET_SOURCE_UNAVAILABLE` | 预设源不可用：5xx、网络错、超时、200 非 JSON；不静默降级成无预设 | `preset-resolver-http.ts` |
| `NO_ADAPTER` | 闭包以 headless 形态喂 SDK `initialize`：一次性任务 app 无适配器，宿主应改用 `dsh-sdk-app` 形态 profile | 闭包侧适配器缺失终态 |
| `session "…" already exists` | 重复建同名会话（会话冲突）；会话直 query 原样回传该字样 | `preset.ts` 冲突识别正则 |

**e2e 自检内部码**（本条脚本自己的断言失败码，打印在 FAIL 步骤 `code=` 行）：

| 错误码 | 含义 | 对应步骤 |
|---|---|---|
| `DUMP_PATCH_DIR_MISSING` | 产物目录 / 文件不存在，或宿主产物 `docker cp` 投递进桥容器失败（容器内产物目录缺失）；与「目录在但缺标记」拆开，不混报 | `dump-selfcheck` |
| `DUMP_MARK_MISSING` | 产物已喂进闭包 dump，但输出缺四标记之一；detail 列出缺失标记名 | `dump-selfcheck` |
| `EVENT_STREAM_EMPTY` | 流内取不到本会话事件（404 / 空流 / 无会话 ID） | `event-stream` / `replay-assert` |
| `SESSION_MISMATCH` | 回放事件会话归属与 07 会话不一致，或末条 sessionId 不符 | `replay-assert` |
| `SESSION_SEQ_GAP` | 业务 `sequence` 断洞（非从 0 连续） | `replay-assert` |
| `TURN_END_MISSING` | 回放事件中看不到本轮收尾标记 | `replay-assert` |
| `HISTORY_MISSING` | 第一轮回声帧取不到 `history=<n>` 计数 | `08-round-2-resume` |
| `HISTORY_MARKER_UNPARSEABLE` | 第二轮 `finalText` 解析不到 `history=<n>` 计数（B30-I43 新增，与「取到了但没涨到 +2」分开报） | `08-round-2-resume` |
| `HISTORY_NOT_INCREMENTED` | 两轮都取到计数，但 `history2 !== history1 + 2`（B30-I43 收紧为严格 +2） | `08-round-2-resume` |
| `NO_PYTHON` | 07 / 08 探测不到可用 Python 解释器（`DSH_PYTHON` → `python3` → `python` 均不可用）；detail 列出探测过的候选 | `07-round-1` / `08-round-2-resume` |
| `BRIDGE_PRESET_LOG_MISSING` | 桥日志未命中预设链路（`via=agent` / `via=direct` / `mount=skipped reason=platform-id` 均未见），或桥日志不可取 | `07-round-1` |
| `DUMP_CHECK_UNAVAILABLE` | 执行手段不可用：本机无 docker 且未配置本地闭包路径，dump 自检无法起闭包（区别于产物目录缺失） | `dump-selfcheck` |

## 5. MCP probe 三态判据（风险 10 照妖镜）

`failOnStartupError=false` 时，MCP 地址错 / 连不上不会报错，只会静默“零工具”。probe 必须
把三种情况分开，不许笼统写成 FAIL：

| 结果 | 字样 | 退出码 | 含义 |
|---|---|---|---|
| ① 连不上 / 启动失败 | `RESULT=CONNECT_FAIL` | 1 | 拉起子进程失败、HTTP 非 2xx、握手异常、超时 |
| ② 连上但 0 工具 | `RESULT=ZERO_TOOLS` | 2 | `tools/list` 正常返回，工具数组为空 |
| ③ 正常有工具 | `RESULT=OK` | 0 | 工具数 > 0，全部工具名逐名打印 |
| 探针自身用法错 | `CONFIG_ERROR` | 3 | 缺 URL / 缺命令 / transport 非法（不算远端问题） |

e2e 主脚本把 probe 作为**必经步骤**：probe 未拿到工具（①②③ 之外或 ①②）整体判 FAIL，
不是 SKIP。

## 5.1 B30-I26 自检口径

### 5.1.1 dump-config 四标记

`dump-selfcheck` 把当前轮渲染产物喂给闭包 `--dump-config`（桥容器内
`node /app/runtime/dsh/lib/bin.js --profile sdk --patch <产物> --dump-config`，
`DSH_HOME` 指向临时目录，不碰真机 `DSH_HOME`），在 dump 输出里核对四个标记，**缺一即 FAIL**：

| 标记 | 对应产物行（I25 渲染形状） |
|---|---|
| `dsh-sdk-jsonrpc-server` | SDK JSON-RPC 宿主 bundle |
| `dsh-mcp-client` | MCP 客户端插件包 `@deepseek-ai/dsh-mcp-client`（`serverName=mcp-kb`） |
| `llm-echo.mjs` | 回声本地脚本 `/app/runtime/dsh/plugins/llm-echo.mjs`；**由预设显式声明的 `local-echo` 条目渲染**（04b）。`tool-assisted` 模板只带 `@dsh/plugin-memory`（普通 npm → `unrendered[]`），不显式声明就不会有这行 |
| `agent-preset-registry` | 预设注册表启用覆盖行（`disabled: false`） |

产物来源顺序：`DSH_E2E_PATCH_FILE` 指定文件 → 桥容器 `/tmp/dsh-patches` 最新一份 →
按 I25 形状合成的兜底夹具（**仅用于验证 dump 自检机制，不冒充真机渲染结果**）。

### 5.1.2 事件流落盘断言（`event-stream`）

断的是 **NATS JetStream 流里真落了事件**，不是桥对外吐给 driver 的 NDJSON 行数。读取路径：

1. 若宿主 / `DSH_NATS_CONTAINER` 内存在 `nats` CLI：`nats stream info DSH_SESSIONS` 读流级消息数；
2. 否则回退桥既有 events 接口 `GET /v1/sessions/:sid/events`（带 `X-Internal-Token`）。
   `DSH_EVENT_STORE=nats` 时该接口经 JetStream 消费者从流里回放，不是桥进程内 NDJSON 缓存。

断言：回放事件数 > 0，且至少一条 `sessionId` 与 07 会话一致；取不到即 FAIL，码 `EVENT_STREAM_EMPTY`。

### 5.1.3 回放断言（`replay-assert`）

- **归属**：回放事件不得落到别的会话；末条 `sessionId` 必须与 07 会话一致，否则 `SESSION_MISMATCH`。
- **连续性**：业务 `sequence` 从 0 起连续，跳号 / 重复即 `SESSION_SEQ_GAP`。
- **收尾标记**：回放内容里必须能看到本轮收尾（`turn/end` 语义），命中任一即算：
  `run.finished`（`outcome=finished`）、`turn/end`、`status.phase=turn_end`、
  `step.finished:phase=final`、legacy `final`、`reason.kind=completed`；都看不到即 `TURN_END_MISSING`。

### 5.1.4 破坏验证（防假绿）

- **dump 缺标记**：把产物里 `dsh-mcp-client` 段注释掉再喂 dump → 自检必须退出码 ≠ 0，
  且 stdout 报出缺失标记名 `dsh-mcp-client`（`DUMP_MARK_MISSING`）。
- **产物目录缺失**：显式 `--patch-file` 指向不存在文件，或桥侧 `/tmp/dsh-patches` 无产物、
  宿主产物 `docker cp` 投递失败 → 退出码 ≠ 0，码 `DUMP_PATCH_DIR_MISSING`，不得混入
  `DUMP_MARK_MISSING` 或 `DUMP_CHECK_UNAVAILABLE`。
- **空流**：`--session-id <不存在会话>` 跑 `event-stream` / `replay-assert` → 退出码 ≠ 0，
  stdout 含 `EVENT_STREAM_EMPTY`。
- **纯函数干跑**：`node e2e-run.mjs --self-test` 不连真机，复核四标记核对、history 解析、
  回放连续 / 断洞 / 空流三组断言口径，以及 B30-I35 的 agent 名 / suffix 解析、同名复用匹配、
  dump 三阶段失败码归类；B30-I38 另覆盖 Python 探测顺序、transport 枚举（`http` 拒绝并提示改名）、
  07 断言分类（收尾有 / 无、产物在 / 不在、桥日志命中 / 不命中），末行 `SELFTEST=OK`。

## 6. 回声 provider → 真模型切换

本轮 `DSH_ECHO_PROVIDER=1`：运行时回声应答，不连真模型。切换到真模型属 B31-K03/K04 范围，
在 e2e 脚本里**只改一处口径**：

1. 取消 / 置零回声开关：`DSH_ECHO_PROVIDER=0`；
2. 预设 `model` 选择既有路由下的模型名（D-6：预设只选 route 下 model，密钥只存变量引用）；
3. 提供方凭据经桥透传白名单注入（compose `DSH_BRIDGE_PASSTHROUGH_ENV` 口径），脚本本身
   不读取、不记录、不回显密钥值。

> 真模型行为（超时、长轮次、子智能体）到 B31-K04 才暴露；本轮回声用例不代表真模型质量。

## 7. 已知缺口与边界

- B30-I19 后，`GET /v1/agents/:id` 详情回带 `presetId`、`PUT /v1/presets/:id` 回写均已落地；
  03b 回读断言与 04 回写不再因拿不到 presetId 而 SKIP。组织 / 权限 / 多预设绑定语义归 B31。
- 白名单：本条只新增 / 改 `scripts/b30/e2e/**`，回执入 `docs/reviews/B30-I26-回执.md`；不改
  `packages/**`、`clients/**`、`deploy/**` 任何产品代码。
- 不构建镜像、不碰 `main` / tag / 生产 `192.168.11.50` / `.47`；PR 阶段不触发镜像构建。
- 进程内 restarter 回执（`restarted` / `not-in-pool`）是桥内部观测面，外部脚本不可见；
  `not-in-pool` 时下次 acquire 冷启动读新 patch，脚本不自造旁路拉起（I10 口径）。
- 风险 11：MCP 服务随常驻进程被同组合多会话共用，做不到按用户差异化授权；本条不处理。
- **B30-I20 追加**：缺省 `DSH_MCP_URL` 指向 compose 内 `mcp-demo` 演示占位服务（`deploy/compose/mcp-demo/`），
  该服务**不是 MCP 本体**，不做鉴权 / 审计；k3s 形态无此容器时须经 `DSH_MCP_URL` 显式覆盖。
  另修 `sdk_round.py` resume 分支漏传 `user_id`（照 run 分支取同一 principal）。
- **B30-I26 边界**：旧镜像（桥侧未含 I24/I25 渲染改动）上，桥 `/tmp/dsh-patches` 产物形状
  仍为 I09/I18 旧版，四标记必然不全；此时 `dump-selfcheck` 如实 FAIL，不用合成夹具顶替真机结果。
  真机 07 跑通后的事件流落盘 / 回放 / history 递增断言，须待含 I24/I25/I27 改动的新镜像复验。
- **B30-I38 口径**：driver 解释器按 `DSH_PYTHON` → `python3` → `python` 探测（不硬编 `python3`）；
  07 判据为「patch 产物在 + 桥日志命中预设链路 + 会话有收尾事件」，**不再断言引擎 mount 成功**
  （I42：`agt_`/`ps_` 平台标识跳过 mount、只走 patch 渲染）；mount 状态文本仅在 detail 如实带出。
