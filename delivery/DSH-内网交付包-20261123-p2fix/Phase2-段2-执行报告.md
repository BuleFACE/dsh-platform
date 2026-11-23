# Phase 2 段 2 执行报告（暖池复测 · 工作区存档 · 调度器 Node24 · 四库可达性核查）

- 报告日期：2026-11-23（CST，VM 时钟 +08:00）
- 测试环境：测试 VM `192.168.66.10`（Debian 13 / k3s v1.36.5，Docker 26.1.5）；本机 Windows 11 开发机
- 环境边界：**全程未连接生产网 192.168.11.x**；段 1/段 2 代码改动已入库；收尾另修复调度器 `deployments/scale` 的 RBAC 与 PATCH 媒体类型缺陷（`node24-v2`），随本次收尾提交入库并 push；未重启/部署四库既有服务；Secret 值、Token、API Key 均未写入证据与本报告
- 证据根目录：`D:\DoubaoRepo\DSH产品化重构\_probe\phase2\segment2\`
- 判读口径：以真实 `kubectl` / HTTP / 构建输出为准，不以日志推断；结论分 **已验证 / 未验证 / 阻塞** 三档；Secret 值、Token、API Key 均未写入证据与本报告

---

## 0. 2026-11-23 阻断修复补记（本轮，覆盖旧口径）

> 本节是同日随后完成的 `CodeReview-Phase2.md` 10 条阻断修复结果；**与下文旧快照冲突时，以本节为准**。旧“247 pass / 四库仅可达性核查”口径已被取代。

| 项 | 本轮结果 | 证据 |
|---|---|---|
| 10 条阻断（BLK-1…BLK-10） | 代码侧全部转绿；含条件性 IMP-24 门闩持久化 | 逐条见 `Phase2-阻断修复报告.md` §2 与 `_probe/phase2/blockers/*/receipt.md` |
| 四库 | 已落真 PG provider + 迁移 001/002 + 归属表 + SQL 谓词；网关真实装配；**不再是“仅可达性核查”** | 真 PG `fourlib.pg.integration.test.ts` 6/6；真实 Nest + 真 PG `pg-gateway-final.log` |
| MinIO | prune await + 5xx 墓碑 + GC + failing 上报；真 MinIO 删除失败注入通过，E2E 1/1 | `archive/green/green-output.txt`、`minio-e2e-final.txt` |
| MCP | nonce/expiry/principal 入签 + FileNonceStore 重放拒绝 + 令牌联动；42 例全绿 | `_probe/phase2/blockers/mcp/receipt.md` |
| 离线门禁 | 5 包 **327 passed / 7 skipped / 0 failed**；7 skip = 真 PG 6 + 真 MinIO 1，外部补跑均通过 | `.tmp/final-gate/logs/*-test-final2.txt`、`platform-core-final3.txt` |
| lint/build | 5 包全 exit 0 | `.tmp/final-gate/logs/*-lint-final2.txt`、`*-build-final2.txt` |
| 平台启动 | local `/healthz` 200；prod 缺 `DSH__FOURLIB__PG__URL` 拒启（fail-closed） | `platform-start2.out.txt`、`platform-prod-nopg.out.txt` |
| 线上 VM | **未部署本轮 scheduler 新代码**，仍 `node24-v2`；暖池仍 2/2；arm64 / 门户 / 真四库联调未做 | 按用户约束 |

---

## 1. 结论摘要

**一行总体：** 段 2 暖池复测 10/10 项已验证 PASS；工作区存档在 Local 既有能力之上补出 MinIO 自建后端，单测与真机 E2E 双 Node 运行时 PASS；调度器 amd64 Node24 镜像已构建、固化进 containerd 并上线，轻量回归 PASS；收尾修复 scale 子资源 RBAC 与 PATCH 媒体类型后，暖池已由对账自动缩到常驻 2/峰值 8，PASS；arm64 镜像仅完成构建与 manifest 架构证明，未运行；**四库只完成可达性核查，未完成任何真实联调，不计 PASS**，阻塞项集中在四库服务未起 / 凭据缺失 / 镜像未导入 / 记忆路线未选型。

**当前线上状态（收尾快照）：** 暖池 **2/2 Running（常驻 2 / 峰值 8）**（引擎镜像 `dsh-engine:phase1-v1`，集群侧增量补 emptyDir `/workspace`）；调度器 1/1 Running（镜像 `dsh-scheduler:node24-v2`，容器内 Node v24.22.3）；`/healthz` 200 `{ok:true, ready:2, max:8}`；`/v1/status` `min=2 max=8 ready=2`、`sessions=[] queue=[]`；根盘可用 25G / 82%，`DiskPressure=False`。

| 工作项 | 结论 | 档位 | 主要依据 |
|---|---|---|---|
| 暖池复测（基线 / 分配 / 粘滞 / 强杀迁移 / draining / TTL / release / emptyDir 证据 B / 边界，共 10 项） | 10/10 PASS | 已验证 | `warmpool/receipt.md`、`warmpool/status.json`、`warmpool/final-status.json` |
| 工作区存档：LocalArchiveStore 既有；MinIO 自建后端 + 零依赖 SigV4 + archive/restore/artifact E2E | 代码、单测、真机 E2E 已验证；生产化（高可用 / secretRef 解析 / 离线打包）未验证 | 已验证（局部）+ 残余风险 | `minio/minio-archive-receipt.md`、`minio/e2e-node22.txt`、`minio/e2e-node24.txt` |
| 四库可达性（WeKnora / 准绳 zs / dsh-mnemon / mem0 / TAM） | 部分可达、不可达、未部署三类并存；**未发任何写请求，未真实联调** | 阻塞 | `fourlib-reachability/receipt.md`（§1 矩阵） |
| 调度器 Node24 amd64 | 构建 → 导入 containerd → 上线 → allocate/release 回归，全部通过 | 已验证 | `scheduler-node24/receipt.md` §7、`deploy-rollout-evidence.txt` |
| 收尾缩容至常驻 2 / 峰值 8 | 修复 RBAC `deployments/scale` 与 PATCH 媒体类型 415 后，对账自动 8→2；`ready=2 max=8`，回收 6 Pod、RSS 释放 425.1 MB，MinIO/其他服务无影响 | 已验证 | `scale-down/receipt.md`、`scale-down/status.json`、`scale-down/step22-scale.txt`、`scale-down/step23-verify.txt` |
| 调度器 arm64 | 构建成功，manifest/config blob 证明 `architecture=arm64`；**未导入 containerd、未在 x86 运行** | 未验证（运行时） | `scheduler-node24/arm64-manifest-proof.txt`、`build-arm64.log` |
| 本地质量门 | 5 包合计 **247 pass / 1 环境门控 skip**；platform-core 在 Node 22 与 Node 24 双运行时均 163 pass + 1 skip；lint/build exit 0 | 已验证 | `final-gate.txt`、`minio/node22-test.txt`、`minio/node24-test.txt` |

---

## 2. 环境基线（12:08 后干净节点）

### 2.1 节点与池基线（step 0 快照）

| 项 | 实测值 | 证据 |
|---|---|---|
| 时钟 | 2026-11-23T12:15:08+08:00 | `warmpool/baseline.txt` |
| 根盘 | 139G 总量，可用 27G，已用 81% | `warmpool/baseline-status.json` |
| 节点压力 | `DiskPressure=False`、`MemoryPressure=False`、Ready=True | 同上 |
| 暖池 | `warmpool` 8/8 Running | 同上 |
| 调度器 | 1/1 Running；`/healthz` 200 `{ok:true, ready:8, max:8}`；`/v1/status` `sessions=[] queue=[]` | 同上 |
| 线上引擎 Deployment 实况 | 镜像 `192.168.66.10:30002/myapps/dsh-engine:phase1-v1`，replicas 8，limits `cpu 2 / mem 2Gi`，requests `100m / 64Mi`，注解 `dsh/revision=phase1-v1` + `restartedAt`；**补丁前 volumes / volumeMounts 均为空** | `warmpool/baseline.txt` |

### 2.2 磁盘过程与 vllm 释放复盘

| 时点 | 根盘可用 | 已用% | 证据 |
|---|---|---|---|
| 开工基线（12:09 背景口径 / 12:13 首测） | 27G | 81% | `scheduler-node24/df-after-arm64.txt` 对照 |
| MinIO 部署后 | 25G | — | `minio/minio-archive-receipt.md` §1 |
| 调度器 amd64 构建 + 导入后 | 26G | 81% | `scheduler-node24/df-after-amd64.txt` |
| 调度器 arm64 构建后 | 25G | 82% | `scheduler-node24/df-after-arm64.txt`、`final-state.txt` |

全程可用空间 >10G 停止线，未触发 image GC 驱逐。

**vllm 大层释放复盘（引自 `docs/engine-image-v1.md` §9.9）：** `vllm/vllm-openai` 与 `docker.m.daocloud.io/vllm/...` 两个 tag 指向同一 image ID，且一个 `Created` 状态容器以 pin 方式钉住共享层；只删 tag 不会归还空间。处置：先 `docker inspect pin` 留证到 `VM:/home/raticat/pin-container-inspect.json`，再删容器，25G 才真正释放。**清理大镜像前必须查 `docker ps -a` 与 `docker image inspect` 的共享层引用，不能只看 `docker images` 的 tag 数。**

### 2.3 过程磁盘纪律

两个调度器 `docker save` 临时 tar（181M / 176M）取证后已删除；未清理任何 vllm / 跨线镜像；未动 warmpool / weknora / dify 镜像；VM 临时补丁文件 `/tmp/warmpool-patch.json` 已清理。

---

## 3. 暖池复测（10/10 PASS）

范围：仅操作 `dsh-engine` 暖池 Deployment/Pod 与 `dsh-scheduler` 临时 TTL env（已恢复）；未碰调度器镜像（本段上线动作除外，见 §6）、未碰其他命名空间工作负载。

### 3.1 逐项结果

| # | 项目 | 结论 | 关键事实（会话 / Pod / 端口） | 证据 |
|---|---|---|---|---|
| 0 | 基线快照 | PASS | 见 §2.1 | `baseline.txt`、`baseline-status.json` |
| 1 | 增量补 emptyDir `/workspace` 卷 | PASS | `kubectl patch deploy warmpool --type=strategic` 增量加 volume `{name: workspace, emptyDir: {}}` 与 mount `/workspace`；**保留未改** 镜像 `phase1-v1`、limits/requests、注解、SA token 自动挂载；滚动后 8/8 Running（新 RS `warmpool-6b7bdb77bf`），逐 Pod 核验均挂 `/workspace`（`drwxrwxrwx root`），写探测 `RW_OK`；未整份 apply 占位清单 | `step1-emptyDir-patch.txt` |
| 2a | 分配新 session | PASS | `probe-seg2-a-121838` → Pod `warmpool-6b7bdb77bf-4ldxd`，engineUrl `http://192.168.66.10:30657`，`created=true`，HTTP 200；引擎 `/healthz` 200，`version=0.2.1-rc.3` | `alloc-a-1.json` |
| 2b | 同 session 粘滞（无忙锁） | PASS | 同 sessionId 再次 allocate：Pod 仍 `4ldxd`，`created=false`；审计「sticky 同 sessionId 粘滞返回既有实例」 | `alloc-a-2-sticky.json` |
| 2c | 强杀迁移：删 Pod → 8/8 → 重分配 | PASS | 源会话 `probe-seg2-a2-121959` → `nllqp`（:30552）；删除后 RS 重建 `pw9df`，对账 `pod-gone` 摘除旧实例与会话；重分配 HTTP 200 → 新 Pod `vn49r`（:32088），`created=true`；**未出现 429 `SESSION_RESTORE_PENDING`**（门闩从未置 pending，直接新绑定）；旧 Pod emptyDir 随销毁丢失，本次未触发任何自动恢复路径 | `fix-alloc-a-1.json`、`fix-alloc-a-3-remigrate.json`、`step2a-fix.txt` |
| 2d | draining 对账回收 + 分配不落 draining | PASS | 取无会话空闲 Pod `d4c6f`，打注解 `dsh/scheduler-draining=true`；审计 `drain-recycle`（2026-11-23T04:20:20.888Z，「draining 实例无存量会话，回收并等待重建」），重建 `hp442`；回收后 8 个 Pod 均无 draining 注解；再分配 `probe-seg2-b2-121959` → `zp7lv`（:30187），注解无 draining；draining 窗口内 `ready=7` | `fix-drain-recycle-audit.json`、`fix-alloc-b-draining.json`、`step2a-fix.txt` |
| 2e | 空闲 TTL 回收（临时 60s）→ 恢复 900 | PASS | 临时注入 `DSH__SESSION_POD__IDLE_TTL_SECONDS=60` 并 rollout 1/1；`probe-seg2-c2-122519` → `lj4ls`（:30752）；审计 `idle-ttl-reclaim`（04:27:21.358Z，「空闲 89s 超过 TTL，回收会话」），随后 release 回池，`sessions=[]`；env 覆盖移除后 Deployment env 仅剩 `DSH__TOKEN` secretKeyRef；ConfigMap `DSH__SESSION_POD__IDLE_TTL_SECONDS=900` 未改，回落 900；调度器 1/1 | `ttl2-alloc-c.json`、`ttl2-status-after-reclaim.json`、`step2b-fix-ttl-release.txt` |
| 2f | release 后会话清空 | PASS | `probe-seg2-d-122132` release 204；恢复 900 后复测 `probe-seg2-e-122519` → `vk9kj`（:30532），release 204；最终 `sessions=[] queue=[]` | `release-alloc-d.json`、`release2-alloc-e.json`、`release2-status-final.json` |
| 3 | emptyDir 证据 B：标记随 Pod 销毁丢失，重建后不存在、无自动 restore | PASS | 源 `probe-seg2-f-122852` → `pwdpx`（:30302）；标记 `/workspace/probe-seg2-f-122852/work/marker.txt`，58 字节，源 Pod sha256 `dcf5a841411912837f5a83fbb7a2859d16f96fdbd99885ffb2228405faff1502`；删 `pwdpx`，RS 重建 `7h4nt`，对账 `pod-gone` + `service-gone`；重分配 `pw9df`（:31285），`created=true`；新 Pod `/workspace` 仅含 `.`/`..`，目标路径 **ABSENT**；8 个暖池 Pod 全量扫描无 `FOUND`；新 Pod 日志仅 `[bridge] engine-bridge listening`，无 restore-state pending 门闩；PVC `dsh-engine-data`（2Gi local-path）仅被 `dsh-engine-test` 挂载，8 个暖池 Pod 均不挂 PVC | `evidB-alloc-1.json`、`evidB-alloc-2.json`、`evidB-status-final.json`、`step3-evidB.txt` |
| 4 | 安全边界与收尾 | PASS | 仅动暖池 Deployment/Pod 与临时 TTL env（已移除）；未删 PVC/命名空间；harbor / weknora / dify / dsh / dsh-registry / mem0 等未动；未 git；未连 192.168.11.x；收尾根盘 25G，`DiskPressure=False`；Token 仅在 VM shell 内从 Secret 读取使用，未回显、未落盘 | `step4-final.txt`、`final-status.json` |

### 3.2 关键 Pod 前后对照

| 时刻 | 暖池 Pod（8 副本） | 调度器 |
|---|---|---|
| 基线 12:15 | RS `557c7cb749`：4k87w / 6sbkn / 84cx8 / 9psqq / hstv5 / sjm8c / tbzc9 / tpbjh | `scheduler-68c7b97d48-sr6xk` 1/1 |
| 补丁后 12:16 | RS `6b7bdb77bf`：4ldxd / d4c6f / k26p9 / lj4ls / nllqp / vk9kj / vn49r / zp7lv | 1/1 |
| 迁移 / 回收 / 重建后 | `7h4nt / hp442 / k26p9 / lj4ls / pw9df / pwdpx→7h4nt / vk9kj / vn49r / zp7lv`（滚动替换） | 重启后 `scheduler-68c7b97d48-27n8q` 1/1 |
| 收尾 12:30 | `7h4nt / hp442 / k26p9 / lj4ls / pw9df / vk9kj / vn49r / zp7lv` 8/8 | 1/1，env 仅 `DSH__TOKEN`，TTL 回落 900 |

### 3.3 线上旧代码与仓库新代码的差异（必须如实标注）

- 线上 scheduler `phase1-v1` 构建：`/v1/status` **无 `instances` 数组**；allocate 响应 **无 `workspaceGeneration` 字段**（源码 HEAD 已有）；复测 Pod 集合改由 `kubectl` 列表取得。结论以线上实测输出为准，不按仓库字段推断线上行为。
- 两次早期尝试转录保留备查、**不作为验收依据**：首次 TTL 尝试（`step2b-ttl-release.txt`）调度器重启后首个 POST allocate 超时 `curl(28)`，会话未建成；修正版 `step2b-fix-ttl-release.txt` 加静置窗口与重试后通过。首次迁移尝试（`step2a-retest.txt`）在对账摘除死 Pod 前重分配，粘滞到已死 Pod；修正版 `step2a-fix.txt` 等待对账摘除后再迁移。
- 证据 B 诚实备注：标记内 `rand=` 字段为空——容器内 `dash` 不展开 `$RANDOM`；唯一性由 sessionId + `epoch=1795408133` + sha256 保证，未伪造内容或哈希。

### 3.4 收尾缩容：8 → 常驻 2（峰值 8）

| 项 | 缩前 | 缩后 | 证据 |
|---|---|---|---|
| 暖池 ready | 8/8 | **2/2** | `scale-down/baseline3.json`、`scale3.json` |
| `/healthz` | 200 `ready=8 max=8` | **200 `ready=2 max=8`** | `verify3.json` |
| `/v1/status` pool | `min=0 max=8 ready=8` | **`min=2 max=8 ready=2`** | 同上 |
| 暖池 Pod | 8 个：`7h4nt/hp442/k26p9/lj4ls/pw9df/vk9kj/vn49r/zp7lv` | 2 个：**`lj4ls/pw9df`**；回收 6 个：`7h4nt/hp442/k26p9/vk9kj/vn49r/zp7lv` | `step22-scale.txt` |
| PID1 RSS 合计 | 567.8 MB | 142.7 MB | `baseline3.json`、`verify3.json` |
| RSS 释放 | — | **425.1 MB**（free 口径 used −264 MB / available +264 MB，含缓存波动，仅辅助） | 同上 |
| 调度器 | 1/1，`pool=0/8/8` | **1/1 RESTARTS=0，`pool=2/8/2`** | `step23-verify.txt` |
| MinIO / 其他服务 | 200；dify 15 / harbor 8 / tam 3 / weknora 5 / zhunsheng 5 / dsh-registry 3 / kube-system 5 / portainer 1 / dsh 1 | **不变，无新增重启** | 同上 |

- 缩容由调度器对账 `scaleDeployment` 完成，Deployment 事件 `ScalingReplicaSet ... from 8 to 2`；**未手工 delete/scale Pod**，TTL=900、draining、对账逻辑未改。
- 收尾暴露并修复两个 scale 链路缺陷：① Role `warmpool-manager` 只有 `deployments`、缺子资源 `deployments/scale`，PATCH 403；② `rest-client.ts` 对 scale 子资源发 `application/json`，apiserver 415，改为 `application/merge-patch+json` 后成功。修复前后各回滚一次到 8/8，未造成业务影响。
- **口径说明：** `warmPool.size` 决定 Deployment 副本数，`min` 是下限，`max` 是配置上限；Phase 1 **没有按需自动扩容**，`max=8` 是健康检查/配置口径的峰值。需要 8 并发真机验证时，临时把 `MIN/SIZE` 拉回 8，验完再缩回 2；**常驻 2/峰值 8 是资源受限下的运行基线，不是能力上限**。

---

## 4. 工作区存档（Local 既有 + MinIO 自建）

### 4.1 现状与部署

| 项 | 事实 | 证据 |
|---|---|---|
| LocalArchiveStore | 既有：`local-archive-store` 单测 2 例；`workspace-archive.service` 单测 7 例 | `final-gate.txt` |
| MinIO 容器 | `dsh-minio`，镜像 `dsh/minio:local`（230MB），端口 9000/9001，数据目录 `/home/raticat/phase2-segment2/minio-data` | `minio/vm-containers.txt`、`vm-image.txt` |
| API / Console / Bucket | `http://192.168.66.10:9000`、`http://192.168.66.10:9001`、桶 `dsh-archive`（本机探测 200） | `minio-archive-receipt.md` §1、`vm-bucket-list.txt` |
| 版本 | MinIO RELEASE.2025-09-07T16-13-09Z（go1.24.6 linux/amd64） | `vm-minio-version.txt` |
| 凭据 | AK/SK 现场生成；仅存 VM `/home/raticat/phase2-segment2/minio.env`（权限 600）与本地 `.tmp-vitest/minio.env`（gitignored）；**证据目录与日志不含凭据** | `minio-archive-receipt.md` §1 |

**部署方式偏离说明：** VM 上 docker.io 直连超时，quay.io 及各 dockerhub 镜像源（daocloud、1ms.run、dockerproxy、xuanyuan 等）均无法拉取 `minio/minio` 镜像（denied / manifest unknown / 限流）。改为从 GitHub Release 拉取官方 `minio` / `mc` linux-amd64 二进制（sha256sum 校验通过），复用本地已缓存 `alpine:latest` 基座在 VM 本地打包 `dsh/minio:local`；mc 仅 VM 侧排障用，不进平台依赖。

### 4.2 代码改动（platform-core，零新增三方依赖）

| 文件 | 职责 |
|---|---|
| `src/archive/minio-s3-client.ts`（294 行） | 零依赖 S3 兼容客户端：`node:crypto` 手写 SigV4，`node:http/https` 传输；PUT / GET / DELETE / ListObjectsV2（翻页）；404 语义、非 2xx 抛错；传输层 `S3Transport` 可注入桩 |
| `src/archive/minio-archive-store.ts`（242 行） | `MinioArchiveStore implements ArchiveStore`；键按 session/generation 隔离；语义对齐 Local：先载荷后清单、缺失/损坏返回 null、内容寻址去重、prune 尽力而为不抛；另暴露内部 `readArtifact` 供 E2E 读回 |
| 单测 | 客户端 6 例、Store 8 例、配置 4 例；E2E 1 例（`DSH_E2E_MINIO=1` 且凭据齐备才执行，否则整组跳过） |
| 配置与装配 | `config.loader.ts` 扩 `endpoint/bucket/accessKey/secretKey/secretRef/region/prefix`；`archive.module.ts` 按 `store.type` 选 Local/MinIO，服务注入 `ARCHIVE_STORE` 端口；`config/base.yaml` 留 minio 空占位字段，真实值只走环境变量 |

### 4.3 真机 E2E 结果

| 运行时 | 结果 | 证据 |
|---|---|---|
| Node 22.23.2 | 1 passed（146ms） | `minio/e2e-node22.txt` |
| Node 24.11.0 | 1 passed（62ms） | `minio/e2e-node24.txt` |

E2E 覆盖：归档第 1 代 → 列表 `[1]` 完整 → 清空工作区后恢复，文件字节与归档前一致；产物上传读回字节一致、二次上传去重且引用不变；不存在代次 / 产物均返回 null（404 不抛）。桶内对象清单见 `vm-bucket-list.txt`（`generations/<sid>/1.tar.zst` + `1.manifest.json`，`artifacts/<sid>/<hash>` + `.meta.json`）。

### 4.4 配置键清单

| yaml 键（`archive.store.*`） | 环境变量 | 说明 |
|---|---|---|
| `type` | `DSH__ARCHIVE__STORE__TYPE` | `local`（默认）/ `minio` |
| `localPath` | `DSH__ARCHIVE__STORE__LOCALPATH` | local 后端根目录 |
| `endpoint` | `DSH__ARCHIVE__STORE__ENDPOINT` | MinIO/S3 地址 |
| `bucket` | `DSH__ARCHIVE__STORE__BUCKET` | 存档桶名 |
| `accessKey` | `DSH__ARCHIVE__STORE__ACCESSKEY` | 内联 AK |
| `secretKey` | `DSH__ARCHIVE__STORE__SECRETKEY` | 内联 SK |
| `secretRef` | `DSH__ARCHIVE__STORE__SECRETREF` | 密钥引用名（预留，见 §9） |
| `region` | `DSH__ARCHIVE__STORE__REGION` | 默认 `us-east-1` |
| `prefix` | `DSH__ARCHIVE__STORE__PREFIX` | 对象键统一前缀（多租户隔离可选） |

守卫口径：`type=minio` 时 endpoint、bucket、凭据（AK/SK 内联 **或** secretRef）缺一不可；非 local 拒绝启动，local 允许占位并打 WARN。

### 4.5 残余风险（未验证 / 后置）

1. **secretRef 未接密钥管理**：当前守卫认可 secretRef 非空作为凭据来源声明，但工厂仍直注 AK/SK；上线前需部署层 / 密钥管理把 secretRef 解析为实际 AK/SK 后注入环境变量。
2. 单机单盘：联调用 MinIO 单驱动器、无纠删码冗余；生产高可用 / 多盘部署另议。
3. SigV4 能力收窄：仅实现存档所需 PUT/GET/DELETE/ListObjectsV2；未实现预签名 URL、分段上传、桶策略 / 生命周期管理。
4. 桶内探针残留：`probe.txt`、`probe-*`、`e2e-*` 对象保留在 `dsh-archive`（专用探针桶），可按需清理。
5. 离线打包：`dsh/minio:local` 基于 VM 本地 alpine 基座与 GitHub 二进制；生产物理隔离环境需另行导出镜像与二进制归档；平台侧无新 npm 依赖。
6. artifact 引用形态：MinIO 后端 ref 为 `s3://<bucket>/<key>`（本地为 `file://`）；端口类型 `ArchiveArtifactRef.ref` 为字符串，消费方需兼容两种形态。

---

## 5. 四库可达性矩阵（只读核查，未联调）

> 操作边界：仅 `kubectl get/describe/logs`、`docker ps/images`、`ss`、`systemctl status/cat`、集群内 `exec` 只读命令与 VM 本机 `curl GET`；**未 apply/patch/delete/rollout，未写任何库，未重启/部署服务**。Secret 值未写入证据文件，仅记录键名。

| # | 四库 | 对象 / 命名空间 | 探测结果 | 可达性 | 根因 / 主要缺失项 | 所需凭据或配置 |
|---|---|---|---|---|---|---|
| 1 | 知识 | WeKnora `app` / `weknora` | Pod 1/1 Running，RESTARTS 3；svc `app` 10.43.185.206:8080；`GET /health` → **200** `{"status":"ok"}`；`/`、`/healthz`、`/api`、`/docs`、`/openapi.json`、`/v1/models`、`/api/v1/datasets`、`/api/auth/login`(GET) 等 → **401** `{"error":"Unauthorized: missing authentication"}` | **部分可达**：健康探针通；业务 API 全部 401 | 登录端点 / 授权方式未实测（无凭据）；业务路由与数据集接口清单未取得；机器账号缺失；**未发 POST 登录请求** | JWT；值在 secret `weknora-secrets/JWT_SECRET`（另有 `SYSTEM_AES_KEY`、DB/Redis 凭据）；需提供登录方式、路由清单、集群内 base URL |
| 2 | 知识 | WeKnora `docreader` / `weknora` | **0/1 Running，CrashLoop**，RESTARTS 5–6；svc `docreader` 10.43.56.59:50051 (gRPC)；TCP 50051 **refused** | **不可达** | 探针失败根因：`/usr/bin/grpc_health_probe: exec format error`，liveness/readiness 反复 SIGKILL（exit 137）；上一轮日志显示 gRPC server 曾在 50051 ready，`GRPC_AUTH_TOKEN` 未设（无鉴权）、TLS off——被杀循环的是探针二进制（架构不符 / 可执行位），非应用本体 | 修镜像内探针二进制架构 / 可执行位，或调整探针命令 |
| 3 | 知识 | WeKnora `frontend` / `weknora` | 1/1 Running，0；svc `frontend` NodePort **30081**；`GET http://192.168.66.10:30081/` → **200** `text/html` | **可达（仅 UI，非 API 通路）** | 不能作为网关知识检索端点 | — |
| 4 | 规则/参数 | 准绳 `zs-db` / `zhunsheng` | `zs-db-0` 1/1 Running，0；svc `zs-db` ClusterIP None:5432，endpoint 10.42.0.29:5432；TCP 5432 **OPEN**；DB `zhunsheng`，pg_trgm 1.6，15 张表；行数 **rules 8 / params 7 / rule_versions 11 / param_versions 14** | **集群内可达（仅数据库层）** | 无面向网关的规则 / 参数 HTTP API；直连 PG 不在当前网关适配设计内 | DB 账号在 secret `zs-secret`（`postgres-password`、`dsn-postgres`、`dsn-app`，值 REDACTED） |
| 5 | 规则 | 准绳 `zs-api` / `zhunsheng` | **0/1 ImagePullBackOff** ×2 副本；svc 10.43.160.89:**8000**，endpoints 为空；`GET /` 与 `/health` → **000** connection refused | **不可达** | 镜像引用生产 Harbor `192.168.11.50:30090/weknora/zs-api:0.1.0` → `dial tcp 192.168.11.50:30090: i/o timeout`；x86 镜像在 docker daemon 但**未导入 k3s containerd**；探针定义 `/healthz`、`/readyz`，容器端口 8000 | 导入 x86 镜像到 k3s containerd（或 retag 本地 Harbor 并修 deployment image）；服务令牌 / MCP 客户端凭据 |
| 6 | 规则 | 准绳 `zs-mcp` / `zhunsheng` | **0/1 ImagePullBackOff**；svc 10.43.37.201:**8080**，endpoints 为空；`GET /`、`/health` → **000** refused | **不可达** | 同上镜像拉取阻塞 | 同上 |
| 7 | 规则 | 准绳 `zs-web` / `zhunsheng` | **0/1 ImagePullBackOff**；svc `zs-web` NodePort **30888**:8080；`GET /` → **000** refused | **不可达** | 同上 | 同上 |
| 8 | 记忆 | dsh-mnemon（引擎内插件）/ `dsh-engine`、`dsh` | warmpool×8、dsh-engine-test 均 1/1 Running；**引擎镜像内全盘 `find -iname '*mnemon*'` 无结果**；旧 `dsh` ns Pod 的 `web` profile 内装 `dsh-mnemon ^0.5.37` 全家桶；引擎内无独立记忆 HTTP Service/端口 | **不能作为远程 HTTP 记忆通路** | dsh-mnemon 是**进程内 DSH 插件**，按 `docs/dsh-mnemon-contract.md` §4 不暴露独立 HTTP REST；网关 `HttpMnemonTransport` 期望独立 HTTP endpoint；头less profile 未装插件；DSH_HOME 在新 Pod 为空 | 定「内置插件进程内调用」或「独立 HTTP 适配层」路线；头less profile 是否内置插件清单；DSH_HOME 持久化方式（卷 / 镜像烘焙） |
| 9 | 记忆 | mem0 / `mem0` | **无 Pod / Deploy / Service**；仅 ConfigMap `mem0-pg-init`（vector、pgcrypto 初始化）+ secret `mem0-secret`（键：`ADMIN_API_KEY`、`JWT_SECRET`、`OPENAI_API_KEY`、`POSTGRES_PASSWORD`） | **未部署** | mem0 server 缺失；secret 与初始化脚本已就位 | server endpoint（待部署）；上述 4 个键的引用键 |
| 10 | 记忆/知识（遗留栈） | TAM `tdai-memory` / `tam` | core / hub / proxy 均 1/1 Running（27d）；core 10.43.18.23:**8420**；hub 10.43.105.165:**8125**(panel) / **8424**(knowledge, NodePort 31250/31284)；proxy 10.43.22.91:**8096**(NodePort 30096)；core `/health` → **200** `status ok, vectorStore true, embeddingService false, ftsAvailable true, stateBackend connected`；hub `:8424/v3/knowledge` → **401** `unauthorized: valid service key required`；core 上 `/v1/memories`、`/v1/recall`、`/memory.add`、`/memory.recall` 等候选路径 → **404** | **部分可达；契约与本项目网关 MemoryPort 不一致** | 上游 LLM `192.168.66.12:32100` TCP **不通**，proxy 连通性检查 `some_failed`；抽取 / 召回 LLM 能力降级；契约为 serviceId + serviceToken、`x-team-id/x-agent-id/x-task-id` 头、`/v3/knowledge` 等路径、响应结构不同 | 若采用：`KNOWLEDGE_SERVICE_KEY`、`MEMORY_CORE_GATEWAY_API_KEY`、serviceId；头映射规则；不建议复用 mnemon 键位 |
| 11 | （任务通路，非四库） | dsh-adapter / 宿主机 systemd | active (running)，PID 1023，内存 16.3M；host **18080**；`GET /health` → **200** `{"ok":true,...,"running":0,"max_concurrency":2}`；路由 `/v1/tasks`、`/v1/sessions` | 可达（任务提交通路） | 无记忆 / 知识 / 规则端点；不属四库对接范围；`X-Adapter-Token` 当前未设令牌 | — |

### 5.1 差异与未覆盖口径

- **本段未完成真实联调**：未发送任何 POST / 写入；WeKnora 登录端点为候选探测，未取得 200 会话；TAM / mem0 写接口字段未核对。上表所有「可达」仅指健康探针 / 网络层可达，不代表业务通路打通。
- 网关期望 vs 实际：mnemon HTTP endpoint + `/memory.add`、`/memory.recall` JSON 契约——进程内插件形态不匹配；mem0 provider endpoint + apiKeyRef——缺服务；KnowledgePort 接 WeKnora 检索——鉴权与文档解析链路均未就绪；RulePort/ParamPort 接准绳——数据库可评审对接，API 层阻塞；跨作用域 `platform/assistant/user/project` 合并——网关侧 fourlib 内存实现已具备，远端作用域映射未接。
- 仓库侧缺口：knowledge/rule/param 远端适配器代码与配置段尚未落地；`config/base.yaml` 现有 `gateway.mnemon.*`、`gateway.mem0.*` 键，尚无 knowledge/rule/param 远端 endpoint 配置键。
- 未覆盖 / 不确定项：WeKnora 业务 API 路由与鉴权协议（401 拦截后未能进入路由层）；zs-api/zs-mcp 启动后的健康路径、查询接口与鉴权头（服务未起，依据探针定义与部署配置推断，未实测）；dsh-mnemon 原生 provider 记忆读写格式；TAM 完整路由表（404/401 不代表路由不存在）。

---

## 6. 调度器 Node24 / arm64 构建与上线

### 6.1 镜像清单

| 架构 | 镜像 tag | docker image ID | 镜像大小 | arch/os | containerd 固化 | 运行时核验 |
|---|---|---|---|---|---|---|
| linux/amd64 | `192.168.66.10:30002/myapps/dsh-scheduler:node24-v1` | `121e6a7aced7` | 182,799,052 B（docker 183MB / ctr 180.2 MiB） | amd64 / linux | 已导入 k3s containerd，`sha256:c4031877bafdffefc5e9bf84f1faa5cf17c55c5111fd7a20076f343134da9bbb`，`io.cri-containerd.image=managed` | `node -v` = **v24.22.3**（amd64 原生执行） |
| linux/arm64 | `192.168.66.10:30002/myapps/dsh-scheduler:node24-arm64-v1` | `2f34372280aa` | 177,750,004 B（docker 178MB） | arm64 / linux | **未导入**（仅存 docker daemon） | 未在 x86 强跑（按要求） |

- 两镜像 `Cmd` 均为 `["node","packages/scheduler/dist/main.js"]`；entrypoint 为 node alpine 默认 `docker-entrypoint.sh`。
- arm64 架构证明：导出 tar 后读 `manifest.json` → config blob `blobs/sha256/2f34372280aa97828920d4481ad00ca6127944743d7b48d305651c6e068a1d85`，`architecture=arm64`、`os=linux`、9 层（`arm64-manifest-proof.txt`）。

### 6.2 构建过程要点

- 本地准备：Node22 编译 dist（`pnpm -F @dsh/scheduler build`，tsc CommonJS，`dist/main.js` 在位）；构建上下文打包 `scheduler-context.tar.gz`（90,911 B）经 SFTP 上传 VM `/tmp/dsh-sched-ctx/` 解包。
- amd64：default docker driver，`--platform linux/amd64`，`--build-arg NODE_IMAGE=node:24-alpine`；基础镜像清单 digest `sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5`；构建约 7s；`docker save` → `k3s ctr -n k8s.io images import`；`ctr ls` 已见该 tag。
- arm64：前置 `tonistiigi/binfmt --install arm64`，qemu-aarch64 已注册；buildx `dsh-multi`（docker-container，buildkit v0.34.2），`--platform linux/arm64`，`--load` 回 docker daemon；构建约 106s（基础层拉取 72.0s，qemu 下 pnpm install 25.0s，111 包）。

### 6.3 amd64 上线记录（phase1-v1 → node24-v1，12:34–12:37 +08:00）

| 项 | 结果 | 证据 |
|---|---|---|
| 上线前基线 | deploy replicas=1，image `.../dsh-scheduler:phase1-v1`，pullPolicy `IfNotPresent`；Pod `scheduler-68c7b97d48-27n8q` 1/1，RESTARTS=0，AGE 6m48s，IP 10.42.0.98 | `deploy-rollout-evidence.txt` |
| 变更 | 首次 strategic JSON patch 经远端 zsh 引号转义未生效（已核实镜像未变、无半成品状态）；改用 `kubectl set image deploy/scheduler scheduler=...:node24-v1`，pullPolicy 保持 `IfNotPresent`；`rollout status` 成功 | 同上 |
| deploy 上线后 | image `...:node24-v1` / `IfNotPresent`，replicas=1 | 同上 |
| Pod | `scheduler-6b66878d7b-4z2px`，1/1 Running，**RESTARTS=0**，IP 10.42.0.100 | 同上 |
| 容器内 Node | `exec -- node -v` → **v24.22.3** | 同上 |
| 启动日志 | `scheduler listening 0.0.0.0:8200 env=test pool=0/8/8` | 同上 |
| `/healthz`（NodePort 30820） | HTTP 200，`{"ok":true,"ready":8,"max":8}` | 同上 |
| `/v1/status` | pool ready 8/8，`sessions=[]`，`queue=[]`，8 个暖池实例 idle | 同上 |
| 轻量回归 allocate→release | allocate `node24-rollout-check` → `warmpool-6b7bdb77bf-vn49r`，engineUrl `http://192.168.66.10:32088`，`created=true`；release HTTP 204；回归后 ready 8/8，审计 allocate/release 各一条 | 同上 |

### 6.4 镜像留存与回滚

- containerd 同时保留：`node24-v2`（当前生效，180.2 MiB amd64，`sha256:1b51966f...450455`）、`node24-v1`（180.2 MiB，`sha256:c4031877...`，保留可回滚）与 `phase1-v1`（176.6 MiB amd64，`sha256:f8ec036ea10e92a26d3d6c5dc29c249211e4567e95aaf1de2825adaf84f88585`，**保留可回滚**）。
- 上线后观察 2m20s：无 CrashLoop、无健康失败、无重启；**未回滚**，保留新镜像。
- 偏差与未做项：Docker Hub 直连基础层停滞（57.42MB 主层卡在 0B 约 6 分钟），绕行 `docker.m.daocloud.io` 镜像站预拉并 retag，digest 与原定 Docker Hub 清单一致；arm64 未导入 containerd；未做容器内调度器全量启动冒烟（镜像内 `DSH_ENV=test` 且 `externalHost` 由环境注入，脱离集群启动会被既有启动守卫 fail-fast，不构成有效用例；运行时版本与架构已分别核验）。

### 6.5 收尾镜像 node24-v2（scale 修复）

| 项 | 结果 | 证据 |
|---|---|---|
| 代码修复 | `packages/scheduler/src/k8s/rest-client.ts`：`request()` 支持 contentType；`scaleDeployment()` PATCH 改 `application/merge-patch+json` | 本地 lint/build 0、39/39 pass |
| 镜像 | `192.168.66.10:30002/myapps/dsh-scheduler:node24-v2`，docker ID `27d11a33f9de`（183MB），containerd digest `sha256:1b51966f…450455`（180.2 MiB amd64），Node v24.22.3 | `scale-down/step18b-build.txt`、`step20-import.txt` |
| 上线 | Deployment 切到 v2，1/1 RESTARTS=0；随后 ConfigMap `2/8/2`，对账自动缩到 2/2 | `step21-deploy-baseline.txt`、`step22-scale.txt` |
| 回滚留存 | 旧 `node24-v1` 保留；回滚路径 `set image` 回 v1 + ConfigMap `0/8/8` | `step23-verify.txt` |
| 构建坑 | corepack 默认源拉 pnpm 被阻断，构建上下文 Dockerfile 注入 `COREPACK_NPM_REGISTRY=${NPM_REGISTRY}` 走 npmmirror；仓库源码未改此构建逻辑 | `step18b-build.txt` |

---

## 7. 质量门与提交链

### 7.1 本地测试结果（`final-gate.txt`，2026-11-23 12:50）

| 包 | Test Files | Tests 结果 |
|---|---|---|
| `@dsh/shared` | 3 passed | **25 passed** |
| `@dsh/engine-bridge` | 2 passed | **18 passed** |
| `@dsh/scheduler` | 6 passed | **39 passed** |
| `@dsh/desktop` | 1 passed | **2 passed** |
| `@dsh/platform-core` | 27 passed / 1 skipped | **163 passed / 1 skipped**（164 总数） |
| **合计** | — | **247 passed / 1 环境门控 skip / 0 失败** |

- 唯一 skip：`minio-archive-store.e2e.test.ts`，无 `DSH_E2E_MINIO=1` 且凭据齐备时整组跳过（环境门控，非失败）。
- platform-core 双运行时复核：Node 22.23.2 与 Node 24.11.0 均 27 passed / 1 skipped、163 passed / 1 skipped；lint `eslint src --max-warnings=0` exit 0；`tsc -p tsconfig.build.json` `BUILD_EXIT=0`（`minio/node22-{lint,test,build}.txt`、`node24-{lint,test,build}.txt`）。
- 真机 E2E：Node 22 / Node 24 各 1 passed（§4.3）。
- 备注：运行 Node 22 时 pnpm 告警 `wanted node >=24 <25`，不影响本段测试判定；平台基线 Node 决策见 `docs/node-baseline-decision.md`。

### 7.2 提交链（只读核对本地 `.git/logs/HEAD`；已 push Gitee main）

| 提交 | 说明 |
|---|---|
| `aa19dc1` | feat(m2.6)：工作区存档服务与 purge 失败语义 |
| `628eb10` | feat(m2.1-m2.3)：四库作用域、网关端口与 MCP 令牌 |
| `721f77b` | feat(m2.0,m2.5)：安全加固、参数外置与调度器存档门闩 |
| `70b4a32` | fix(m2.6)：存档保留代在删除不可用时逻辑离场 |
| `e961cf3` | feat(m2.6)：MinIO 存档适配与真机端到端 |
| `d049f79` | docs：补镜像 GC 离线导入与 purge 失败口径 |
| `cacd6a0` | docs：Phase 2 段 2 执行报告与遗留登记 |
| `3a9e950` | feat(scheduler)：暖池常驻 2/峰值 8 基线，修复 scale 子资源 RBAC 与 PATCH 媒体类型 |

段 1 三条主题提交（`aa19dc1` / `628eb10` / `721f77b`）与段 2 收口提交（`70b4a32` / `e961cf3` / `d049f79` / `cacd6a0` / `3a9e950`）均已 push 到 Gitee `main`；其中 `3a9e950` 为收尾缩容功能提交，本报告哈希回填随其后的 docs 提交。

---

## 8. 镜像供应链硬约束

> 口径引自 `docs/engine-image-v1.md` §9.8（磁盘压力下 kubelet image GC 与离线导入）、§9.9（vllm 大层引用排查复盘），本段实测继续沿用。

1. **镜像必须能在本地固化 / 离线导入，禁止依赖 30002 可用。** 任何一次 GC、Pod 重建或节点重启前，先确认 containerd 内目标 tag 仍在：`sudo k3s ctr -n k8s.io images ls -q | grep <name>`。构建 / 导入后把镜像 ID 与 tag 记入发布清单，**禁止只留 docker daemon 一份**。历史教训：根盘打满触发 image GC 后，`dsh-engine:phase1-v1`、`dsh-scheduler:phase1-v1`、`warmpool-placeholder:phase1-v1` 从 containerd 被清掉；而 30002 Harbor 当时 Pending、`ss -ltn` 无监听，Pod 重建直接 ImagePullBackOff——表象像「暖池挂了」，实为本地镜像缺失。
2. **GC / 重启前核对 ctr，不只看 docker daemon。** 本段实例：`node24-v1` 已在 containerd（managed）；`phase1-v1` 留存可回滚；**arm64 镜像仅在 docker daemon，未进 containerd**，生产鲲鹏 ARM64 离线导出 / 导入按发布流程另行处理。
3. **vllm 层引用排查（§9.9）**：双 tag 同 image ID + `Created` 状态 pin 容器钉住共享层；删大镜像前必须查 `docker ps -a` 与 `docker image inspect` 共享层引用，不能只看 `docker images` tag 数；先 inspect 留证再删容器。
4. **离线打包清单缺口**：`dsh/minio:local` 基于 VM 本地 alpine 基座与 GitHub 二进制，生产物理隔离环境需另行导出镜像与二进制归档；准绳 zs 三服务 x86 镜像在 docker daemon 未进 k3s containerd，deployment 仍指向生产 Harbor，离线环境拉取必然超时；平台侧本段无新 npm 依赖。
5. **生产导镜像流程**（既定口径）：压缩包 scp 到 192.168.11.50 `/tmp/`，该机 load、tag、push 到 Harbor `192.168.11.50:30090/weknora/<名字>:<tag>`；192.168.11.47 执行 kubectl apply / helm 发布。本段未连接生产，未执行该流程。

---

## 9. 段 2 遗留与需拍板事项

| # | 事项 | 档位 | 现状与缺口 | 需要的决策 / 输入 |
|---|---|---|---|---|
| 1 | WeKnora 登录 / 机器 token | 阻塞 | app 仅 `/health` 开放，业务 API JWT 401；登录端点未定位，未发 POST 登录；路由 / 数据集字段清单未知；docreader gRPC 探针 `exec format error` 崩溃循环 | 提供登录端点与授权方式（账号密码或机器账号 token）、业务 API / 数据集路由与字段清单、集群内 base URL；修复 docreader 探针二进制架构 / 可执行位；落地 KnowledgePort 适配器与 `gateway.knowledge.*` 配置键 |
| 2 | 准绳 zs 镜像导入与服务 / 凭据 | 阻塞 | zs-api / zs-mcp / zs-web ImagePullBackOff，endpoints 为空；x86 镜像在 docker daemon 未导入 k3s containerd；deployment 指向生产 Harbor 192.168.11.50:30090 超时；zs-db 在线且有数据（rules 8 / params 7 / 版本表 11 / 14） | 将 x86 `zs-api/zs-mcp/zs-web:0.1.0` 导入 k3s containerd（或 retag 本地 Harbor 30002 并修 deployment image）；起服务后复核 `/healthz`、`/readyz` 与规则 / 参数查询 API、鉴权头；提供 `zs-secret` 内 `dsn-postgres` / `dsn-app` 与服务令牌；再接 RulePort / ParamPort |
| 3 | dsh-mnemon 记忆通路选型 | 待拍板 | dsh-mnemon 为进程内插件、无独立 HTTP REST；引擎头less 镜像未装插件，DSH_HOME 为空；网关 HTTP 传输骨架假设存在独立 HTTP endpoint | 二选一：(a) 引擎头less profile 内置 mnemon 插件（随镜像打包或持久化 DSH_HOME），`HttpMnemonTransport` 改进程内调用；(b) 新建独立 mnemon HTTP 适配层，暴露 `/memory.add`、`/memory.recall` 与契约响应 |
| 4 | mem0 部署 | 未部署 | mem0 server 缺失；ConfigMap `mem0-pg-init` 与 secret（4 键）已就位 | 按路线选型决定是否部署 mem0 server；部署后补 `gateway.mem0.endpoint` / `apiKeyRef` / `timeoutMs` 对接 |
| 5 | secretRef 解析 | 未验证 | 存档守卫认可 secretRef 非空作为凭据来源声明，但工厂仍直注 AK/SK | 上线前由部署层 / 密钥管理把 secretRef 解析为实际 AK/SK 注入环境变量；明确生产 Secret 下发与轮换方式 |
| 6 | 引擎 arm64 未构建 | 未验证 | dsh-engine 基线 / 桥 arm64 待构建；scheduler arm64 仅镜像 + manifest 证明，未运行 | 需原生 arm64 节点或多阶段参数化构建；生产鲲鹏 920 / 麒麟 V10 真机验证另立批次 |
| 7 | 门户嵌套仓 dirty | 未复核 | LibreChat fork 二开改动边界待复核（`docs/portal-fork-baseline.md`） | 确认嵌套仓未提交改动清单与上游基线（4700c44 / v0.8.9 / 1.3.19） |
| 8 | warmpool 仍 phase1-v1，未换新桥 / 存档代码 | 已验证（现状） | 线上引擎镜像未含本段新桥 / 存档 / MinIO 适配代码；emptyDir 补丁为集群侧增量；清单 `deploy/scheduler/warmpool-deployment.yaml` 仍是 `warmpool-placeholder:phase1-v1` 占位镜像，未 apply | 待调度线指令滚动换新镜像；换新前确认 Secret 注入、emptyDir 挂载与工作区 cwd 规则随新副本生效 |
| 9 | TAM 遗留栈 | 后置 | 契约不同且上游 LLM 主机 192.168.66.12:32100 离线；健康 200 但依赖 LLM 的抽取 / 召回 / skill 注入实际降级 | 仅在需要迁移既有记忆 / 知识数据时再评估；不建议作为网关 MemoryPort 直接替换 |
| 10 | 既有安全批次（承接 backlog） | 对外前需完成 | facade Bearer 鉴权（`facade.apiKey`）与调度器 token 已落地，非 local 空值拒绝启动；但 SSO 未实接、`userId` 仍由客户端传入可伪造；适配器 `X-Adapter-Token` 当前未设；审计 PG 生产化未做 | 对接门户 SSO / 会话身份绑定，服务端派生 `userId` 不再信任客户端；补适配器 token；该批次完成前不要把平台暴露到局域网 / 对外演示，本地单机自用不受限 |

---

## 10. 证据索引表

| 段 | 本地路径 | VM 路径 | 关键证据文件 |
|---|---|---|---|
| 暖池复测 | `D:\DoubaoRepo\DSH产品化重构\_probe\phase2\segment2\warmpool\` | `/home/raticat/phase2-segment2/warmpool/` | `receipt.md`、`status.json`、`baseline.txt`、`baseline-status.json`、`step1-emptyDir-patch.txt`、`step2a-fix.txt`、`step2b-fix-ttl-release.txt`、`step3-evidB.txt`、`step4-final.txt`、`final-status.json`、各 `alloc-*.json` / `status-*.json` / `ttl2-*.json` / `evidB-*.json`；探针 `vmh.py`、`s0`–`s5` 脚本 |
| MinIO 存档 | `D:\DoubaoRepo\DSH产品化重构\_probe\phase2\segment2\minio\` | `/home/raticat/phase2-segment2/minio/`；数据 `/home/raticat/phase2-segment2/minio-data/` | `minio-archive-receipt.md`、`e2e-node22.txt`、`e2e-node24.txt`、`node22-{lint,test,build}.txt`、`node24-{lint,test,build}.txt`、`vm-disk.txt`、`vm-containers.txt`、`vm-image.txt`、`vm-minio-version.txt`、`vm-admin-info.txt`、`vm-bucket-list.txt`、`vm-data-dir.txt`；脚本 `deploy_minio.sh`、`mc_list.sh`、`vm_ssh.py`、`fetch_creds.py`、`collect_vm_evidence.py`（不含明文凭据） |
| 四库可达性 | `D:\DoubaoRepo\DSH产品化重构\_probe\phase2\segment2\fourlib-reachability\` | 只读采集，VM 不落盘对应目录；脚本可复跑 | `receipt.md`；基线 `00-*.txt`；WeKnora `01-*`、`05-*`、`06-*`、`07-weknora-db-list.txt`、`08-db-tcp.txt`；准绳 `02-*`、`03-*`、`06-ctr-images-zs.txt`、`07-zs-rowcount.txt`；记忆 / 引擎 / 适配器 `04-*`、`05-*`、`06-*`、`07-*`；探针 `lib_ssh.py`、`00_baseline.py`、`01_weknora.py`、`02_zhunsheng.py`、`03_rule_db_schema.py`、`04_memory.py`、`05_supplement.py`、`06_final_supplement.py`、`07_final2.py`、`08_db_tcp.py` |
| 调度器 Node24 | `D:\DoubaoRepo\DSH产品化重构\_probe\phase2\segment2\scheduler-node24\` | 构建上下文 `/tmp/dsh-sched-ctx/` | `receipt.md`、`deploy-rollout-evidence.txt`、`build-amd64.log`、`build-arm64.log`、`inspect-amd64.txt`、`entrypoint.txt`、`ctr-ls-amd64.txt`、`arm64-manifest-proof.txt`、`df-after-amd64.txt`、`df-after-arm64.txt`、`final-state.txt`、`scheduler-context.tar.gz`；脚本 `vm.py`、`pack_context.py`、`upload_context.py`、`start_amd64.py`、`start_arm64.py`、`collect_amd64.py`、`arm64_manifest_proof.py`、`read_arm64_manifest.py` |
| 质量门 | `D:\DoubaoRepo\DSH产品化重构\_probe\phase2\segment2\final-gate.txt` | — | 5 包 vitest 原始输出 |
| 既有文档 | `D:\DoubaoRepo\DSH产品化重构\docs\engine-image-v1.md`（§9.8 / §9.9）、`docs/phase2-backlog.md`、`docs/dsh-mnemon-contract.md`、`docs/portal-fork-baseline.md` | — | 镜像 GC / purge 口径、待办登记、记忆契约、门户 fork 基线 |

**证据纪律备注：** 本段所有 Secret 值、Token、API Key 仅在 VM shell 内读取使用，未回显、未落盘、未写入证据；证据文件中一律以 `<REDACTED>` 或键名记录。本报告结论可按上表路径逐条复核。
