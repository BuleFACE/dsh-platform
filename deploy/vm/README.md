# 26 批 · VM 自动同步器与回滚（deploy/vm）

"push 即更新"闭环的下半段：云上构建出镜像入 ACR 后，测试 VM 定时拉取、滚动更新、失败自动回滚。
只覆盖 dsh23 三个业务 Deployment：`platform-core` / `engine-bridge` / `portal`；
**不碰** mongo / nats / postgres / minio 等中间件，也不碰本范围外的任何 Deployment。

## 1. 文件清单与安装位

| 仓内文件 | VM 安装位 | 作用 |
|---|---|---|
| `state.lib.sh` | `~/dsh-sync/state.lib.sh` | 共享库：组件映射、state.json 读写、ACR tag 发现、目标解析 |
| `dsh-sync.sh` | `~/dsh-sync.sh` | 同步器主脚本，timer 触发；幂等、防重入、失败不炸现场 |
| `dsh-update.sh` | `~/dsh-update.sh` | 单组件更新（ACR pull → retag 30002 → set image → rollout → 健康检查），失败自动 undo |
| `dsh-rollback.sh` | `~/dsh-rollback.sh` | 手工回滚：退回上一成功 tag、指定 vN、或指定 30002 镜像 |
| `dsh-sync.service` | `/etc/systemd/system/dsh-sync.service` | oneshot 服务单元 |
| `dsh-sync.timer` | `/etc/systemd/system/dsh-sync.timer` | 每 2 分钟触发一次 |

运行目录 `~/dsh-sync/`：`state.json`（契约台账）、`previous.json`（上一成功 tag 内部台账）、
`image-meta.json`（各 pinned 镜像的 config `created` 时间，防回退闸用，内部文件）、
`suppress.json`（回滚后 10 分钟短期抑制截止 epoch，内部文件）、
`targets.env`（可选钉住/覆盖）、`lock`（flock 锁文件）。

## 2. 组件映射（一张表管三套名字；注意仓库名不对称）

三套名字（ACR 仓库 / 内网 30002 仓库 / k8s Deployment）的对应关系以
`targets.env.example` 映射表为准；脚本内的 if/else 特例映射由 B27-I04 接线收敛，本批不改脚本。

| state.json key | ACR 仓库 | 30002 仓库 | k8s 现状名 | k8s 目标名（推荐） | 主容器 | init 容器 |
|---|---|---|---|---|---|---|
| `platform-core` | `platform-core` | `myapps/platform-core` | `dsh-platform-core` | `dsh-platform-core` | `platform-core` | `ensure-nats-stream` |
| `engine-bridge` | `engine-bridge` | `myapps/dsh-engine-bridge` | `dsh-engine-bridge` | `dsh-engine-bridge` | `engine-bridge` | —（`ark-shim` 侧车不动） |
| `portal` | `portal` | `myapps/portal` | `dsh-portal-librechat` | `dsh-portal` | `portal` | — |

- **现状名 / 目标名**：现状名是现网现存的 Deployment 名；目标名是推荐命名口径（统一 `dsh-` 前缀、去掉历史遗留的 librechat 字样）。`dsh-portal-librechat` 仅作为现状名记录，不作为目标名；线上资源重命名另开 issue，本批不改动 `deploy/k8s/**`。
- **仓库名不对称**：`engine-bridge` 在 ACR 叫 `engine-bridge`，在 30002 叫 `myapps/dsh-engine-bridge`，勿混。

ACR 域名常量在 `state.lib.sh`：`crpi-93ikroyfx4jxaoyi.cn-beijing.personal.cr.aliyuncs.com`；
凭据取自 VM `~/.dsh-secrets/acr.env`（仅 `ACR_USERNAME` / `ACR_PASSWORD`，无 `ACR_REGISTRY` 变量）。

## 3. state.json 契约（结构不许改）

```json
{
  "pinned": {"platform-core": "v12", "engine-bridge": "v12", "portal": "v3"},
  "updatedAt": "2026-12-02T23:59:59+08:00",
  "lastResult": "ok|failed",
  "lastError": "...",
  "history": [{"tag": "v12", "at": "2026-12-02T23:59:59+08:00", "result": "ok"}]
}
```

- `pinned`：各组件当前钉住的 tag；首次运行按现网 Deployment 镜像自动种子初始化。
- `history`：最近 30 条事件；`result` 取值 `ok` / `failed` / `rollback-held` / `rollback-pinned`；`previous.json` 为内部台账，不在此契约内。
- `rollback`（内部扩展段）：记录最近一次人工回滚保持态，`{comp: {mode: held|pinned, tag, at}}`；`held`=回滚后冻结在该版本，`pinned`=回滚后钉到指定 vN。
- 失败 undo 后：`pinned[comp]` 回退到上一个成功 tag，`lastResult=failed`，`lastError` 记原因。

## 4. 目标 tag 解析顺序

1. 命令行覆盖：`dsh-sync.sh platform-core:v1 portal:v1`（演练/应急）。
2. `~/dsh-sync/targets.env`：
   - `platform-core=hold` —— 钉住不升级，保持现网；
   - `platform-core=v1` —— 钉到指定 tag；
   - 不写该行 —— 走 ACR 自动发现。
3. ACR 发现：**按镜像构建时间排序，不按 tag 序号大小**。GitHub Actions run_number 从 1 重新计数，
   编号 ≠ 新旧（旧 Gitee 构建的高序号 tag 可能比新 v1 更老）。流程：`tags/list` → 逐 tag 取
   manifest（OCI index 挑 linux/amd64 子 manifest）→ config blob 的 `created` 字段 →
   按 `created` 降序选最新；`created` 相同时再按 tag 序号降序 tie-break。
4. **防回退闸**：候选镜像 `created` 早于或等于现网 pinned 的 `created`（`image-meta.json` 台账），
   记 `DOWNGRADE_GUARD` 跳过，不 `set image`、不 undo。台账缺该组件 baseline 时闸不生效，首次成功升级后建档。

## 5. 安装 / 启用

```bash
# 1) 拷脚本（仓内 deploy/vm/ → VM）
mkdir -p ~/dsh-sync
# state.lib.sh → ~/dsh-sync/state.lib.sh
# dsh-sync.sh / dsh-update.sh / dsh-rollback.sh → ~/
chmod 700 ~/dsh-update.sh ~/dsh-rollback.sh ~/dsh-sync.sh ~/dsh-sync/state.lib.sh

# 2) 装 systemd 单元（sudo）
sudo cp deploy/vm/dsh-sync.service /etc/systemd/system/
sudo cp deploy/vm/dsh-sync.timer   /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now dsh-sync.timer

# 3) 核对
systemctl list-timers dsh-sync.timer
systemctl status dsh-sync.timer dsh-sync.service
```

## 6. 日常命令

```bash
# 手工跑一轮（不经过 timer）
~/dsh-sync.sh

# 看本轮完整日志
journalctl -u dsh-sync.service -n 100 --no-pager
journalctl -u dsh-sync.service -f

# 看台账
cat ~/dsh-sync/state.json

# 手工回滚（成功后自动收敛期望态：默认置 hold，显式 vN 钉 vN；10 分钟抑制）
~/dsh-rollback.sh portal                 # 退回上一成功 tag → hold
~/dsh-rollback.sh portal v3              # 指定 ACR vN（pull 全链路）→ 钉 v3
~/dsh-rollback.sh portal 25-hist-20261202 # 指定 30002 后缀 → hold
~/dsh-rollback.sh portal 192.168.66.10:30002/myapps/portal:25-gitee-v3

# 现网镜像核对
kubectl -n dsh23 get deploy -o wide
kubectl -n dsh23 get deploy platform-core -o \
  jsonpath='{range .spec.template.spec.containers[*]}{.name}={.image}{"\n"}{end}'
```

## 6A. 接入手册（五分钟上手）

面向接手人：不改代码，只改 `targets.env` 与跑回滚脚本即可完成冻结 / 放开 / 回退。

**① 临时冻结某组件（不再自动升级）**

编辑 `~/dsh-sync/targets.env`，把对应行写成 `hold`：

```bash
platform-core=hold      # 冻结：保持现网，timer 不碰它
engine-bridge=hold
portal=hold
```

保存即生效，下一轮 timer（≤2 分钟）日志出现 `HELD <comp>`。手工回滚（见 ④）默认也会把组件置成 `hold`。

**② 启用自动发现（让 timer 自己拉最新构建）**

删掉 `targets.env` 里该组件那一行（或留空），不要写 `hold`/`vN`。下一轮 timer 走 ACR 自动发现，
**按镜像构建时间（config blob `created`）降序选最新**，不看 tag 序号大小。

**③ 确认它选对了 tag（created 排序核对）**

```bash
source ~/dsh-sync/state.lib.sh
source ~/.dsh-secrets/acr.env
for repo in platform-core engine-bridge portal; do
  read -r tag created <<< "$(acr_discover "$repo")"
  echo "$repo -> $tag ($created)"
done
```

输出的 `created` 最晚的即被选中；对照 ACR 控制台各 tag 的构建时间一致即正确。
注意：编号大的旧 Gitee 构建（如 v17）可能比新 v1 更老，**不能**用序号大小判断新旧。

**④ 一键回退三组件**

```bash
# 各退回上一成功 tag（previous.json 台账），回滚后自动置 hold + 10 分钟抑制
for c in platform-core engine-bridge portal; do ~/dsh-rollback.sh "$c"; done

# 或指定 ACR vN（走 pull 全链路，回滚后钉到该 vN）
~/dsh-rollback.sh platform-core v1

# 或指定 30002 现存镜像后缀 / 完整引用（回滚后置 hold）
~/dsh-rollback.sh portal 25-gitee-v3
```

**⑤ 现场核对**

```bash
cat ~/dsh-sync/state.json          # pinned 当前版本；rollback 段回滚保持态；history 留痕
kubectl -n dsh23 get deploy -o wide # 现网镜像
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:30180/health
journalctl -u dsh-sync.service -n 50 --no-pager
```

## 7. 关键行为口径

- **幂等**：`pinned` 已等于目标 tag 就跳过，不 `set image`、不重启 Pod（日志 `SKIP_IDEMPOTENT`）。
- **防重入**：`flock -n` 锁 `~/dsh-sync/lock`；timer 抖动或手工并发时第二个实例直接退出。
- **ACR 不可达**：网络不通 / 鉴权失败 / 仓库无可用 tag 时，该组件保持现状；不误判升级失败、不 undo、不改 state 的 `lastResult`（日志 `DISCOVERY_FAIL`）。
- **防回退闸**：发现结果不比现网新（`created` 不晚于 baseline）即 `DOWNGRADE_GUARD` 跳过，杜绝把 VM 退回过期镜像。
- **回滚收敛期望态**：`dsh-rollback.sh` 回滚成功后同步写 `targets.env`——默认回滚置 `hold`（别再自动动它），显式 `vN` 钉到该 `vN`；同时写 10 分钟短期抑制（`suppress.json`），避免 timer 与人工操作在同一分钟内打架。journal 留 `ROLLBACK_HELD` / `ROLLBACK_PINNED`，state.json `rollback` 段留标记。CLI 应急覆盖（`dsh-sync.sh comp:tag`）不受抑制限制。
- **抑制窗口行为**：抑制未过期时，非 CLI 触发的自动升级本轮跳过（日志 `SUPPRESSED … 抑制至 <时间>`）；成功升级后自动清掉该组件抑制。
- **失败回滚**：rollout 超时或 30180 `/health` 非 200 → 自动 `rollout undo`，等回滚就绪，`pinned` 回退上一成功 tag，记 `lastResult=failed`。
- **变更前失败**：登录 / pull / push 30002 阶段失败时现场尚未改动，不 undo，只记失败。
- **进程退出码**：同步器恒 `exit 0`；单组件失败以 `state.json.lastResult=failed` + journal 为准，避免 oneshot 单元反复失败刷屏。

## 8. 排障

| 现象 | 排查 |
|---|---|
| timer 没跑 | `systemctl list-timers` 看下次触发；`systemctl status dsh-sync.timer`；`journalctl -u dsh-sync.service` |
| 一直 `DISCOVERY_FAIL` | VM 到 ACR 连通性（`curl -m8 -I https://crpi-…/v2/`）；`acr.env` 凭据是否失效；`docker login` 手工验证 |
| `LOGIN_FAIL` | 同上报；凭据轮换后同步更新 `~/.dsh-secrets/acr.env`（600，勿入库） |
| 升级后 Pod 不就绪 | `kubectl -n dsh23 describe deploy/<comp>`；`kubectl -n dsh23 logs -l <comp>`；脚本应已自动 undo，核对 `state.json` |
| 回滚镜像找不到 | `docker images | grep <repo>`；30002 旧 tag 须仍在镜像库（镜像保留策略见 pipeline runbook） |
| state.json 疑似损坏 | 备份后删除 `state.json`，下一轮按现网镜像重新种子初始化；`previous.json` 可一并重建 |

## 9. 遗留风险

- **ACR 凭据失效**：个人版固定密码轮换后未同步 `acr.env`，发现阶段全部跳过；表现为现网停留在旧 tag，不会误升级。
- **timer 抖动**：`OnUnitActiveSec=2min` + `AccuracySec=15s`，单轮脚本耗时若超过 2 分钟，靠 flock 挡重入，第二轮顺延。
- **rollout 超时**：300s 超时即判失败并 undo；大镜像（portal ~1.7–3.3GB）首次拉取可能逼近阈值，必要时调大 `dsh-update.sh` 内 `--timeout`。
- **state.json 并发写**：sync / rollback / update 共用同一锁文件做互斥；跨进程极端并发下 python 原子写（tmp + rename）兜底，但多消费者同时读旧值不在本批保证范围内。
- **未验收 tag 直上**：自动发现只按构建时间选最新；钉住/审批门由 `targets.env=hold` 或指定 tag 承担，正式验收流的审批清单门留待后续批次。
- **meta 台账缺失**：`image-meta.json` 损坏或首次部署时，防回退闸无 baseline 可比对，首轮不拦截；成功升级后自动建档。手工回滚后该组件台账清空，下一轮发现同样不做时间比对。
- **回滚后抑制窗口**：回滚后 10 分钟内该组件非 CLI 触发的自动升级被跳过（`SUPPRESSED`）；窗口内仍可用 `dsh-sync.sh comp:tag` 做 CLI 应急覆盖，超时后按 `targets.env` / 自动发现正常走。
