# B33 · VERIFY-BACKLOG 真机补验回执（2026-12-09）

**批次**：B33 · 批次头 `6bc8f4b`（`batch/33`）
**执行人**：批次负责人（顶层专家）
**取证方式**：真机命令输出原文（x86 测试机 `192.168.66.10` / ns `dsh23`）。**凡未跑出的一律写「未观测」，不拿静态校验冒充真机。**

---

## 〇、结论速览

| 项 | 结论 | 口径 |
|---|---|---|
| **I03** 两处写面 | **通过（x86 / amd64）**：`POST /v1/plugins` 400→**201**、`POST /v1/mcp/servers` 404→**201**，空体仍 **400**、缺令牌仍 **401** | `platform-core-test:b30-6bc8f4b`，改前/改后同一令牌同机对比 |
| **I03** ARM64 口径 | **未观测** | 目标机 `182.92.11.47` 当前 ICMP 与 22/2222/80/443 全不可达，凭据亦缺 |
| **I04** portal 调度 | **通过**：`[schedules] engine started`、`POST /api/schedules` **503→401**、`GET /` **200**、`scheduler NOT started`=0、`restarts=0` | x86 真机 rollout，中断 ~1s |
| **W0-C ①** Service endpoints 非空 | **通过（x86 旁证）/ ARM64 未观测** | `kubectl get endpoints` 7 个 Service 均有地址 |
| **W0-C ②** git-standin 在 arm64 的 s6/权限 | **未观测** | 依赖 ARM64 目标机，不可达 |
| **W0-C ③** gitea CLI `su-exec` 提权 | **通过（x86 宿主容器）** | `/sbin/su-exec` 存在、容器 root、`su-exec git id` → `uid=1000(git)` |
| **W0-C ④** `DSH__ENGINE__RESOLVER=static` 下建会话 | **通过**：3/3 变体全 **201** | 临时置 env 实测后**已回撤**，镜像与 env 复原 |
| **portal v8**（`librechat-dsh` run `48244277833`） | **失败**，无 digest、未做双臂校验、**未切 `latest.yaml`** | 失败步 `Build and push portal`；根因 runner 磁盘写满，非代码问题 |

---

## 一、I03 · 两处写面缺陷（真机实证）

### 1.1 镜像来源（批次头触发的合规 `-test` 构建）

- workflow `dsh-image-build`（id `438536747`）`POST /actions/workflows/438536747/dispatches`，`ref=batch/33`，`inputs.push_test_image=true`
- run **48301877241** 全绿（`build-platform-core` 12:28:08→12:33:41、`build-engine-bridge` 12:28:08→12:31:52、`dsh-runtime` 双臂 + 索引合成）
- 产物 tag：`crpi-93ikroyfx4jxaoyi.cn-beijing.personal.cr.aliyuncs.com/dsh-agent/platform-core-test:b30-6bc8f4b`
- 部署后 Pod 实测 `imageID`：`.../platform-core-test@sha256:0cc3208107c1346d0ceb9256e6c3a577348ec9d63747a5925e3333cca7145b98`（amd64）

> **PR 阶段未构建**；本次为批次头手动触发，符合「PR 不构建镜像、测试镜像走 `-test` 仓库名」口径。

### 1.2 探针口径（关键：令牌来源）

真机上 `/v1/plugins` 与 `/v1/mcp/servers` 的静态令牌取值顺序（镜像内 `dist/plugin/plugin.module.js`、`dist/mcp/registry/mcp-registry.module.js` 逐字）：

```
DSH_PLUGIN_SERVICE_TOKEN → DSH_MCP_SERVICE_TOKEN → DSH__ARCHIVE__INTERNALTOKEN → DSH_INTERNAL_TOKEN
```

现场只配置了 `DSH__ARCHIVE__INTERNALTOKEN`，故探针取该键作 `Authorization: Bearer`。**首次用 `DSH__FACADE__APIKEY` 打出来的 401 是令牌取错，不是面没开**——已订正后重跑，下表为订正后的同一令牌对比。

### 1.3 改前（`platform-core:v31`）——同令牌同机基线

```
POD=platform-core-5dddd8795b-hj2t2 image=.../platform-core:v31
imageID=.../platform-core@sha256:0bdb266f8d056696f3745909e35b490e921d38e85e87fcd1eb9022526673964c restarts=0
TOKEN_SRC=DSH__ARCHIVE__INTERNALTOKEN ENGINE_BASEURL=http://engine-bridge:8100
[0] GET engine /v1/runtime/catalog -> 200 | [{"name":"@agentclientprotocol/sdk","version":"1.4.0",...
[1] POST /v1/plugins 合法体 (期望 201) -> 400 | {"error":{"code":"INVALID_ARGUMENT","message":"body 不能为空","details":{"field":"body"}}}
[2] POST /v1/plugins 空体   (期望 400) -> 400 | {"error":{"code":"INVALID_ARGUMENT","message":"body 不能为空",...}}
[3] POST /v1/mcp/servers 合法体 (期望 201) -> 404 | {"message":"Cannot POST /v1/mcp/servers","error":"Not Found","statusCode":404}
[4] POST /v1/mcp/servers 空体   (期望 400) -> 404 | {"message":"Cannot POST /v1/mcp/servers","error":"Not Found","statusCode":404}
[5] POST /v1/plugins 缺令牌 (期望 401) -> 401 | {"error":{"code":"UNAUTHORIZED","message":"缺少有效凭据"}}
[6] GET  /v1/mcp/servers 带令牌 (期望 200) -> 404 | {"message":"Cannot GET /v1/mcp/servers","error":"Not Found","statusCode":404}
```

→ 复现台账记载的两个缺陷：**合法体被判 `body 不能为空`（400）**、**`/v1/mcp/servers` 整段 404**。

### 1.4 改后（`platform-core-test:b30-6bc8f4b`）

```
[12:36:40] /dev/sda2 139G 116G 15G 89% /     ← 拉镜像前先 df，未越 kubelet 驱逐线
[12:36:40] image=.../platform-core:v31  container=platform-core  POD0=platform-core-5dddd8795b-cn5dx
[12:36:40] set image -> .../platform-core-test:b30-6bc8f4b
[12:36:50] rollout 用时 = 10s
[12:36:50] POD1=platform-core-556b54d7cd-5hzjc
           imageID=.../platform-core-test@sha256:0cc3208107c1346d0ceb9256e6c3a577348ec9d63747a5925e3333cca7145b98
           restarts=0
TOKEN_SRC=DSH__ARCHIVE__INTERNALTOKEN ENGINE_BASEURL=http://engine-bridge:8100
[0] GET engine /v1/runtime/catalog -> 200 | [{"name":"@agentclientprotocol/sdk","version":"1.4.0",...
[1] POST /v1/plugins 合法体 (期望 201) -> 201 | {"pluginId":"plg_01M9DD0T3CXBZTESB99MSQW7P4","name":"i03-probe","package":"task-helper","version":"1.0.0","checksum":"sha256:000...
[2] POST /v1/plugins 空体   (期望 400) -> 400 | {"error":{"code":"INVALID_ARGUMENT","message":"name 不能为空","details":{"field":"name"}}}
[3] POST /v1/mcp/servers 合法体 (期望 201) -> 201 | {"serverId":"mcp_01M9DD0T3NA8KBD7778D319BQY","name":"i03-probe-mcp","transport":"stdio","status":"active","secretRef":{"provider":"env","name":"I03_PROBE_TOKEN"...
[4] POST /v1/mcp/servers 空体   (期望 400) -> 400 | {"error":{"code":"INVALID_ARGUMENT","message":"name 不能为空","details":{"field":"name"}}}
[5] POST /v1/plugins 缺令牌 (期望 401) -> 401 | {"error":{"code":"UNAUTHORIZED","message":"缺少有效凭据"}}
[6] GET  /v1/mcp/servers 带令牌 (期望 200) -> 200 | {"items":[{"serverId":"mcp_01M9DD0T3NA8KBD7778D319BQY","name":"i03-probe-mcp",...
```

**判据逐条**：① 合法体 2xx → **201**（改前 400）；② `mcp/servers` 不再 404 → **201**；③ 负例仍 **400**（空体落到字段校验 `name 不能为空`，仍是 `INVALID_ARGUMENT` 400）；④ 缺令牌仍 **401**（fail-closed，不是 404）；⑤ 附带 `GET /v1/mcp/servers` → **200**。

### 1.5 部署后状态与回滚

- 验完**已回滚 `platform-core:v31`**（`kubectl set image` → rollout 2s 完成），收尾实测 `image=.../platform-core:v31`，Pod `platform-core-5dddd8795b-4r5kn` `1/1 Running`、`restarts=0`。**现网未被留在 `-test` 镜像上**，保留与否等用户点头。

### 1.6 ARM64 口径

`182.92.11.47` 本次**完全不可达**：`Test-Connection` False；`Test-NetConnection` 对 22 / 2222 / 80 / 443 全 False；本机 `creds.env` 无该主机凭据、`known_hosts` 只有 `192.168.66.10/.12` 与 github。故 **I03 的 ARM64 部署与复核：未观测**（需用户给新地址/端口/凭据）。

---

## 二、I04 · portal 调度单副本（真机 rollout）

### 2.1 现场与做法

- 现场 `portal:v6`、`replicas=1`、NodePort `30180`；**集群原本没有 `portal-config` ConfigMap**（配置全在 Deployment inline env），因此单纯 `rollout restart` 不足以让 `SCHEDULES_SINGLE_PROCESS` 生效。
- 做法：把 `deploy/portal/01-config.yaml` 的占位符 `__PORTAL_INGRESS_HOST__` 渲染为 `192.168.66.10` 后 `kubectl apply` 建 `portal-config`（17 键，含 `SCHEDULES_SINGLE_PROCESS: "true"`）；用 `kubectl set env --from=configmap/portal-config` 注入后发现生成的是 **17 个显式 env**（偏离清单的 `envFrom` 形态，且 `DOMAIN_CLIENT` 被写成 `:3080`），遂补一条 JSON patch 收敛为 `envFrom: [{configMapRef: portal-config}]` + inline 只留 `NODE_ENV` / `MONGO_URI` / `DOMAIN_CLIENT`（`http://192.168.66.10:30180`）/ `DOMAIN_SERVER` + 7 个 secret 引用。

### 2.2 三条判据（改前 → 改后）

| 判据 | 改前 | 改后 |
|---|---|---|
| 启动日志 | `scheduler NOT started`×1、`PERMANENTLY unavailable`×1 | `[schedules] engine started`（两条各 0 次） |
| `POST /api/schedules` | **503** | **401 `{"message":"No auth token"}`**（写面已武装，认证是另一层） |
| `GET /` | 200 | **200** |

- Pod：`portal-68bf7755d9-gd77j` → `portal-597bc884d4-5gk4z`，`restarts=0`
- 中断观测：1 个探测点 000（约 1s），rollout 1s，到首个 200 约 5s
- 生效 env 抽查：`SCHEDULES_SINGLE_PROCESS=true`、`DOMAIN_CLIENT=http://192.168.66.10:30180`、`PORT=3080`

> 判据原文要求「`POST /api/schedules` 不再 503」——现为 401（未带令牌），**不再 503 成立**；503 的根因（调度器未启动）已消除，401 是认证层的正常行为，不是本 issue 的失败。

---

## 三、W0-C 四项

| # | 项 | 结论 | 原文 |
|---|---|---|---|
| ① | Service endpoints 非空 | **通过（x86 旁证）** | `engine-bridge 10.42.0.29` / `mongo 10.42.0.247` / `nats 10.42.0.19` / `platform-core 10.42.0.35` / `portal 10.42.0.33` / `postgres 10.42.0.20` / `postgres-headless 10.42.0.20` —— 7 个 Service 均有地址 |
| ② | git-standin 在 arm64 的 s6/权限 | **未观测** | ARM64 目标机不可达；x86 集群内**没有** git-standin 负载（`kubectl get pods` 无匹配） |
| ③ | gitea CLI `su-exec` 提权 | **通过（x86 宿主容器 `dsh-gitea`）** | `command -v su-exec` → `/sbin/su-exec`；容器内 `uid=0(root)`；`su-exec git id` → `uid=1000(git) gid=1000(git)` |
| ④ | `DSH__ENGINE__RESOLVER=static` 建会话 | **通过** | 置 env 后 `env 生效校验：DSH__ENGINE__RESOLVER=static`；`POST /internal/sessions` 三种 body（userId+presetId+modelId / 仅 userId / userId+agentId）全 **201**，返回 `{"sessionId":"s-rvntbhla",...,"status":"ready"}`；对照组 resolver 缺省时同样 201 |

④ 的收尾：`kubectl set env deploy/platform-core DSH__ENGINE__RESOLVER-` 撤键并 rollout，收尾实测 `env=<unset>`、`image=platform-core:v31`，Pod `platform-core-5dddd8795b-4r5kn 1/1 Running` —— **env 已复原，未留残余**。

> ①② 的口径差异要说清：① 在 x86 上跑出来了，但它只证明「清单里 Service 有后端」这一条**通用**行为；**ARM64 现场**的 endpoints 仍未观测。② 完全未观测。

---

## 四、portal v8 构建（`BuleFACE/librechat-dsh` run `48244277833`）

- workflow `portal-image-build`，`main`，head `6389d4ab`，title `ci(portal): timeout 120 -> 300 (#6)`，06:30:33→06:54:58
- 失败步：`Build and push portal`（step 6），job id `148098767650`
- 根因（check-run annotation 原文）：`System.IO.IOException: No space left on device : '/home/runner/actions-runner/cached/2.338.2/_diag/Worker_20161209-063033-utc.log'` —— **runner 磁盘写满，非代码问题**
- 后果：**无 digest、未做双臂校验、未切 `deploy/releases/latest.yaml`**（切换单等用户点头）。job 日志 blob 已过期（302→404），只能取到 annotation。

---

## 五、未做项 / 未观测项（诚实清单）

| 项 | 状态 | 原因 |
|---|---|---|
| I03 ARM64 部署复核 | 未观测 | `182.92.11.47` 不可达，凭据缺 |
| W0-C ② git-standin arm64 s6/权限 | 未观测 | 同上；且 x86 集群无该负载 |
| W0-C ① ARM64 口径 | 未观测 | 仅得 x86 旁证 |
| portal v8 双臂校验 / digest | 未做 | 构建失败（runner 磁盘） |
| `latest.yaml` 切换 | 未做 | 用户明确「切换单等点头」 |
| `-test` 镜像是否常驻 dsh23 | 未决 | 已回滚 v31；**保留与否需用户指示** |

## 六、复现命令

```bash
# I03（改前/改后同令牌对比）：先 cp 探针进 Pod，再在容器内跑
kubectl -n dsh23 cp i03probe.js <pod>:/tmp/i03probe.js -c platform-core
kubectl -n dsh23 exec <pod> -c platform-core -- node /tmp/i03probe.js
# 探针令牌序：DSH_PLUGIN_SERVICE_TOKEN → DSH_MCP_SERVICE_TOKEN → DSH__ARCHIVE__INTERNALTOKEN → DSH_INTERNAL_TOKEN

# I04
kubectl -n dsh23 get cm portal-config -o jsonpath='{.data.SCHEDULES_SINGLE_PROCESS}'   # true
kubectl -n dsh23 logs deploy/portal -c portal | grep -i schedul                          # [schedules] engine started
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:30180/api/schedules    # 401

# W0-C ③
docker exec dsh-gitea sh -c 'command -v su-exec; id; su-exec git id'

# W0-C ④（置枚举后必撤）
kubectl -n dsh23 set env deploy/platform-core DSH__ENGINE__RESOLVER=static
kubectl -n dsh23 set env deploy/platform-core DSH__ENGINE__RESOLVER-
```
