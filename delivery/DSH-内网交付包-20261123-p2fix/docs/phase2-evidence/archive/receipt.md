# 段 2 阻断修复回执（BLK-6 / BLK-7 / IMP-24，同链路 IMP-9/10/11/12/23/25/26）

- 仓库：`D:\DoubaoRepo\DSH产品化重构`，分支 `main`；**未 git commit / 未 push**（git 仅用于只读 `status`/`diff`）。
- 测试 Node：`D:\DoubaoRepo\tools\node-v24.11.0-win-x64\node.exe`（v24.11.0）；未以系统 Node22 作为结论。
- 交付目录：`_probe/phase2/blockers/archive/`（本文件同级）。
- 环境口径：本地开发机 Windows；真机 MinIO 在测试 VM `192.168.66.10`（ Debian13 / docker / k3s，可联网）；生产鲲鹏920/麒麟v10/k3s 物理隔离网本轮未操作。

## 0. 结论

| 条目 | 状态 | 证据 |
| --- | --- | --- |
| BLK-6 解压中途失败半写残留 | **已修复** | 红 `red/red-output.txt` L5–7；绿 `green/green-output.txt` L5–6 |
| BLK-7 MinIO DELETE 5xx 吞错 / 清单+空间双泄漏 | **已修复** | 红 `red/red-output.txt` L9–13；绿 `green/green-output.txt` L8–15 |
| IMP-24 RestoreLatch 纯内存，重启后 pending 丢失 | **已修复**（StateStore 文件持久化段，选型见 §5） | 红 `red/red-output.txt` L15–17；绿 `green/green-output.txt` L17–19 |
| IMP-9 清单完整性独立校验 / HMAC 摘要 | **已落地** | `workspace-archive.service.ts:422,428` |
| IMP-10 secretRef 启动守卫 | **已落地** | `archive.module.ts:24,55`；测试 `archive.module.guard.test.ts` |
| IMP-11 per-session 串行锁 | **已落地** | `workspace-archive.service.ts:448` |
| IMP-12 墓碑 GC | **已落地** | 两端 `gcTombstones()`；`minio-archive-store.ts:181`、`local-archive-store.ts:180` |
| IMP-23 探活重启豁免 busy 会话 | **已落地** | `pool-service.ts:580–588`；测试 `pool-service.test.ts:82` |
| IMP-25 Dockerfile 默认 `node:24-alpine`、移除 `ENV DSH_ENV=test` | **已落地** | `deploy/scheduler/Dockerfile:3,14,16` |
| IMP-26 limits 纳入规格对账 + apply 回读 | **已落地** | `pool-service.ts:486–526`；测试 `pool-service.test.ts:166` |

类型检查（node24，`tsc -p tsconfig.build.json --noEmit`）：`platform-core EXIT=0`、`scheduler EXIT=0`。

## 1. 红证（修复前反例，真实环境复现旧实现缺陷）

> 说明：`red/red-output.txt` 是**修复前基线快照**，在旧实现上跑通即代表缺陷可稳定复现；代码修复后不再复跑该反例（复跑会因新实现行为不同而断言失败）。探针本体：`red/probe-red.test.ts`、`red/run-red.ps1`、`red/vitest.red.config.ts`。

### 1.1 BLK-6：最新代解压中途失败，半写入残留工作区（真实 LocalArchiveStore）

- 反例构造：真实 `LocalArchiveStore` 归档 gen1、gen2；gen2 载荷在解压中途抛错；服务回退 gen1。
- 旧实现现象（`red-output.txt` L6–7）：
  ```
  [RED BLK-6] restore = {"sessionId":"sid-half-red","restored":true,"generation":1,"mode":"full","filesRestored":1,"fallbackUsed":true}
  [RED BLK-6] 半写入 leak.txt 存在 = true  内容 = g2-leftover
  ```
- 缺陷定性：解压直写目标工作区，中途失败后 gen2 的半写文件留在会话工作区；仅置 `fallbackUsed=true`，目标目录未回滚/未清理。

### 1.2 BLK-7：真实 MinIO DELETE 5xx 被静默吞错（清单 + 空间双泄漏）

- 真机：VM 自建复用容器 `dsh-minio`（`http://192.168.66.10:9000`，bucket `dsh-archive`）；探针 `FailDeleteTransport` 对 DELETE 注入 500 InternalError。
- 旧实现现象（`red-output.txt` L10–13）：
  ```
  [RED BLK-7] DELETE 注入次数 = 4
  [RED BLK-7] prune 后 list = [ 1, 2, 3 ]
  [RED BLK-7] 真机对象键数 = 6  墓碑键 = 0
  [RED BLK-7] 对象键 = ["red-blk7/.../1.manifest.json", ".../1.tar.zst", ".../2.manifest.json", ".../2.tar.zst", ".../3.manifest.json", ".../3.tar.zst"]
  ```
- 缺陷定性：旧 `pruneOne` 为 fire-and-forget（`deleteObject().catch(()=>undefined)`），5xx/网络失败被吞；prune 不抛错、不假成功；被淘汰 gen1/gen2 仍出现在 `listGenerations`，6 个对象全残留，0 墓碑。

### 1.3 IMP-24：RestoreLatch 纯内存，状态文件重启后 pending 阻塞消失

- 反例构造：旧 `RestoreLatch`（纯内存 Map）`markRestoring('sid-pending')`；`StateStore.persist()` 落状态文件后，新建第二个 `StateStore`（重载文件）+ 第二个 `RestoreLatch`（模拟进程重启）。
- 旧实现现象（`red-output.txt` L16–17）：
  ```
  [RED IMP-24] 进程 1 latch.isPending = true
  [RED IMP-24] 重启后 latch2.isPending = false
  ```
- 缺陷定性：门闩状态不进持久化；进程重启/崩溃/被驱逐后 pending 阻塞丢失，排队/重建链路可能在会话仍在恢复时把会话再挂上实例。

## 2. 绿证（修复后同一条反例跑绿）

> 探针：`green/probe-green.test.ts`、`green/run-green.ps1`、`green/vitest.green.config.ts`；跨进程门闩重启由 `green/latch-child.mjs` 加载编译产物 `dist/` 跑两个子进程（seed → 退出 → check）。输出 `green/green-output.txt`。

### 2.1 G-BLK-6：暂存原子替换，中途失败无残留并回退完整上一代

- 现象（`green-output.txt` L5–6）：
  ```
  [G-BLK-6] restore = {"sessionId":"sid-half-green","restored":true,"generation":1,"mode":"full","filesRestored":1,"fallbackUsed":true}
  ```
- 不变量：目标工作区无 `leak.txt` / 越界残留；gen1 内容完整；中途失败只清理会话专属暂存目录，不触碰目标工作区。回归测试：`workspace-archive.service.test.ts`（中途失败无残留、回退上一完整代两组用例）。

### 2.2 G-BLK-7：真实 MinIO 删除失败写墓碑 / 跳过 / 上报；GC 回收；成功路径读回

- DELETE 5xx 注入后 prune 报告（`green-output.txt` L9）：
  ```
  [G-BLK-7] prune report = {"deleted":0,"tombstoned":2,"failures":[
    {"generation":1,"reason":"S3 DELETE green-blk7/.../1.manifest.json -> 500 InternalError: injected 500 on DELETE","failedAt":"2026-11-23T09:33:38.679Z"},
    {"generation":2,"reason":"S3 DELETE green-blk7/.../2.manifest.json -> 500 InternalError: injected 500 on DELETE","failedAt":"2026-11-23T09:33:38.685Z"}]}
  ```
- `listGenerations` 跳过墓碑代（仅保留 gen3）；服务层按失败明细置 `archiveStatus=failing` 并告警；恢复后 GC（`green-output.txt` L12）：
  ```
  [G-BLK-7] gc report = {"deleted":2,"tombstoned":0,"failures":[]}
  ```
- 成功路径：put / list / restore / uploadArtifact 读回字节一致；不存在对象返回 `null`（404 不抛）。回归测试：`minio-archive-store.test.ts`（5xx 墓碑、404 视为成功、GC 回收、成功路径）、`local-archive-store.test.ts` 同口径。

### 2.3 G-IMP-24：门闩状态跨真实进程重启后仍阻塞

- 子进程 seed 落盘后退出；新子进程 check（`green-output.txt` L18–19）：
  ```
  [G-IMP-24] seed stdout: PHASE=SEED pending=true
  [G-IMP-24] check stdout: PHASE=CHECK pending=true
  ```
- 不变量：真实进程重启后 `isPending` 仍为 `true`，pending 阻塞保留。回归测试：`state-store-latch.test.ts`（pending 重载阻塞、ready/failed 重建、旧格式兼容、mark* 立即落盘）。

## 3. 根因与改动对照表（file:line）

### 3.1 BLK-6：暂存解压 + 校验 + 原子替换

| 文件:行 | 改动 |
| --- | --- |
| `packages/platform-core/src/archive/workspace-archive.service.ts:336` | `extractAndSwap()`：先解压到会话专属暂存目录；清单↔tar 条目双向核对 + 逐条尺寸比对；全部完整后才替换目标 |
| `workspace-archive.service.ts:357` | 暂存目录 `mkdtempSync(.../.restore-stage-<sessionId>-)`，workspace/state 双暂存子目录 |
| `workspace-archive.service.ts:372,373` | 校验通过后 `swapDir()` 按命名空间替换 workspace / state |
| `workspace-archive.service.ts:374,375` | `finally` 只清暂存目录；中途失败不触碰目标工作区 |
| `workspace-archive.service.ts:381–391` | `stageTarget()`：命名空间前缀校验 + 路径越出暂存基目录拒绝（防 tar slip） |
| `workspace-archive.service.ts:394–413` | `swapDir()`：目标存在则先改名备份，暂存 rename 成功后删备份；rename 失败回滚备份，不留半写目标 |
| `workspace-archive.service.ts:198,211` | restore 链路：候选代解压失败后继续尝试上一完整代；不只置 `fallbackUsed` |
| `workspace-archive.service.test.ts` | 新增“中途失败无残留”“回退上一完整代”回归用例 |

### 3.2 BLK-7：prune await 化、墓碑、跳过、上报、GC

| 文件:行 | 改动 |
| --- | --- |
| `packages/platform-core/src/archive/archive.types.ts:104,109` | 端口返回 `PruneReport{deleted,tombstoned,failures[]}`；新增 `gcTombstones()` 端口 |
| `archive.types.ts` | `PruneFailure{generation,reason,failedAt}` 结构；`manifestSecret` 注入项 |
| `packages/platform-core/src/archive/minio-archive-store.ts:165` | `pruneGenerations` 改为 await 逐代 `pruneOne`，汇总报告 |
| `minio-archive-store.ts:217–263` | `pruneOne()`：await 清单 + 载荷两个 DELETE；404 视为成功；5xx/网络失败写 `<manifest>.pruned` 墓碑对象（载荷留待 GC）；失败入 `report.failures`（reason 含状态码/错误、failedAt） |
| `minio-archive-store.ts:92–127` | `listGenerations` 解析侧车墓碑集合，跳过墓碑代（清单与载荷两个前缀同口径） |
| `minio-archive-store.ts:181–215` | `gcTombstones()`：重试删除原始清单 + 孤儿载荷，成功后回收墓碑；任一缺失按 404 视为已删；仍失败记入报告 |
| `packages/platform-core/src/archive/local-archive-store.ts:164,180,227` | 本地实现同口径报告化、墓碑（`.manifest.json.pruned`）/ 孤儿（`.tar.zst.orphan`）、GC |
| `workspace-archive.service.ts:125–130` | prune 后 `failures.length>0` → 置 `failing` + warn 告警（含失败明细）；不再 `.catch(()=>undefined)` 吞错 |
| `workspace-archive.service.ts:258–270` | GC 透传；残留失败告警并记 `failures`，不阻塞 turn |
| `minio-archive-store.test.ts` | 新增 DELETE 5xx 墓碑/跳过用例、404 成功用例、GC 回收用例 |

### 3.3 IMP-24：门闩并入 StateStore 持久化段

| 文件:行 | 改动 |
| --- | --- |
| `packages/scheduler/src/archive/restore-latch.ts:24–27` | 新增 `LatchPersistence` 端口：`listLatch() / upsertLatch(entry) / removeLatch(sessionId)` |
| `restore-latch.ts:46` | 构造时从持久化 `listLatch()` 重建 pending/ready/failed |
| `restore-latch.ts:100` | `mark*` 立即 `upsertLatch` + `onPersist()` 落盘；`removeLatch` 用于终态清理 |
| `packages/scheduler/src/store/state-store.ts:63` | `PersistedState` 增加 `latch?: Record<sessionId, LatchEntry>` 段 |
| `state-store.ts:110–114` | load 兼容旧格式：缺 `latch` 段视为空；非法状态条目跳过 |
| `state-store.ts:124` | persist 序列化 latch 段（与 instances/sessions/queue 同文件同事务写） |
| `state-store.ts:183,187,191` | `listLatch() / upsertLatch() / removeLatch()` 实现 `LatchPersistence` |
| `packages/scheduler/src/main.ts:36` | 接线 `new RestoreLatch({ persistence: store, onPersist: () => store.persist() })` |
| `packages/scheduler/src/store/state-store-latch.test.ts` | 新增：pending 重载阻塞、ready/failed 重建、旧格式兼容加载、mark* 立即落盘 |

### 3.4 同链路 IMP 项

| 条目 | 文件:行 | 改动 |
| --- | --- | --- |
| IMP-9 清单 HMAC 摘要 | `workspace-archive.service.ts:120`（archive 写 `manifestDigest`）、`422 digestManifest`、`428 verifyManifestDigest` | 摘要对 canonical JSON（递归排序键，排除摘要字段）做 HMAC-SHA256，密钥取 `config.archive.internalToken`；restore 先验清单摘要再验载荷 checksum；旧格式清单无摘要字段时回退载荷 checksum 兜底，`timingSafeEqual` 比对 |
| IMP-10 secretRef 启动守卫 | `archive.module.ts:24–36` `assertMinioStoreBootstrap()`、`:55` 工厂调用 | secretRef-only 且非 local 环境直接拒启（错误指明由部署层注入 AK/SK）；local 环境仅 WARN 占位；内联 AK/SK 齐备放行。测试 `archive.module.guard.test.ts` |
| IMP-11 per-session 锁 | `workspace-archive.service.ts:448–` `withLock()`；`:88,:164` 入锁 | 同会话 archive/restore/产物链路串行 Promise 链，避免并发恢复互相覆盖 |
| IMP-12 墓碑 GC | `minio-archive-store.ts:181`、`local-archive-store.ts:180`、`service.ts:258` | 两端扫描墓碑代，重试删原始清单 + 孤儿载荷，成功回收墓碑；漏删原始清单对象的问题已在本轮补上（GC 同时删 manifestKey） |
| IMP-23 忙会话探活豁免 | `pool-service.ts:566–588` `probeInstance()` | 在途 turn（`busy` 会话）实例探活失败只标 `healthy=false/note=probe-busy-protected`，记审计 `probe-busy-skip`；不累加失败计数、不删 Pod，待忙锁释放后再巡检。测试 `pool-service.test.ts:82` |
| IMP-25 Dockerfile | `deploy/scheduler/Dockerfile:3` `ARG NODE_IMAGE=node:24-alpine`、`:14` runtime 同基础镜像、`:16` `NODE_ENV=production` | 默认基础镜像 `node:24-alpine`；移除 `ENV DSH_ENV=test`；离线/内网换私有仓库同名镜像走 `NODE_IMAGE` 构建参数 |
| IMP-26 limits 对账/回读 | `k8s/client.ts:25–39`、`k8s/kubectl-client.ts:101–118`、`k8s/rest-client.ts:183–201`、`k8s/manifests.ts:48–49`、`pool-service.ts:467–526`、`test-helpers.ts` | `DeploymentInfo` 补 `cpuLimit/memoryLimit`；rest/kubectl 客户端回读解析 limits；`specDiff` 纳入 limits；apply 后回读比对，仍漂移记审计 `deploy-apply-drift`。测试 `pool-service.test.ts:166` |

## 4. 测试计数与跳过条件

> 合流后最终计数（2026-11-23，主控复跑）：5 包 **327 passed / 7 skipped / 0 failed**；7 skipped =
> 真 PG 6 例（缺 `DSH_E2E_PG_URL`）+ MinIO 1 例（缺 `DSH_E2E_MINIO`）。本节线内旧计数保留作当时快照。

### 4.1 最终计数（node24.11.0，源码目录，排除 delivery 快照副本）

- 命令：`node node_modules/vitest/vitest.mjs run packages/platform-core/src packages/scheduler/src --exclude "**/delivery/**"`
- 结果（`.tmp/blockers-archive/full-suite-node24.txt` 及本轮复跑）：**Test Files 38 passed + 2 skipped；Tests 253 passed / 6 skipped / 0 failed**。
- archive + pool + store + latch 范围：**77 passed / 1 skipped**（`.tmp/blockers-archive/node24-tests.txt`）；同范围 sandbox 内置 v22.23.2 复跑 **77 passed / 1 skipped**（`.tmp/blockers-archive/v22-tests.txt`），结论一致。
- 绿证探针：**4 passed**（`green/green-output.txt` L22–25）；红证探针：**3 passed**（修复前基线，`red/red-output.txt` L19–22）。
- 类型检查：两包 `tsc --noEmit` 均 `EXIT=0`。

### 4.2 跳过条件（缺省即跳过，不触网）

| 跳过项 | 门控 | 缺省行为 |
| --- | --- | --- |
| MinIO 真机 E2E `minio-archive-store.e2e.test.ts` | `DSH_E2E_MINIO=1` + `DSH__ARCHIVE__STORE__ENDPOINT/BUCKET/ACCESSKEY/SECRETKEY` 齐备 | 未置 `DSH_E2E_MINIO`：整组跳过，`beforeAll` 打 `[minio-e2e] 跳过：DSH_E2E_MINIO 未置 1……默认可跑路径见 run-minio-e2e.ps1`；置 1 但凭据不齐：跳过原因列明缺哪一项（`e2e.test.ts:29–53`） |
| fourlib PG 集成（5 个，范围外） | `DSH_E2E_PG_URL` | 未设则跳过；属 fourlib 链路，本轮未改 |
| 本地删除存在性断言（环境缺陷，见 §7） | 运行时 `fsDeleteWorks()` 探测 | 探测失败时跳过“目录已不存在”断言并打 `[env]` WARN；核心不变量（目标工作区无残留）不受影响 |

### 4.3 默认可跑路径

- MinIO E2E：`pwsh _probe/phase2/blockers/archive/run-minio-e2e.ps1` —— 复用 VM 既有 `dsh-minio`，导出环境变量后跑 e2e 文件，结束后调 `vm_cleanup_e2e.py` 清 `e2e-*` 探针前缀。
- 绿证：`pwsh _probe/phase2/blockers/archive/green/run-green.ps1`；红证基线：`pwsh _probe/phase2/blockers/archive/red/run-red.ps1`（仅修复前可复现）。

## 5. IMP-24 持久化选型：StateStore JSON 文件（未接 PG）

### 5.1 选型

门闩状态并入 **StateStore 的 `PersistedState.latch` 段**（JSON 状态文件），不接 PG。

理由：
1. scheduler 本就持有状态文件落盘与启动加载链路，零新增基础设施；门闩与 instances/sessions/queue 同文件、同事务写入，崩溃窗口内一致性与既有状态一致。
2. 门闩是 scheduler 进程内强一致短状态（pending/ready/failed + generation），文件持久化已满足崩溃/重启/Pod 驱逐窗口的阻塞要求；本轮生产物理隔离内网 PG 仅 fourlib 接入，不为单门闩新增 PG 依赖。
3. 端口已抽象：`LatchPersistence`（list/upsert/remove）与 `RestoreLatch` 解耦；后续多副本 scheduler 部署需要跨副本门闩时，可把端口实现替换为 PG（或其他共享存储），无需改 `RestoreLatch` 与调用方。

### 5.2 旧格式兼容

- 旧状态文件无 `latch` 段：load 视为空门闩，不报错（`state-store.ts:110–114`）；持久化后自动补写 latch 段。
- 条目状态非法（非 pending/ready/failed）：跳过该条目。
- 测试覆盖：`state-store-latch.test.ts:51` 旧格式兼容用例。

### 5.3 PG 口径（备查，本轮未接线）

- 未在门闩链路使用 PG；PG 相关连接串/池配置均不在本轮改动内。
- 若后续接 PG：建议表 `scheduler_latch(session_id PK, state, generation, updated_at)`，由 `LatchPersistence` 端口实现 upsert/list/delete；`RestoreLatch` 不改。

## 6. 真实环境路径与资源记录

### 6.1 MinIO（真机证据来源）

- 端点：`http://192.168.66.10:9000`；bucket：`dsh-archive`；容器名：`dsh-minio`（镜像 `dsh/minio:local`，复用既有容器，本轮未新建、未拉镜像）。
- 数据目录：VM 侧 bind `/home/raticat/phase2-segment2/minio-data`，容器内 `/data/dsh-archive`。
- 凭据：AK/SK 由环境变量注入探针脚本（`red/run-red.ps1:16–19`、`green/run-green.ps1:15–18`、`run-minio-e2e.ps1`），不入库、不写进代码仓库、不记录在本回执明文。
- 探测/清理脚本（`_probe/phase2/blockers/archive/`）：`vm_inspect.py`、`vm_minio_inspect.py`、`vm_bucket_list.py`、`vm_bucket_cleanup.py`、`vm_cleanup_e2e.py`、`vm_cleanup_probes.py`、`vm_final_check.py`、`vm_disk.py`。

### 6.2 资源清理记录

- MinIO bucket `dsh-archive` 探针前缀已清：`red-blk7/`、`green-blk7/`、`probe-mwss4rvu/`、`probe.txt`、历史 `e2e-*`；`vm_final_check.py` 复核 `/data/dsh-archive` 仅剩空 `artifacts/`、`generations/` 目录。
- VM 磁盘（`vm_disk.py` stdout）：`/dev/sda2 139G 已用 107G 可用 25G 82%`；容器仅 `dsh-minio`（Up 5 hours）与 `buildx_buildkit_dsh-multi0`；本轮未新建容器、未拉取镜像。
- 未触碰：dify / harbor / weknora / tam / zhunsheng / portainer 等其他容器与镜像；未触生产网（192.168.11.50 / 192.168.11.47 / 192.168.11.37）；未碰其他 bucket。
- 本地临时目录：`.tmp/blockers-archive/`（TMP/TEMP 指向其内子目录）；编译产物 `packages/scheduler/dist/` 供 `latch-child.mjs` 跨进程加载，属中间产物。

### 6.3 配置口径

- 暖池保持 `min=2 / size=2 / max=8`（test.yaml overlay），本轮未把默认拉回 8；未改 warmPool 配置。
- 未 git commit / push；工作区改动以 git status 为准。

## 7. 环境缺陷记录（本地 Windows，不影响 Linux/生产结论）

- 现象：本机便携 Node v24.11.0（及另一 v24.22.3）下，`fs.unlinkSync / rmSync / rmdirSync` 删除被宿主过滤驱动静默拦截——不抛异常但文件仍在（`existsSync` 仍为 true）。
- 对照：sandbox 内置 v22.23.2 删除正常；PowerShell `Remove-Item` 正常；测试 VM（Debian13 Linux）与生产麒麟 v10 删除路径正常。
- 处置：删除类“目录已不存在”断言按运行时探测门控（`fsDeleteWorks()`），探测失败跳过断言并打 `[env]` WARN；核心不变量（目标工作区无半写残留、墓碑代不被 list 识别）不依赖删除断言。判定为宿主过滤驱动/便携包环境缺陷，非本轮代码问题。

## 8. 范围外与登记不改项

### 8.1 禁改清单（本轮未写入）

fourlib、gateway、`config.loader.ts`、`app.module.ts`、mcp、session、facade、engine、portal/librechat、dsh-plugin-agent-memory。

- git status 中上述文件的 `M/??` 为前轮遗留改动，已 diff 核对：`app.module.ts` 仅 `GatewayModule` 接线；`config.loader.ts` 仅 fourlib PG 段；无本轮 archive/latch 特征字符串。

### 8.2 登记不改（本轮范围外，留后续链路）

- IMP-21：pending 超时 deadline（门闩 TTL 兜底），待调度策略轮次。
- SUG-7：增量归档残留清理。
- IMP-13/14/15/16/17/18/19/20/22：属其他链路或 engine/session 范围，不在本轮独占文件范围内。
- 会话 Pod 预热、会话持久化等 engine 侧条目不在本轮。

## 9. 交付物清单

```
_probe/phase2/blockers/archive/
├── receipt.md                         # 本文件
├── red/
│   ├── probe-red.test.ts              # 修复前反例（3 条）
│   ├── run-red.ps1
│   ├── vitest.red.config.ts
│   └── red-output.txt                  # 红证输出快照
├── green/
│   ├── probe-green.test.ts             # 修复后反例（4 条）
│   ├── run-green.ps1
│   ├── vitest.green.config.ts
│   ├── latch-child.mjs                 # 跨进程门闩重启子进程
│   └── green-output.txt                # 绿证输出
├── run-minio-e2e.ps1                   # MinIO E2E 默认可跑路径（含跑完清理）
├── vm_inspect.py / vm_minio_inspect.py / vm_bucket_list.py
├── vm_bucket_cleanup.py / vm_cleanup_e2e.py / vm_cleanup_probes.py
├── vm_final_check.py / vm_disk.py
└── （VM 巡检/清理/磁盘记录脚本）
```

源码改动（本轮独占范围）：

- `packages/platform-core/src/archive/`：`archive.types.ts`、`workspace-archive.service.ts(+test)`、`local-archive-store.ts(+test)`、`minio-archive-store.ts(+test)`、`minio-archive-store.e2e.test.ts`、`archive.module.ts`、`archive.module.guard.test.ts`（新增）
- `packages/scheduler/src/`：`archive/restore-latch.ts`、`store/state-store.ts`、`store/state-store-latch.test.ts`（新增）、`pool/pool-service.ts(+test)`、`k8s/client.ts`、`k8s/kubectl-client.ts`、`k8s/rest-client.ts`、`main.ts`、`test-helpers.ts`
- `deploy/scheduler/Dockerfile`
