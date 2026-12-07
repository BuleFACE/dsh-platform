# B30-I28b · 主动链真机冒烟脚本（issue #143）

管家主动链四步验收的可复跑脚本：投组织事件 → 流内查到事件 → `wake_log` 到终态 → 管家会话两轮齐备。
面向「新镜像起来后一条命令复跑」设计：参数化、不泄漏密钥、失败原因可判读；不在旧镜像上凑 PASS。

## 1. 文件清单

| 文件 | 职责 | 依赖 |
|---|---|---|
| `butler-smoke.mjs` | 四步编排：配置校验、事件注入、流查找、`wake_log` 轮询、会话轮次断言；每步打 `STEP=.. RESULT=PASS\|FAIL\|SKIP detail=..`，末行机读总判 `BUTLER_SMOKE=OK\|FAIL ...` | Node 内置模块，零三方包 |
| `README.md` | 本说明 | — |

## 2. 参数与环境变量

命令行参数优先于环境变量；缺省值对齐 compose 单机编排。

| 变量 / 参数 | 缺省 | 含义 | 敏感 |
|---|---|---|---|
| `DSH_BASE_URL` / `--base-url` | `http://127.0.0.1:3100` | platform-core 地址 | 否 |
| `DSH_ORG` / `--org` | `org-a` | 事件所属组织 | 否 |
| `DSH__EVENTS__TOKEN`（兼容 `DSH_EVENTS_TOKEN`） | （空） | `/v1/events` 注入端点 Bearer 静态令牌 | **是**，不入日志 / 回执 |
| `DSH__ARCHIVE__INTERNALTOKEN`（兼容回落 `DSH_INTERNAL_TOKEN`，回落打 DEPRECATION 警告） | （空） | 桥内部令牌（`X-Internal-Token`），内部会话面口径 | **是**，不入日志 / 回执 |
| `BUTLER_SMOKE_C7_TOKEN` → `DSH__C7__INTERNALTOKEN` → `DSH_INTERNAL_TOKEN`（末级回落打 DEPRECATION 警告） | （空） | C7 会话读口令牌（04 步 `/agui/events` 的 `X-Internal-Token`）；与桥内部令牌两槽分离，互不兜底 | **是**，不入日志 / 回执 |
| `DSH_NATS_URL` / `--nats-url` | `nats://127.0.0.1:4222` | 宿主侧 NATS 地址（CLI 通道用） | 否 |
| `BUTLER_NATS_URL_INTERNAL` / `--nats-url-internal` | `nats://dsh-nats:4222` | 平台容器内 bundled client 探针用 NATS 地址 | 否 |
| `DSH_NATS_CONTAINER` | `dsh-nats` | 容器内 nats CLI 探测目标 | 否 |
| `DSH_PLATFORM_CONTAINER` | `dsh-platform-core` | bundled nats client 探针执行容器 | 否 |
| `DSH_PG_CONTAINER` | `dsh-postgres` | `wake_log` 只读查询目标容器 | 否 |
| `DSH__SESSION__PG__URL`（兼容 `DSH_PG_URL`） | （空） | PG 连接串 | **是**，不入日志 / 回执 |
| `BUTLER_SMOKE_WAIT_MS` / `--wait-ms` | `120000` | 03 步终态轮询上限（毫秒） | 否 |
| `BUTLER_SMOKE_POLL_MS` / `--poll-ms` | `3000` | 轮询间隔（毫秒） | 否 |
| `BUTLER_SMOKE_TIMEOUT_MS` / `--timeout-ms` | `30000` | 单次 HTTP 超时（毫秒） | 否 |

> 凭据纪律：所有令牌只从环境变量读取；脚本回显、报错、回执里一律写 `***`，不拼接、不打印任何令牌值 / secret。

## 3. 两种模式

```powershell
# 本机 dry-run：只做参数校验，不发网络请求、不起子进程
node scripts/b30/butler-smoke/butler-smoke.mjs --dry-run

# 真机复跑（在测试 VM 或能访问栈的主机上）
node scripts/b30/butler-smoke/butler-smoke.mjs --run
```

- dry-run 参数合法：末行 `BUTLER_SMOKE_DRYRUN=OK planned=4`，退出码 0；配置非法：`BUTLER_SMOKE_DRYRUN=CONFIG_FAIL`，退出码 2。
- run 模式全绿：末行 `BUTLER_SMOKE=OK passed=<n> failed=0 skipped=<n>`，退出码 0；存在 FAIL：`BUTLER_SMOKE=FAIL failed=<n> ...`，退出码 1。

## 4. 四步判据

| 步骤 | PASS 判据 | FAIL 判据 | SKIP 条件 |
|---|---|---|---|
| `01-post-event` | `POST /v1/events` 回 201（新事件）或 200（重复幂等），响应带回合法 `eventId` | 网络 / 超时；非 2xx（带 HTTP 码 + 上游 `error.code` / `message`）；响应缺 `event_id` | — |
| `02-stream-lookup` | `ORG_EVENTS` 流内查到该 `event_id`（通道：宿主 nats CLI → 容器内 nats CLI → 平台容器 bundled nats client 探针；无 CLI 是常态，通道 3 须能独立兜底） | 三通道均查不到（`EVENT_NOT_IN_STREAM`）；探针带错退出 / 坏 JSON | 无 docker 且无任一 CLI 通道（`STREAM_LOOKUP_UNAVAILABLE` 类原因） |
| `03-wake-log` | `wake_log` 按 `trigger_event_id` 查到记录并轮询到终态；仅 `outcome=ok` 判 PASS，带回 `session_id` 与 `ended_at` | 表不存在（`WAKE_LOG_TABLE_MISSING`，旧镜像基线）；超时无记录（消费者未唤醒 / 未装配，`WAKE_LOG_NO_ROW`）；停在 `running` 非终态；`outcome=failed` 判红 `BUTLER_WAKE_FAILED`；`outcome=dead` 判红 `BUTLER_WAKE_DEAD`；PSQL 查询失败 | — |
| `04-session-turns` | `GET /v1/sessions/:sid/agui/events` 事件集合里同时出现 `user` 与 `assistant` 角色 | `session_id` 缺失；401 = **C7 读口令牌不匹配**（核对 `BUTLER_SMOKE_C7_TOKEN` / `DSH__C7__INTERNALTOKEN` 与平台 `c7.internalToken` 是否同值）；404（会话不存在 / C7 禁用）；≥4xx 带错误码；事件里缺任一角色 | — |

### 错误码口径

| 错误码 / 字样 | 含义 | 出处 |
|---|---|---|
| `WAKE_LOG_TABLE_MISSING` | PG 内无 `wake_log` 表：旧镜像未含 I28a 迁移 / 装配代码 | 03 步 psql 报错匹配 `relation ... does not exist` |
| `WAKE_LOG_NO_ROW`（超时详情） | 轮询上限内无该触发事件的唤醒记录：消费者未唤醒或 runner 未装配 | 03 步 |
| `BUTLER_WAKE_FAILED` | 唤醒终态 `outcome=failed`：本轮唤醒失败（可重投耗尽前的单次失败也落此码）；detail 带行数、`started_at` 至今秒数、`wake_id` / `session_id` | 03 步 |
| `BUTLER_WAKE_DEAD` | 唤醒终态 `outcome=dead`：重试到顶 / 永久失败转入死信，不计成功；detail 同 `BUTLER_WAKE_FAILED` | 03 步 |
| `EVENT_NOT_IN_STREAM` | 三通道均未在 `ORG_EVENTS` 查到 `event_id` | 02 步 |
| `STREAM_LOOKUP_UNAVAILABLE` 类 | 无 docker、无 CLI、bundled 探针不可用，流查找无法执行 | 02 步 |
| `SESSION_MISSING` | `wake_log` 未回填 `session_id`，无法定位管家会话 | 04 步 |
| `FACADE_*` / `BUTLER_SESSION_*` | 端口侧上游错误码透传（见 I28a 回执 §一.2/§一.3）；本脚本只如实记录，不改产品代码 | 上游 adapter |

> 终态口径：代码 `wake_log.outcome` 终态集为 `ok / failed / dead`（issue #143 行文里的 `done` 对应 `ok`）；`running` 是初始态，不是终态。轮询到任一终态即收口：**只有 `ok` 判 PASS**，`failed` / `dead` 一律判红；失败 detail 带本轮触发事件的行数与 `started_at` 至今的整秒数。

## 5. 复跑命令（新镜像就位后）

```bash
# 在测试 VM（源码仓 deploy/compose/.env 已备既有凭据）栈所在主机上：
export DSH_BASE_URL=http://127.0.0.1:3100
export DSH__EVENTS__TOKEN=***        # 与 .env 同名键同值，不回显
export DSH__ARCHIVE__INTERNALTOKEN=***   # 桥内部令牌
export BUTLER_SMOKE_C7_TOKEN=***         # C7 会话读口令牌（亦可回落 DSH__C7__INTERNALTOKEN）
export DSH__SESSION__PG__URL=***
node scripts/b30/butler-smoke/butler-smoke.mjs --run
```

复跑前先核对：平台镜像已含 I28a 装配代码（`dist/butler/ports/` 存在、`butler.module.js` 引用 `runner-assembly`）；`wake_log` 表已建；`BUTLER_ENABLED=true`、`BUTLER_ORG_ALLOWLIST=org-a`（如需限定组织）已追加进 `.env` 并随栈重建生效。

## 6. 边界与已知缺口

- 本脚本**不改产品代码、不改部署清单、不构建镜像、不动受保护容器**；`wake_log` 查询为只读 SELECT。
- NATS 无 CLI、monitor 8222 未开放是常态（VM 宿主与 `nats:2.15-alpine` 镜像均不带 `nats` CLI）：02 步由平台容器内 bundled `nats` 包探针独立兜底；探针为 ESM 形态，流 / 消费者元信息走 `jetstreamManager()`，逐条 `consumer.next()` 取消息。若该通道也不可用，02 步记 SKIP，不拿 03 / 04 结果反推流状态。
- 旧镜像 `b30-dcdc6f3` 不含 I28a：03 步必然 `WAKE_LOG_TABLE_MISSING` / 无记录，04 步无会话可查；这是预期基线，不是脚本失败。
- 服务令牌 `act=service`、`scope ⊇ session:read` 的签发 / 验签口径归 identity 批次；本脚本 01 步走事件静态令牌，04 步走 C7 读口令牌，不直接携带 facade 服务令牌。
