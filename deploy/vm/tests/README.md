# B27-I05 失败注入用例（deploy/vm/tests）

配合 `deploy/vm/health.lib.sh`（组件健康判定库）验证四类失败路径：失败被如实记进
`state.json.lastResult=failed`、**不误伤线上 Pod**、故障解除后下一轮可自愈。

## 纪律（硬约束）

- 全部故障在临时目录内打桩：假 `kubectl` / 假 `curl` / 假 `docker` + 临时 `state.json`，
  用例退出时 `trap` 清理整个临时目录。
- 用例**不删除、不停止、不重启**任何线上 Pod；不碰 mongo / nats / postgres / minio。
- 不真实等待 rollout 超时：桩内 `rollout status` 按场景模式直接返回成功/失败；
  超时阈值由环境变量 `STUB_ROLLOUT_TIMEOUT` 注入，默认 `300s`，对齐 `dsh-update.sh`
  现有 rollout 超时口径。

## 文件

| 文件 | 作用 |
|---|---|
| `../health.lib.sh` | 健康判定库：`health_of <comp>` 三道闸（副本就绪 / tag 一致 / 端点 200） |
| `lib-stub.sh` | 共享打桩脚手架：临时目录、桩件、种子 state、断言与自愈校验 |
| `case-01-bad-credentials.sh` | 坏凭据：假 `docker login` 401 |
| `case-02-missing-tag.sh` | 不存在的 tag：假 `docker pull` manifest unknown |
| `case-03-acr-unreachable.sh` | ACR 不可达：登录/拉取/令牌调用网络 rc=7 |
| `case-04-rollout-timeout.sh` | rollout 超时：新模板一直未就绪，自动 undo 回基线 |
| `run-all.sh` | 顺序跑全部用例，任一失败则非零退出 |

## 运行

```bash
bash deploy/vm/tests/run-all.sh
# 单跑某个
bash deploy/vm/tests/case-01-bad-credentials.sh
```

## 每个用例的三份证据

1. `state.lastResult=failed`（失败轮）；
2. Pod 未被替换：主容器镜像与 ReplicaSet Revision 对比注入前后一致；变更前失败分支
   （用例 01–03）还要求桩日志里没有 `set image` / `rollout undo` / `rollout restart`
   等变更命令；用例 04 允许 `set image` + `rollout undo`，但 undo 后现场必须回到基线；
3. 下一轮可自愈：桩件恢复健康后重跑同一流程，`lastResult=ok`，镜像保持基线。

## 口径备注

- 用例 03 复刻的是 `dsh-update.sh` 变更前失败分支（登录/拉取阶段网络不通，记失败）。
  同步器**发现阶段**（`acr_discover`）不可达按 README 口径保持现状、不改 `lastResult`
  （`DISCOVERY_FAIL`），该分支由 B27-I04 接线覆盖，不在本库断言范围。
- 桩模型与端点均可被环境变量覆盖：`HEALTH_URL_PLATFORM_CORE` /
  `HEALTH_URL_ENGINE_BRIDGE` / `HEALTH_URL_PORTAL` 整条覆盖探活 URL；
  `HEALTH_RETRIES` / `HEALTH_RETRY_INTERVAL` / `HEALTH_PROBE_TIMEOUT` 调探活重试。

## 回滚

本目录与 `health.lib.sh` 均为新增文件，删除即恢复；不改动 `state.lib.sh`、
`dsh-sync.sh`、`dsh-update.sh`、`targets.env.example`。
