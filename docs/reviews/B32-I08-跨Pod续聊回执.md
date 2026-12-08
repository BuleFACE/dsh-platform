# B32-I08 跨 Pod 续聊回执（I08a 包投放通过；I08b 跨 Pod 续接五段真机 A 档通过）

| 项 | 内容 |
|---|---|
| 编号 | B32-I08（拆 I08a / I08b，决断见 `docs/reviews/B32-I08-真机续接阻塞与拆分决断.md`，B32-I08-D1） |
| 日期 | 2026-12-08 |
| 命名空间 | dsh23，测试机 192.168.66.10 |
| 基线头 | `batch/32` = `4e67ab4`（父 `f342b988`）；分支 `issue-32-I08` 自 `4e67ab4` 起；PR #252 指 `batch/32` |
| 证据档 | **A 档**：五段真机原始输出落 `docs/reviews/assets/B32-I08/` |
| 结论 | **I08a 包投放判通过；I08b 跨 Pod 续接五段真机判通过（bridge 自研 NatsEventStore 链）**。PR #252 待 CI 通过后合入；peer 跨挂载根装配口径为遗留项，不挡本条五段判据 |

> 判据纪律：`SESSION_EVENTS_TRIMMED`（首条 seq 与 header 登记首序号不一致）判不通过一条不放松；不以 CI 绿替代真机；不擅自放宽白名单。

## 1. I08a 包投放 —— 判通过

真机只读复核四项齐（原始输出见 `docs/reviews/assets/B32-I08/01-pod-mount-package.txt`、`02-peer-resolution.txt`）：

1. **挂载点**：主容器卷 `b32-pkg`（hostPath `/home/raticat/b32-pkg`，type Directory）挂到 `/app-dsh-home/profiles/sdk/node_modules`，`readOnly: true`；`dsh-home` emptyDir 仍先挂 `/app-dsh-home`，node_modules 为嵌套子路径。
2. **目录布局**：`profiles/sdk/node_modules/` 下 `@deepseek-ai/dsh-session-persistence-nats`（package.json + dist 四模块）、`nats`(2.29.3)、`nkeys.js`(1.1.0)、`tweetnacl`(1.0.3) 四目录齐。
3. **可解析**：`createRequire('/app-dsh-home/profiles/sdk/')` 解析到
   - 后端包 → `.../sdk/node_modules/@deepseek-ai/dsh-session-persistence-nats/dist/index.js`
   - nats → `.../node_modules/nats/index.js`
   - nkeys.js → `.../node_modules/nkeys.js/lib/index.js`
   - tweetnacl → `.../node_modules/tweetnacl/nacl-fast.js`
4. **入口加载**：profile 上下文 `require` 后端包入口成功，导出 `SESSION_EVENTS_TRIMMED, composeMsgId, mapStreamSeqToOffset`；启动日志 `listening … eventStore=nats`，无 `MODULE_NOT_FOUND`。

> 探针口径说明：旧探针从 `/tmp` 裸名 `require` 后端包报 `ENTRY ERR MODULE_NOT_FOUND`，系脚本位于 `/tmp` 导致的解析起点假阳性；以 `createRequire(profile 目录)` 结果为准（`02-peer-resolution.txt` 第 ENTRY 段）。

## 2. 清单改动 —— 集群已 rollout、仓内同步

改动落在 `deploy/k8s/dsh23/engine-bridge.yaml` 与新增 `deploy/k8s/dsh23/sdk-profile-configmap.yaml`。**集群实际生效清单与本仓内文件一致**（live spec 已回读核对）。

### 2.1 A 段：b32-pkg hostPath 卷 + 只读挂 node_modules

相对仓内基线纯新增 9 行（2 行头注释 + 3 行挂载 + 4 行卷），无删除、无改既有行：

```diff
--- a/deploy/k8s/dsh23/engine-bridge.yaml
+++ b/deploy/k8s/dsh23/engine-bridge.yaml
@@ -1,5 +1,7 @@
 # dsh23 现网 engine-bridge Deployment（2026-12-07 由 kubectl get -o yaml 导出并清洗）
 # 存储：dsh-home emptyDir(1Gi)、workspace emptyDir(2Gi)；initContainer home-perm-seed 修属主并种 headless profile。
+# B32-I08a：b32-pkg hostPath 整目录投到 profiles/sdk/node_modules（后端包 + nats/nkeys.js/tweetnacl），只读子路径挂载；
+# materializeProfile 只写 profile 三件、不删 node_modules。不改 dsh-runtime.Dockerfile（R1）。
 # apply 顺序：先 headless-profile-configmap.yaml（ConfigMap dsh-headless-profile），再本文件。
 # 依据：BL-D01/D05、B31-I09b；回执 docs/reviews/B31-dsh-home-emptyDir-回执.md。
 apiVersion: apps/v1
@@ -99,6 +101,9 @@ spec:
           name: workspace
         - mountPath: /app-dsh-home
           name: dsh-home
+        - mountPath: /app-dsh-home/profiles/sdk/node_modules
+          name: b32-pkg
+          readOnly: true
       - command:
         - node
         - /shim/ark-messages-shim.mjs
@@ -173,3 +178,7 @@ spec:
           defaultMode: 420
           name: dsh-headless-profile
         name: headless-src
+      - hostPath:
+          path: /home/raticat/b32-pkg
+          type: Directory
+        name: b32-pkg
```

### 2.2 B 段：sdk profile 三件物化（initContainer + ConfigMap）

- 新增 `deploy/k8s/dsh23/sdk-profile-configmap.yaml`：ConfigMap `dsh-sdk-profile` 三件——`package.json`（`dsh.profile.bundles=[@deepseek-ai/dsh-base, @deepseek-ai/dsh-sdk-app]`）、`cordis.yml: []`、`cordis.patch.yml: []`。
- Deployment initContainer `home-perm-seed`（runAsUser 0）追加 `mkdir -p /app-dsh-home/profiles/sdk && cp -f /sdk-src/{package.json,cordis.yml,cordis.patch.yml} .../sdk/`，`chown -R 1000:1000` 覆盖 sdk 属主；新卷 `sdk-src`（configMap）只读挂 `/sdk-src`；**主容器不挂 sdk-src**，`b32-pkg` 仍嵌套挂 node_modules，三件与 node_modules 互不覆盖。
- 集群侧：`kubectl apply -f` 已生效，`rollout status` 成功；改动不滞留在本机工作树或集群。
- 仓内侧：上述清单与 diff 经 REST Git Data API 入 `issue-32-I08` 分支，随 PR #252 入仓；台账/回执/证据同步入仓。

## 3. I08b 跨 Pod 续接 —— 五段真机 A 档通过

链路口径：bridge 事件存储为自研 `NatsEventStore`（`events/nats-store.ts` + `nats-transport.ts`），不 require 后端包 `persistence-nats`；五段验的是这条自研链经 NATS stream `DSH_SESSIONS` + KV `dsh_session_headers` 跨 Pod 回放与续聊，不依赖后端包实例化。HTTP 调用在 Pod 内 `node -e` fetch `127.0.0.1:8100`（容器内无 curl/wget），鉴权 `X-Internal-Token`（secret `dsh-tokens`/`INTERNAL_TOKEN`，32 字符）。

目标会话：`s-xo4kwl45`。

### 3.1 前置一：batch/32 测试镜像 —— 已消解

- 构建 run `48029352870`（`dsh-image-build`，ref `batch/32`，`push_test_image=true`）：`build-engine-bridge` **success**，digest `sha256:0f466900093aa6f82d6cf97231425baf8cd1718a7088cab4fa6c7b5bcca95675`。
- deploy 现网镜像：`crpi-93ikroyfx4jxaoyi.cn-beijing.personal.cr.aliyuncs.com/dsh-agent/engine-bridge-test:b30-a7c5436`；旧 tag `v23` 保留作回滚。I07 的 resume 透出已在该镜像内。

### 3.2 前置二：sdk profile 物化 —— 已消解（initContainer + ConfigMap 三件）

- 新 Pod 内 `profiles/sdk/` 三件就位，属主 `node:node(1000)`；`node_modules` 由 `b32-pkg` 嵌套挂载保留，三件与 node_modules 互不覆盖。
- 验证：`node /app-runtime/dsh/lib/bin.js --profile sdk --dump-config` EXIT=0，`dsh-base` 经 `dsh-sdk-app` patch 叠加成功，无 error / 无 MODULE_NOT_FOUND；证据 `assets/B32-I08/03-sdk-profile-seed.txt`。
- 未接线：持久化后端仍为默认 `session-persistence-jsonl`；后端包 `persistence-nats` 仅在 node_modules 可 resolve，**尚未在 `cordis.patch.yml` 注册进引擎加载链**。

### 3.3 第三阻塞：后端包 peer 依赖跨挂载根解析不到（遗留，不挡本条五段）

探针在后端包 `dist` 目录（write/read-store 真实加载起点）解析两个 peer：

```text
RESOLVE dist …/dsh-session-persistence-nats/dist @deepseek-ai/dsh-session-persistence FAIL MODULE_NOT_FOUND
RESOLVE dist …/dsh-session-persistence-nats/dist @deepseek-ai/dsh-session FAIL MODULE_NOT_FOUND
```

对照 runtime 上下文（`/app-runtime/dsh`）同名 peer 均可解析：

```text
RESOLVE runtime [/app-runtime/dsh] @deepseek-ai/dsh-session-persistence -> /app-runtime/dsh/node_modules/@deepseek-ai/dsh-session-persistence/lib/index.js
RESOLVE runtime [/app-runtime/dsh] @deepseek-ai/dsh-session -> /app-runtime/dsh/node_modules/@deepseek-ai/dsh-session/lib/index.js
```

- `write-store.js` / `read-store.js` 顶部 `require("@deepseek-ai/dsh-session-persistence")`、`require("@deepseek-ai/dsh-session")`；这两个 peer 物理只在 `/app-runtime/dsh/node_modules`（另一挂载根），从 profile `node_modules` 子树向上解析不到，跨挂载根不通；`NODE_PATH` 空，`/app/node_modules` 顶层仅 `@dsh / nats / yaml`，无 peer。
- **现状影响**：桥事件存储走自研 `NatsEventStore`，当前运行链不 `require` 后端包，故 peer 缺口未挡 bridge 启动，也不影响本条五段续接；后端包一旦经 profile 行进链、加载 write/read-store，即 `MODULE_NOT_FOUND`。
- **处置选项**（b32-pkg 内为 peer 建软链指向 runtime / 整目录拷贝 peer / 注入 `NODE_PATH` / 回 R1 进运行时镜像）均属装配口径决策，越出 I08 白名单，**本轮未擅自实施**，报批次头批准后再定。

### 3.4 五段证据（原始输出见 `assets/B32-I08/`）

| 段 | 判据 | 真机结果 | 证据 |
|---|---|---|---|
| ① 重建前条数与末序号 | 重建前该会话事件条数、末序号；header 对齐 | count=19，seq 0..18，dup=0，missing=[]；header lastSequence=18，expectedEventCount=19，match=true | `04-pre-delete.txt` |
| ② delete Pod + 重建后 Pod 列表 | 删 engine-bridge Pod，等 2/2 Running，记录新 Pod 名与镜像 tag | 旧 `engine-bridge-559fdf884d-njjq2` 删除；新 `engine-bridge-559fdf884d-dx4gr` 2/2 Running、0 重启；镜像 `engine-bridge-test:b30-a7c5436`；三件由 initContainer 重新 seed，node_modules 四目录未被覆盖 | `05-rebuild-pod.txt` |
| ③ resume 请求/响应 | 同 sessionId `resume:true`，响应必须有 `resumed`/`eventCount` | `POST /v1/sessions` → 200 `{"sessionId":"s-xo4kwl45","cwd":"/workspace/s-xo4kwl45","resumed":true,"eventCount":19}`；eventCount=19 与段1 对齐 | `06-resume.txt` |
| ④ 追加一轮 turn | 追加一轮 turn 成功 | `POST /v1/sessions/s-xo4kwl45/turns` → 200 NDJSON 27 行；run `run_82b881b3-…`、turn `turn_368cb565-…`；thinking/tool_call/tool_result/text/final 链完整，`turn_end` reason=completed，无 run.error/SESSION_BUSY/MISSING_CREDENTIAL | `07-turn.txt` |
| ⑤ 首条 seq 与 KV header eventCount 校验 | 追加后首条 seq 连续；header eventCount 与条数一致，不符即 `SESSION_EVENTS_TRIMMED` | count=44，first_seq=0，last_seq=43，dup=0，missing=[]；header lastSequence=43，writerId=`bridge-engine-bridge-559fdf884d-dx4gr-1`，epoch=2，expectedEventCount=44，match=true；新增 25 条接续 seq 19..43；未出现 `SESSION_EVENTS_TRIMMED` | `08-post-turn-verify.txt` |

### 3.5 链路说明（真机响应为准）

- 跨 Pod 恢复依赖 NATS stream + KV header；`DSH_HOME` 与 `/workspace` 均 emptyDir，新 Pod 磁盘上无该会话历史目录。bridge 层 replay 经 `replayEvents` 从 stream 读回 19 条；段4 turn 在新 Pod 以空工作区起 headless one-shot 子进程跑通，模型链（thinking/tool_call/tool_result/text/final）完整收尾。
- 引擎磁盘会话目录为新 Pod 空态；本条判据以 bridge 透出的 `resumed`/`eventCount` 与事件序号连续性为准，不依赖引擎侧完整恢复对话上下文。

## 4. 证据落位

| 段 | 文件 | 状态 |
|---|---|---|
| 段0 基线（df / live 计数 521·585） | `assets/B32-I08/00-baseline.txt` | 已落 |
| 段1 Pod / 挂载 / 包目录 / 启动日志 | `assets/B32-I08/01-pod-mount-package.txt` | 已落 |
| 段2 解析复核 + peer 对照 | `assets/B32-I08/02-peer-resolution.txt` | 已落 |
| 段2b sdk profile seed + dump-config | `assets/B32-I08/03-sdk-profile-seed.txt` | 已落 |
| 段① 重建前条数与末序号 | `assets/B32-I08/04-pre-delete.txt` | 已落 |
| 段② delete Pod 与重建后 Pod 列表 | `assets/B32-I08/05-rebuild-pod.txt` | 已落 |
| 段③ resume 请求/响应原文（resumed / eventCount） | `assets/B32-I08/06-resume.txt` | 已落 |
| 段④ 追加一轮 turn | `assets/B32-I08/07-turn.txt` | 已落 |
| 段⑤ 首条 seq 与 header eventCount 校验 | `assets/B32-I08/08-post-turn-verify.txt` | 已落 |

live `DSH_SESSIONS=521`、KV `dsh_session_headers=585`（段0）；本轮未建门用流/KV，无残留。

## 5. 边界与未动项

- 未动 `runtime-catalog.ts`（I12 串行对）；未碰 `app.module.ts`；未改 `dsh-runtime.Dockerfile`（R1）；无新增 PVC/PV；未动 `DSH_SESSIONS` limit（保持 8 GiB / `max_age=0` / `discard old`）；身份面 D/R2 未执行。
- 未改仓内 B33-C07 回写文档与问答记录；未回退旧镜像 tag。
- 后端包 `persistence-nats` 未注册进引擎加载链；peer 跨根处置口径待批次头批准（见 §3.3）。

## 6. 下一步与遗留

- **本条**：五段真机 A 档齐；PR #252 待 CI 通过后由批次头合入 `batch/32`。
- **遗留（不挡本条）**：peer 跨挂载根不可达——后端包若要在引擎注册为 nats 持久化后端，`write/read-store` 的两个 seam peer 需先打通（软链/拷 peer/NODE_PATH/回 R1 镜像），处置口径待批次头批准；本轮未把 nats 后端写进 `cordis.patch.yml`。
- **串行**：I12 串行于 I07/I09/I10a/I10b，等派单，本轮不碰。
