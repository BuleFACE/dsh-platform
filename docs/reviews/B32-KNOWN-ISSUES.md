# KNOWN-ISSUES · dsh-offline-b32-amd64-v2

> 本文件与离线包根 `KNOWN-ISSUES.md` 同源同文（v2 包内副本）。
> 本包在 v1 基础上补 Gitea（profile 真相源）与相关清单/脚本修正。以下问题**已知且未闭合**，按影响排序。

---

## 1. Gitea 容器起不来：`s6-svscan: fatal: unable to open .s6-svscan/lock: Permission denied`

**症状**：`kubectl -n gitea get pods` 里 `gitea-*` 反复 `CrashLoopBackOff`，主容器日志只有一行
`s6-svscan: fatal: unable to open .s6-svscan/lock: Permission denied`，init 容器 `gitea-data-perm` 显示 Completed。

**成因**（两条叠加，实测定位）：
- gitea 官方镜像的 s6-overlay 要在**可写的 `/run`** 下建 `.s6-svscan`；我们为降权把 Pod 设成 `runAsUser: 1000`，
  而 `/run` 不在挂载卷里、镜像里那层由 root 拥有 → 1000 写不进去。
- hostPath 卷**不认 `fsGroup`**，如果 init 没以 root 跑（或被 Pod 级 `runAsUser` 顶掉），`/data` 属主不是 1000，
  即便 s6 能起，后续 `/data/gitea` 也写不了。

**v2 的处理**：
- `/data` 与 `/run` 都用 `emptyDir`（`/data` 5Gi、`/run` 空），init 容器 `gitea-data-perm` **显式 `runAsUser: 0`**
  执行 `chown -R 1000:1000 /data && chmod -R u+rwX /data`，主容器 `runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000`。
- 代价：**Pod 重启后仓库与账号全丢，必须重跑 `03-deploy.sh`（其 gitea 子步会重新建 user/仓/seed/token）**。
  教程里写明这条；要持久化就切文件末尾注释掉的 hostPath 块，切之前先按下面的判据验一遍。

**现场三行改法**（若在你的环境仍报同一句）：
```yaml
# 1) init 必须真以 root 跑（Pod 级 runAsUser 会继承，容器级要显式覆盖）
initContainers:
  - name: gitea-data-perm
    securityContext: { runAsUser: 0 }
    command: ["sh","-c","chown -R 1000:1000 /data && chmod -R u+rwX /data"]
# 2) s6 必须能写 /run —— 补一个 emptyDir 挂到 /run
volumes: [{ name: s6run, emptyDir: {} }]
# 3) 主容器显式降权（不要用 runAsUser: 0 长跑）
securityContext: { runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000 }
```

**判据**：`kubectl -n gitea get pods` 全 `Running 1/1`，且
`kubectl -n gitea exec deploy/gitea -- curl -s http://127.0.0.1:3000/api/v1/version` 有 JSON 返回。

**状态**：v2 打包时该组合**未在测试机跑绿**（`gitea2` 隔离 ns 仍 CrashLoop，留作证据）。这条是 v2 的头号风险。

---

## 2. arm64 三个业务镜像未入包

`images/arm64/` 只有底座（mongodb / postgres / nats / node / **gitea**）。
platform-core、engine-bridge、portal 的 arm64 tar 未导出；且 `deps/dsh-runtime.tar.gz` 内是 x64 原生件闭包
（sharp / koffi / sherpa-onnx / ripgrep / node-pty 等 16 个），arm64 上即便镜像齐也起不来。
真跑鲲鹏/麒麟的前置是 R1 批复（把闭包烤进镜像，见 `docs/reviews/B32-R1-申请.md`）。

---

## 3. `05-trial-full-cycle.sh` 后六步未过绿

bootstrap 201 → 发牌 200 → 建智能体 201 → 建预设 201 → 发布 published → 建会话 201 已实证；
**turn / close / 回放 / resume / 列表 / 删除 六步没有一次端到端绿证**。当前卡点在插件/MCP 两步之后
（预设同名 409 已改为时间戳唯一名，改完尚未复跑）。

---

## 4. 空机冷装未验证

全程在「已装过本栈」的机器上验收，判据①「干净目录解包→全 Running（10 分钟内）」**无实证**。

---

## 5. B32-D1 · 两处写面缺陷（产品侧，非打包问题）

- `POST /v1/plugins` → `400 INVALID_ARGUMENT body 不能为空`（`-d` 与 `--data-binary @file` 均复现；`GET /v1/plugins` 200）。
- `POST /v1/mcp/servers` → `404 Cannot POST /v1/mcp/servers`（该路径在 mount 面未注册）。
`05-trial` 对这两步只 `warn` 并继续。

---

## 6. portal 定时任务引擎未装载（`/api/schedules` 写面全 503）

- **现象**：portal 容器启动即打两条 error——
  `[schedules] scheduler NOT started: this process cannot see other replicas' generations…` 与
  `[schedules] write routes are PERMANENTLY unavailable in this process: the engine did not arm`。
  伴随提示 `Enable a shared stream store (USE_REDIS_STREAMS), or set SCHEDULES_SINGLE_PROCESS=true`。
- **现场事实**（2026-12-09 直查 ns dsh23）：portal `replicas=1`；容器 env 里既没有
  `SCHEDULES_SINGLE_PROCESS` 也没有任何 `REDIS*`；`MONGO_URI=mongodb://mongo:27017/librechat`。
- **根因**：LibreChat 的调度器不允许在「可能有多副本、但作业存储是进程内」的状态下装载——
  它要一个共享流存储，或一句显式的单副本断言。两者都缺，于是自锁。
- **影响面**：只有定时任务写面（503）。portal 前端 `/` 与 platform-core `/v1/sessions` 均 200，
  其余功能不受影响；但任何依赖 schedules 的功能（含 B33 可能的群聊触发）在这套部署上必然失败。
- **修法落点**（B33-I04，仓内清单已落）：非敏感 env 只写 `deploy/portal/01-config.yaml`（`portal-config` ConfigMap，Deployment 经 `envFrom: configMapRef: portal-config` 注入），增
  `SCHEDULES_SINGLE_PROCESS: "true"`；`deploy/portal/check-portal-single.sh` 断言 `replicas=1`、该键只在 ConfigMap 一处定义、不在 Deployment `env:` 重复。
  将来真要多副本，再切 `USE_REDIS_STREAMS`（需要引入 Redis）。
- **验证方法**（真机，待跑）：改完清单后 rollout 重启 portal → 启动日志不再出现
  `scheduler NOT started` 与 `PERMANENTLY unavailable` → `POST /api/schedules` 不再 503、`GET /` 仍 200。
- **口径**：当前镜像来自 ACR 的 LibreChat 二开；本次只改部署清单、不改镜像，也不新增 PVC/PV。
- **状态**：已修待真机验（仓内清单与断言已落；真机未跑，上述判据均为「待验证」）。
