# deploy/k8s/dsh23 · 最小可用集清单

`dsh-agent-platform` 命名空间下「引擎 + 门面 + 依赖」的可 apply 清单。**本目录只放清单与渲染器，不放镜像构建**。
发布口径以 `deploy/releases/latest.yaml` 为准；本目录的镜像 tag 与之一致（当前 `v31`）。

## 1. 文件

| 文件 | 对象 | 说明 |
|---|---|---|
| `headless-profile-configmap.yaml` | ConfigMap `dsh-headless-profile` | 预设 profile 三件（package.json / cordis.yml / cordis.patch.yml），由 initContainer 拷进 dsh-home |
| `sdk-profile-configmap.yaml` | ConfigMap `dsh-sdk-profile` | sdk profile 三件，同上 |
| `engine-bridge.yaml` | Deployment + **Service** `engine-bridge` | 引擎桥（8100）+ ark-shim 边车；Service 由 B33-W0-C 补入（见 §3） |
| `git-standin.yaml` | Deployment + Service `git-standin` | **仅测试脚手架**：容器化 git smart-HTTP 替身，见 §5 |
| `postgres.yaml` | StatefulSet + Service | 会话/审计/四库/身份 PG |
| `dsh-pg-secret.example.yaml` | Secret 示例 | 复制成 `dsh-pg-secret` 后填值，勿把真值入库 |
| `render-hostpaths.sh` | 渲染器 | 把清单占位换成目标机取值，见 §2 |

`nats` / `mongo` / `portal` / `platform-core` 的清单分别在 `deploy/k8s/23-available-set.yaml`、
`deploy/platform-core/**`、`deploy/portal/**`，本目录不复制一份。

## 2. 渲染器 `render-hostpaths.sh`

清单里不写死任何「某台机器/某个环境」的取值，一律留占位，由渲染器注入。三类占位同一套设计：
**占位名 `__DSH_<名>__`、env 名 `DSH_<名>`、默认值 = `dsh-agent-platform` / 90 机口径**（下表），
所以不设变量也能直接 apply；目标机布局不同用同名 env 覆盖，不必改清单。

| 占位 | env | 默认（=改前值） | 影响 |
|---|---|---|---|
| `__DSH_RUNTIME_HOSTPATH__` | `DSH_RUNTIME_HOSTPATH` | `/home/raticat/b31-runtime/runtime/dsh` | 引擎运行时闭包（hostPath，`type: Directory`） |
| `__DSH_SHIM_HOSTPATH__` | `DSH_SHIM_HOSTPATH` | `/home/raticat/dsh23-src/deploy/docker` | ark-shim 脚本目录（hostPath） |
| `__DSH_B32PKG_HOSTPATH__` | `DSH_B32PKG_HOSTPATH` | `/home/raticat/b32-pkg` | sdk `node_modules` 包（hostPath，只读嵌套挂载） |
| `__DSH_GITEA_BASE_URL__` | `DSH_GITEA_BASE_URL` | `http://192.168.66.10:3300` | 配置仓 Gitea 地址（§4/D4） |
| `__DSH_ENGINE_RESOLVER__` | `DSH_ENGINE_RESOLVER` | `scheduler` | 门面引擎解析方式（§3/D2，落在 `deploy/platform-core/01-config.yaml`） |

```bash
# 只体检（三个 hostPath 目录是否存在 + gitea/resolver 取值形状）
bash deploy/k8s/dsh23/render-hostpaths.sh --check-paths

# 渲染两份（引擎桥清单 + 门面 ConfigMap）
bash deploy/k8s/dsh23/render-hostpaths.sh \
  --out /tmp/engine-bridge.yaml \
  --platform-core-out /tmp/01-config.yaml

# 换机覆盖（示例：ARM64 单机 + 集群内替身 + 无调度器）
DSH_RUNTIME_HOSTPATH=/opt/dsh/runtime \
DSH_SHIM_HOSTPATH=/opt/dsh/shim \
DSH_B32PKG_HOSTPATH=/opt/dsh/b32-pkg \
DSH_GITEA_BASE_URL=http://git-standin.dsh-agent-platform.svc.cluster.local:3300 \
DSH_ENGINE_RESOLVER=static \
  bash deploy/k8s/dsh23/render-hostpaths.sh --out /tmp/engine-bridge.yaml --platform-core-out /tmp/01-config.yaml
```

渲染后仍有 `__DSH_` 残留（非注释行）→ 退出码 2。`01-config.yaml` 里
`__SCHEDULER_SERVICE__` / `__ENGINE_BRIDGE_SERVICE__` / `__MONGO_SERVICE__` / `__MINIO_SERVICE__`
属部署 overlay 的职责，本脚本不渲染，只在输出里 `INFO` 列出。

## 3. 部署顺序

1. `kubectl apply -f <渲染后的 headless-profile-configmap.yaml> -f <渲染后的 sdk-profile-configmap.yaml>`
2. `postgres.yaml` + `dsh-pg-secret`（先起库，门面启动要连它）
3. `nats` / `mongo`（`deploy/k8s/23-available-set.yaml`）
4. **`engine-bridge.yaml`**——含 Service，必须整份 apply；只 apply Deployment 会缺 DNS（§4）
5. `git-standin.yaml`（仅测试；生产换真 Gitea，见 §5）
6. `platform-core`（`deploy/platform-core/00~04`，`01-config.yaml` 用渲染后的版本）
7. `portal`（`deploy/portal/**`）

**先 Service 后压测**：`engine-bridge` Service 缺了不影响 Pod 起，只在 `POST /internal/sessions`
时炸（500 `ENGINE_UNAVAILABLE`），所以「Pod Running」不等于「引擎面可用」，判据要看建会话这一步。

## 4. D2 · 引擎解析：`scheduler` 还是 `static`

`DSH__ENGINE__RESOLVER` 决定 platform-core 怎么拿到引擎地址（实现见
`packages/platform-core/src/engine/resolver.ts`）。

| 取值 | 行为 | 适用 | 必需条件 |
|---|---|---|---|
| `scheduler` | `POST {SCHEDULERURL}/v1/allocate` 取 `engineUrl`，`close` 时 `POST /v1/release`，请求头 `X-Scheduler-Token` | 多 Pod 暖池 / 会话-Pod 形态；老环境默认 | ① `DSH__ENGINE__SCHEDULERURL` 可达；② `platform-core-secret` 里有 `engine-scheduler-token` |
| `static` | 直接用 `DSH__ENGINE__BASEURL`，不访问调度器；`release` / `markBusy` 为空操作 | 单实例桥（`dsh23` 只有 1 个 engine-bridge）、无调度器的新机、ARM64 单机联调 | `DSH__ENGINE__BASEURL` 必须指向**有 Service 的**桥地址（如 `http://engine-bridge.dsh-agent-platform.svc.cluster.local:8100`） |

**选型口诀**：集群里有没有 `scheduler`（`deploy/scheduler/`，Service `:8200`）？
没有就 `static`，别留默认的 `scheduler` 让请求去撞一个不存在的地址。

**报错特征**（源码消息，便于对号入座）：

| 现象 | 消息 / 出处 |
|---|---|
| 启动即退，`ConfigError` | `engine.resolver 非法：<值>（允许 static \| scheduler）`——`config.loader.ts:551` |
| 建会话 500，`ENGINE_UNAVAILABLE` | `调度器不可达：<TypeError: fetch failed>`——`resolver.ts:100`（`scheduler` 模式但 `SCHEDULERURL` 不通） |
| 建会话 500，`ENGINE_UNAVAILABLE` | `调度器分配失败：HTTP 4xx/5xx`——`resolver.ts:171`（调度器在，但分配失败） |
| 启动即退 | `scheduler 解析需要 engine.schedulerUrl`——`resolver.ts:82`（`scheduler` 模式但 URL 为空） |
| 启动即退 | `static 解析需要 engine.baseUrl`——`resolver.ts:39`（`static` 但 BASEURL 为空） |
| 建会话 500，`ENGINE_UNAVAILABLE` | `引擎桥不可达：<TypeError: fetch failed>`——`dsh-bridge.adapter.ts:138`（`static` 但 BASEURL 解析不到：Service 缺/名字错，即 F-1 那类） |

**两条容易踩的**：

1. **切 `static` 也省不掉 scheduler token 的 Secret 键**。`deploy/platform-core/04-platform-core.yaml`
   无条件注入 `DSH__ENGINE__SCHEDULERTOKEN`（`optional: false`），Secret 里没有
   `engine-scheduler-token` 时 Pod 直接起不来——与 resolver 取值无关，别以为切 static 就能少配一项。
2. **`scheduler` → `static` 是可逆的一行**：改 env、重渲染、`rollout restart` 即可；回滚同理，
   不需要回退镜像。

## 5. D4 · 配置仓：`git-standin` 替身与换真 Gitea

`engine-bridge` 启动后会用 `materializeProfile` 从 `DSH_GITEA_BASE_URL`/`DSH_GITEA_REPO`
clone 配置仓，取 profile 三件。这一步是 **fail-closed**：clone 失败就不拉起常驻进程，turn 直接报
`SDK 常驻进程子进程句柄不可用`。所以「配置仓可达」是硬依赖。

`git-standin.yaml` 是**仅测试脚手架，不用于生产**（文件头与 `dsh/scaffold: test-only` 注解都写了）：
单副本 gitea + sqlite + `emptyDir` + 无 TLS + 无备份，只为让新机能跑通完整链路。
生产必须接真实 Gitea（`deploy/gitea/` 的正式形态或外部托管实例）。

### 5.1 起替身（测试机）

```bash
kubectl apply -f deploy/k8s/dsh23/git-standin.yaml
kubectl -n dsh-agent-platform rollout status deploy/git-standin --timeout=180s
kubectl -n dsh-agent-platform get svc git-standin          # 期望 3300/TCP
```

### 5.2 灌入配置仓内容

替身只提供「管道」，仓内容要自己灌（空仓等于让 `materializeProfile` 拿不到 profile 三件）：

```bash
# 从现网/既有 Gitea 镜像拉一份，再推进替身
git clone --mirror http://<既有Gitea>/dsh-user-1/dsh-config.git dsh-config.git
kubectl -n dsh-agent-platform port-forward svc/git-standin 13300:3300 &
git -C dsh-config.git push --mirror http://<user>:<token>@127.0.0.1:13300/dsh-user-1/dsh-config.git
```

### 5.3 建账号与令牌（一次性）

```bash
POD=$(kubectl -n dsh-agent-platform get pod -l app=git-standin -o jsonpath='{.items[0].metadata.name}')
# 官方镜像里 gitea 必须以 git(1000) 身份跑 CLI（与 deploy/gitea/README.md §5 同口径）
kubectl -n dsh-agent-platform exec "$POD" -- su-exec git gitea admin user create \
  --username dsh-user-1 --password '<随机强口令>' --email dsh-user-1@example.invalid \
  --admin --must-change-password=false
kubectl -n dsh-agent-platform exec "$POD" -- su-exec git gitea admin user generate-access-token \
  --username dsh-user-1 --token-name dsh-bridge --scopes write:repository
```

> `su-exec git` 是官方镜像里的提权工具；容器内若只有 `su`，改用 `su git -c '…'`。
> 这两条命令**未在真机取证**（本轮未上真机），首轮按 §6 补验。

令牌写进 engine-bridge 引用的 Secret（键名固定 `DSH_GITEA_TOKEN`）：

```bash
kubectl -n dsh-agent-platform create secret generic gitea-config \
  --from-literal=DSH_GITEA_TOKEN='<上一步输出>' --dry-run=client -o yaml | kubectl apply -f -
```

### 5.4 把 engine-bridge 指向替身并验证

```bash
DSH_GITEA_BASE_URL=http://git-standin.dsh-agent-platform.svc.cluster.local:3300 \
  bash deploy/k8s/dsh23/render-hostpaths.sh --out /tmp/engine-bridge.yaml
kubectl apply -f /tmp/engine-bridge.yaml
kubectl -n dsh-agent-platform rollout restart deploy/engine-bridge
kubectl -n dsh-agent-platform rollout status deploy/engine-bridge --timeout=180s

# clone 判据（在桥容器里跑，证明「Pod 内 + 集群 DNS + 凭据」三件事同时成立）
kubectl -n dsh-agent-platform exec deploy/engine-bridge -c engine-bridge -- \
  git ls-remote http://dsh-user-1:$DSH_GITEA_TOKEN@git-standin.dsh-agent-platform.svc.cluster.local:3300/dsh-user-1/dsh-config.git
```

`git ls-remote` 有输出（列出 refs）即 clone 通；再发一轮 turn，应无
`SDK 常驻进程子进程句柄不可用`。

### 5.5 换回真实 Gitea（生产必须做）

只改三处，不动其余字段：

| 改哪里 | 从 | 到 |
|---|---|---|
| `DSH_GITEA_BASE_URL`（渲染变量） | `http://git-standin.dsh-agent-platform.svc.cluster.local:3300` | 真实 Gitea 地址（集群内 DNS 或 `http://<主机>:<端口>`） |
| `DSH_GITEA_REPO`（清单 env） | `dsh-user-1/dsh-config` | 真实仓的 `owner/repo` 全名 |
| Secret `gitea-config` / `DSH_GITEA_TOKEN` | 替身令牌 | 真实 Gitea 的访问令牌（该仓读权限足够） |

验证同 §5.4 的 `git ls-remote`，通过后再回收替身：

```bash
kubectl delete -f deploy/k8s/dsh23/git-standin.yaml    # 确认没有别的东西在用它的 Service 名
```

**注意**：Gitea 对「带了 Basic 认证但凭据不对」的请求返回 401，**不会**因为仓是公开的就放行。
所以替身与真实 Gitea 都必须给一个有效令牌，别指望把仓设为 public 就免令牌。

## 6. 验证口径

| 层级 | 做什么 | 现状 |
|---|---|---|
| 静态（无需集群） | `bash -n render-hostpaths.sh`；`python -c 'yaml.safe_load_all'` 逐 doc 断言 `namespace: dsh23`；渲染默认值与改前逐字一致、设变量后各取值行同步变 | 已做（B33-W0-C 回执） |
| 真机首轮 | `kubectl apply --dry-run=client -f` 逐文件 → `kubectl apply` → §3 顺序起全 → §4/§5 的判据 | **未做**：本轮无 kubectl、未上真机 |
| 真机判据 | 建会话 201（证明桥 Service/DNS 通）→ 一轮 turn 有 `stream.done`（证明配置仓 clone 通）→ 删会话 204 → 复核 404 | **未做**，随 B33 W2 真机段补 |

「Pod Running」不能替代上表真机判据：F-1（缺 Service）与 D4（clone 不通）都发生在 Pod 已经
`Running` 之后。
