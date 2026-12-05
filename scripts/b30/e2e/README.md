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
| `e2e-run.mjs` | 主编排：步骤登记、参数校验、调用 CLI / probe / SDK driver、汇总与机读结论 | Node 内置模块，零三方包 |
| `mcp-probe.mjs` | 独立 MCP 探针：`initialize` 握手 → `tools/list`，打印服务名 / transport / 连接态 / 工具总数 / 全部工具名；三态分别退出码 | Node 内置模块，零三方包 |
| `sdk_round.py` | SDK 单轮 / 续接驱动：打开会话 → 提交 turn → 收 NDJSON 事件 → 输出汇总 JSON | 标准库 + 仓内 `dsh_sdk`（可不装 wheel，用 `DSH_SDK_PATH` 指过去） |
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
| `DSH_AGENT_NAME` | `e2e-agent` | 本轮 agent 名 | 否 |
| `DSH_AGENT_FROM` | `tool-assisted` | 内置模板（`workspace` / `tool-assisted`） | 否 |
| `DSH_PLUGIN_NAME` | `mcp-kb` | 插件条目名 | 否 |
| `DSH_PLUGIN_PACKAGE` | `@deepseek-ai/dsh-mcp-client` | 插件包名 | 否 |
| `DSH_MCP_NAME` | `demo-mcp` | probe 展示用服务名 | 否 |
| `DSH_MCP_TRANSPORT` | `http` | probe 连接方式：`http` / `stdio` | 否 |
| `DSH_MCP_URL` | `http://127.0.0.1:8300/mcp` | http transport 的 MCP 端点 URL；缺省指向 compose 内 `mcp-demo` 演示占位服务（B30-I20，不是 MCP 本体） | 否 |
| `DSH_MCP_COMMAND` / `DSH_MCP_ARGS` | （空） | stdio transport 的命令与逗号分隔参数 | 否 |
| `DSH_ECHO_PROVIDER` | `1` | 回声 provider 开关；取值 `1/0/true/false` | 否 |
| `DSH_INTERNAL_TOKEN` | （空） | 内部令牌：仅 `/internal/*` 内部面认 `X-Internal-Token`（turn 回流等）；**v1 业务面（`/v1/agents`、`/v1/presets` 等）只认 Bearer**，内部令牌不能替代 login 跑通 03/03b/04 | **是**，不入日志 / 回执 |
| `BOOTSTRAP_CLIENT_ID` / `DSH_CLIENT_ID` | （空） | 服务凭据登录 clientId；给了就由 `02b-login` 先 `dsh login` 落平台令牌 | 否 |
| `BOOTSTRAP_CLIENT_SECRET` / `DSH_CLIENT_SECRET` | （空） | 服务凭据登录 clientSecret；只经子进程环境 / 命令行传，回执日志不回显 | **是**，不入日志 / 回执 |
| `DSH_SCOPE` | `agent:rw,preset:rw` | 服务凭据登录申请的 scope（必须落在该 client 的白名单内） | 否 |
| `DSH_TIMEOUT` | `30000` | 单次 HTTP 超时毫秒 | 否 |
| `DSH_CLI_BIN` / `DSH_CLI_ARGS` | `dsh` / 空 | CLI 入口覆盖；未装 wheel 时可设 `DSH_CLI_BIN=python`、`DSH_CLI_ARGS=-m,dsh_cli.__main__` | 否 |
| `DSH_E2E_WORKDIR` | 系统临时目录 `dsh-b30-e2e` | 两轮事件汇总 JSON 落盘目录（默认在 OS 临时目录，不在仓内落产物） | 否 |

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
| `00-config` | 地址可解析、transport 合法、回声开关取值合法、run 模式有内部令牌 | 任一配置非法 | — |
| `01-health` | platform-core 与 bridge `/healthz` 均 200 | 任一健康端点非 200 / 不可达 | — |
| `02-compose-up` | `compose up -d` 退出码 0，`ps` 六服务在列 | 起栈非零退出 | `DSH_COMPOSE_SKIP=1` |
| `02b-login` | `dsh login` 退出码 0，本地凭据目录落平台令牌 | login 非零退出 | 未给服务凭据 clientId/secret（此后 v1 步骤只能 401/403 收口；内部令牌不覆盖 v1 面） |
| `03-agent-create` | 响应带回 `agentId`（`--from` 落 draft 预设并绑定 presetId） | CLI 非零退出 / 无 agentId | — |
| `03b-agent-show` | 详情回带 `presetId`，且回读 `agentId` 与创建一致 | show 非零 / 响应非 JSON / agentId 不一致 / 未带 presetId | — |
| `04-plugin-set` | 用 03b 回读的 presetId 回写插件条目成功 | CLI 非零退出 / 03b 未回读到 presetId | — |
| `05-restart-pool` | bridge 重启后健康探测 200 | 重启非零 / 重启后不健康 | compose 跳过形态 |
| `06-mcp-probe` | probe 退出码 0，工具数 > 0 | 退出码 1（连不上）/ 2（0 工具）/ 3（配置错） | 不允许 SKIP：probe 未拿到工具整体判 FAIL |
| `07-round-1` | 事件数 > 0；类型全在白名单；存在 `final` / `stream.done` | 无事件 / 未知事件类型 / 缺收尾事件 | — |
| `08-round-2-resume` | 第二轮回复回带第一轮标记词，上下文延续 | 无事件 / 未回带标记词 | 第一轮无 sessionId |

### 4.4 退出码

| 码 | 含义 |
|---|---|
| 0 | 全部步骤 PASS（dry-run 为参数合法） |
| 1 | run 模式存在 FAIL 步骤 |
| 2 | dry-run 参数 / 配置非法 |

末行机读结论：

- dry-run：`E2E_DRYRUN=OK` 或 `E2E_DRYRUN=CONFIG_FAIL`
- run：`E2E_RESULT=PASS passed=<n> failed=<n> skipped=<n>` 或 `E2E_RESULT=FAIL ...`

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
- 白名单：本条只新增 `scripts/b30/e2e/**` 与 `docs/reviews/B30-I15-回执.md`；不改
  `packages/**`、`clients/**`、`deploy/**` 任何产品代码。
- 不构建镜像、不碰 `main` / tag / 生产 `192.168.11.50` / `.47`；PR 阶段不触发镜像构建。
- 进程内 restarter 回执（`restarted` / `not-in-pool`）是桥内部观测面，外部脚本不可见；
  `not-in-pool` 时下次 acquire 冷启动读新 patch，脚本不自造旁路拉起（I10 口径）。
- 风险 11：MCP 服务随常驻进程被同组合多会话共用，做不到按用户差异化授权；本条不处理。
- **B30-I20 追加**：缺省 `DSH_MCP_URL` 指向 compose 内 `mcp-demo` 演示占位服务（`deploy/compose/mcp-demo/`），
  该服务**不是 MCP 本体**，不做鉴权 / 审计；k3s 形态无此容器时须经 `DSH_MCP_URL` 显式覆盖。
  另修 `sdk_round.py` resume 分支漏传 `user_id`（照 run 分支取同一 principal）。
