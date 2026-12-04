# `scripts/demo` —— B29 最小集演示脚本

一条链路走到黑：**建任务 → 事件进流 → ticker 触发 → 管家唤醒 → C7 留痕**，
外加一条**两组织隔离**的对照线。全部是 bash + curl + python3，不依赖任何 SDK。

| 脚本 | 干什么 | 什么时候跑 |
|---|---|---|
| `lib.sh` | 公共层：断言、`api` 封装、JSON 取值、步骤记账（被 source，不单独跑） | — |
| `05-bootstrap-orgs.sh` | 写组织 A/B 的配置、发布组织 A 的管家预设（幂等） | 每次重装集群后跑一次 |
| `10-org-a-flow.sh` | 组织 A 主流程 + 幂等 + ticker + 唤醒留痕 | 每轮演示前自检 |
| `20-org-b-isolation.sh` | 组织 B 全流程 + 跨组织隔离断言 | 演示"两组织互不串"时 |
| `30-acceptance-g0-g7.sh` | G0–G7 验收单的可执行部分（PASS/FAIL/MANUAL 三态） | 交验收单时 |

## 用法

```bash
export DSH_BASE_URL=http://127.0.0.1:30180     # 平台入口
export DSH_TOKEN_A=<组织 A 的 /v1/orgs 令牌>
export DSH_TOKEN_B=<组织 B 的令牌>
export DSH_TICKER_TOKEN=<DSH_TICKER_TOKEN>     # /v1/ticker/fire 用
export DSH_CLI=dsh                              # 可选，30 的 G1 要它
export DSH_PG_NS=dsh23 DSH_PG_POD=postgres-0    # 可选，直查 wake_log 用（要有 kubectl）

bash scripts/demo/05-bootstrap-orgs.sh
bash scripts/demo/10-org-a-flow.sh
bash scripts/demo/20-org-b-isolation.sh
bash scripts/demo/30-acceptance-g0-g7.sh
```

每个脚本都以 `通过 N 项，失败 M 项` 收尾，非零退出即有事要看。
产物落在 `./demo-out/`（每个请求的响应体、curl 错误、验收结果 md）。

## 三个容易踩的坑（脚本已经替你处理）

1. **`/v1/events` 的 body 不能带 `principal`**：主体由令牌决定，body 带了对不上直接 403 `FORBIDDEN_POLICY`。脚本只发契约钦定的六个 snake_case 键。
2. **组织配置 `PUT` 必须带 `If-Match`**：新建传 `*`，覆盖传 GET 到的 `updatedAt`；缺头 428、版本不符 409。`05` 三路都处理了。
3. **两个组织不能共用一个令牌**：跨组织读组织配置会 403 `ORG_MISMATCH`，读任务按令牌组织过滤——隔离断了不报错但会串数据，所以 `20` 里专门有一条"B 读 A 的任务必须看不到 A 的标题"。

> 脚本自带的最大价值不是"演示能跑"，而是**跑不通时立刻指出缺哪个 env**：
> 401 → `/v1/events` 的 `DSH__EVENTS__TOKEN` / ticker 的 `DSH_TICKER_TOKEN` 没进容器；
> 403 → body 冒充主体或组织不匹配；404 → 那行数据真的不存在（不是没权限）。
