# B31 补做回执：dsh-home → emptyDir（dsh23 现网）

- 日期：2026-12-07
- 触发：用户指令「开始做 emptyDir；dsh-home 在基线中的完整设计是什么」
- 范围：只动 `dsh23/engine-bridge` 的一个卷与一个 initContainer；镜像 tag 未变（`engine-bridge:v23`、`platform-core:v23`、`portal:v6`）。
- 结论：**已落地并真机验证**。dsh-home 现为 emptyDir（`sizeLimit: 1Gi`），workspace 为 emptyDir（`sizeLimit: 2Gi`）；删除 Pod 重建后 home 为空，首轮对话时 profile 由 Gitea 重新物化，对话正常返回。

## 1. 基线口径：dsh-home 的完整设计

| 项 | 口径 | 依据 |
|---|---|---|
| 卷类型 | **emptyDir**，Pod 删除即弃；不建 PVC、不用 hostPath、不做对象存储物化 | BL-D01（取代 `dsh-home-<user>` local-path PVC）；BL-D13/§9.9.5「本期一个卷都不加」 |
| 容量 | `sizeLimit: 1Gi`；workspace 另一卷 `2Gi` | B31-I09b 清单；§8.4.3/§8.5.3「emptyDir 用 sizeLimit 兜底」；§9.2.24 风险登记 |
| 挂载点 | 容器内 `/app-dsh-home`，同时作为 `DSH_HOME` 与 legacy 通道 `DSH_PRESET_HOME` | `deploy/k8s/dsh23/engine-bridge.yaml`；桥 `buildChildEnv` 口径 |
| 内容（设计） | 只有三类：`profiles/<name>/` 物化副本、`.credentials.yaml` + `session_projcache/`、`scratch/_inbox/<sessionId>/` 暂存；**工作区本体不在 home** | §8.5.2、§9.9.5、BL-C17 |
| 内容（当前实现观察） | `profiles/headless/`（内置种子，见 §3.1）、`profiles/sdk/`（package.json、cordis.patch.yml、pnpm-lock.yaml、cordis.yml、pnpm-workspace.yaml、`.materialized.json`）、`sessions/<proj>/<sid>/`、`storages/workspace.json`、`storages/session_projcache/`、`.anonymous-user-id`；`scratch/_inbox` 尚未落地（B31 未做附件上传） | 2026-12-07 真机 `find` 输出，见 §4 |
| 权限 | home `0700`、属主 `1000:1000`（运行用户 node）；`.credentials.yaml` `0600`，目录/文件均不放宽 | BL-D05、I10 契约；D13 |
| 启动时序 | kubelet 建 emptyDir（root 属主）→ initContainer `home-perm-seed` 执行 `chown 1000:1000` + `chmod 700` + 从 ConfigMap 种 `profiles/headless` → 主容器启动 → 首个会话前从 Gitea 物化 `profiles/sdk`（fail-closed，缺 token 抛 `PROFILE_MATERIALIZE_UNAVAILABLE`）→ 可选凭据重放（`DSH_ECHO_CREDENTIAL`，未配置则跳过）→ SDK 宿主拉起 | B31-I06/I09b/I10；真机日志 |
| 真相源 | 会话事件在 NATS JetStream；会话索引/认证/预设在 Mongo；profile 在 Gitea `dsh-user-1/dsh-config`；工作区在 Gitea + `/workspace` emptyDir；home 只是**可重建副本** | §9.2.2（作废 PVC 会话方案）、§9.9.5、§11.4.2 |
| 明确不做 | 不把凭据写环境变量；不把凭据/会话正文留在持久卷；不把项目仓 checkout 放进 home；不承诺 home「一清就没」以外的东西 | BL-D05、BL-C17、§6.5.1–6.5.4 |
| 残余风险 | 凭据在 emptyDir 短暂落盘（Pod 销毁即消失，**可接受风险而非无风险**）；home 随 Pod 重建清空，profile/缓存必须能重建；`sizeLimit` 压满行为未测 | §6.5.4、§8.5.5 |

**与 §8.5.2 字面冲突的处理**：基线写「工作区本体不在 emptyDir 内」，§8.5.4 又写「emptyDir 挂 `/workspace` 即工作区根」。B31 按 D1 的版本先后与实测结论落地为**两个独立 emptyDir**：`dsh-home` 与 `workspace`，工作区本体在 `/workspace` 卷，不放进 home。本回执沿用该口径。

## 2. 变更前后（dsh23 现网）

| 项 | 变更前 | 变更后 |
|---|---|---|
| `dsh-home` | hostPath `/home/raticat/dsh23-runtime/dsh-home-24` | `emptyDir: { sizeLimit: 1Gi }` |
| `workspace` | emptyDir，无 sizeLimit | `emptyDir: { sizeLimit: 2Gi }` |
| initContainers | 无 | `home-perm-seed`（同 engine-bridge 镜像，`runAsUser: 0`；修属主 + 种 headless profile） |
| home 初始状态 | 含历史 `profiles/headless`、`profiles/sdk`、sessions 等 | 空目录，`0700 1000:1000` |
| 镜像 / gitSha | `engine-bridge:v23` / `f640b63` | 不变 |

## 3. 实施

以 JSON Patch 对 Deployment 做三处修改（完整补丁见 `/tmp/eb-emptydir-patch.json`，结构如下）：

```json
[
  {"op":"replace","path":"/spec/template/spec/volumes/2","value":{"name":"dsh-home","emptyDir":{"sizeLimit":"1Gi"}}},
  {"op":"replace","path":"/spec/template/spec/volumes/1","value":{"name":"workspace","emptyDir":{"sizeLimit":"2Gi"}}},
  {"op":"add","path":"/spec/template/spec/initContainers","value":[{
    "name":"home-perm-seed",
    "image":"crpi-93ikroyfx4jxaoyi.cn-beijing.personal.cr.aliyuncs.com/dsh-agent/engine-bridge:v23",
    "command":["sh","-c","chown 1000:1000 /app-dsh-home /workspace && chmod 700 /app-dsh-home && chmod 755 /workspace"],
    "securityContext":{"runAsUser":0},
    "volumeMounts":[{"name":"dsh-home","mountPath":"/app-dsh-home"},{"name":"workspace","mountPath":"/workspace"}]
  }]}
]
```

`home-perm-seed` 解决 D13：emptyDir 由 kubelet 以 root 创建，容器以 `node(1000)` 运行，`credentials-materialize` 会对 home 根 `chmod 0700`，属主不匹配会 `EPERM` 直接崩。init 只移交属主，不放宽权限。

### 3.1 Agent CLI 的 headless 种子（2026-12-07 补）

emptyDir 后 `profiles/headless` 会随 Pod 消失，而 `dsh` CLI 的一发式入口 `dsh --profile headless "<task>"` 需要这个 profile。为了让 CLI 成为稳定入口，增加：

- ConfigMap `dsh-headless-profile`：`package.json`（bundles `@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-headless`）、`cordis.yml`、`cordis.patch.yml`（`agent-default-model` → `deepseek-official` / `glm-5-3-flash-260828`）。
- `home-perm-seed` 追加：`mkdir -p $DSH_HOME/profiles/headless && cp /headless-src/*`，最后 `chown -R 1000:1000 $DSH_HOME/profiles`（父目录也必须归 1000，否则 `profiles/sdk` 物化会 EACCES）。
- 卷 `headless-src` 挂 ConfigMap（只读）。

CLI 入口（容器内，`dsh` 不在 PATH，直接走 runtime 的 `lib/bin.js`）：

```bash
kubectl -n dsh23 exec deploy/engine-bridge -c engine-bridge -- \
  env DSH_HOME=/app-dsh-home node /app-runtime/dsh/lib/bin.js \
  --profile headless "只回复四个字：CLI 可用"
```

这是一发式 agent CLI：给任务、跑完、打印结果、退出。交互式入口是 `dsh --profile tui`（本镜像未验证 TUI），Web 入口是 `dsh --profile web`（未在集群内暴露）。

## 4. 真机证据（2026-12-07，ns dsh23）

| # | 判据 | 实测 |
|---|---|---|
| 1 | 卷语义 | `dsh-home sizeLimit=1Gi hostPath=`；`workspace sizeLimit=2Gi hostPath=`；rollout revision 28，Pod `2/2 Running` |
| 2 | 初始 home | `drwx------ 2 1000 1000 /app-dsh-home`，`find` 只有目录本身（历史 hostPath 内容未带入） |
| 3 | 首轮对话 | `POST /v1/chat/completions` → `201`，SSE 返回「收到」，`[DONE]` |
| 4 | profile 物化 | 首轮后 `profiles/sdk/` 三文件 + `.materialized.json`，`writtenAt=2026-12-07T11:21:56.487Z`；`package.json` bundles `@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-sdk-app` |
| 5 | 删除 Pod 重建 | `kubectl delete pod engine-bridge-67b7bf8-jf522` → 新 Pod `engine-bridge-67b7bf8-m2nmn`；重建后 home 为空 |
| 6 | 重建后对话 | 再发 `POST /v1/chat/completions` → `201`，返回「重建通过」，`[DONE]`；`profiles/sdk/.materialized.json` 的 `writtenAt` 变为 `11:22:48`，证明重新物化 |
| 7 | 健康检查 | `/healthz` → `200`，`adapter=dsh-bridge`、`engine.ok=true`；门户 `30180` → `200` |
| 8 | 凭据 | `.credentials.yaml` 不存在；日志「未配置 echo 凭据（DSH_ECHO_CREDENTIAL），跳过重放（lite 边界，不阻断启动）」 |
| 9 | Agent CLI | `profiles/headless` 由 ConfigMap 种子恢复（三文件，`1000:1000`）；`DSH_HOME=/app-dsh-home node /app-runtime/dsh/lib/bin.js --profile headless "只回复四个字：CLI 可用"` → 输出 `CLI 可用`，退出码 0 |
| 10 | Agent SDK | `POST /v1/sessions` → 200 `session-8f865125-...`；`POST /v1/sessions/<sid>/turns` → 200 `application/x-ndjson`，末行 `{"type":"final",...,"text":"SDK 可用"}`；同一 session 两轮（先记 42、再问）→ 第二轮返回 `42` |

说明：第 6 步是**新会话**（home 内 `sessions/` 目录名从 `s-4yazbh0r` 变为 `s-911mjkzk`），不是跨 Pod 续聊；跨 Pod 会话恢复依赖 JetStream 的 session/resume，本轮未构造该用例。

## 5. 边界与未覆盖

1. **`profiles/headless` 由种子恢复，但不是 Gitea 物化**：现网 `DSH_PRESET_PROFILE=headless`，emptyDir 后该目录原本会消失；现已由 ConfigMap `dsh-headless-profile` 在 initContainer 中种回，Agent CLI 与 legacy 预设通道都能找到 profile。预设源本身仍未接线，带预设会话仍以 `PRESET_NOT_FOUND` 收尾；B32 接线时需确认 headless 种子与预设渲染的先后关系。
2. **`DSH_ECHO_CREDENTIAL` 未配置**：凭据重放走 lite 边界，home 重建后没有任何凭据文件；当前无 MCP 依赖，故不阻断。需要 MCP 凭据时，按 BL-D05 补 L2 下发/重放，不能退回到环境变量。
3. **`sizeLimit` 压满未测**：1Gi/2Gi 只是清单语义，压满行为仍是 §8.5.5 的未测项。
4. **D13 产品侧未修**：非 k8s 环境若挂载点属主≠运行用户，`credentials-materialize` 的 `chmod` 仍会崩；当前靠部署侧 initContainer 兜底，未改引擎代码。
5. **跨 Pod 会话续聊未验证**：本轮两次对话是两次新建会话；JetStream 重建视图的路径未构造。
6. **生产矩阵未跑**：仍是 Debian 13 + k3s 1.36，不是麒麟 V10 / cgroup v1 目标环境。
7. **SDK 鉴权与契约不一致**：`docs/engine-api-contract.md` §3.2 写 `POST /v1/sessions` 无鉴权，现网实测必须带 `X-Internal-Token`（不带返回 `401 UNAUTHORIZED`）。以现网为准，契约需回改。

## 6. 回滚

变更前 Deployment 已备份：`/tmp/engine-bridge.pre-emptydir-20261207-192121.yaml`。回滚二选一：

```bash
# A. 按备份整对象回放（会还原 hostPath 与旧 init 状态）
sudo k3s kubectl -n dsh23 apply -f /tmp/engine-bridge.pre-emptydir-20261207-192121.yaml

# B. 只把卷改回 hostPath、删掉 home-perm-seed（镜像不动）
sudo k3s kubectl -n dsh23 patch deploy engine-bridge --type=json -p '[
  {"op":"replace","path":"/spec/template/spec/volumes/2","value":{"name":"dsh-home","hostPath":{"path":"/home/raticat/dsh23-runtime/dsh-home-24","type":"Directory"}}},
  {"op":"remove","path":"/spec/template/spec/initContainers"}
]'
```

旧 hostPath `/home/raticat/dsh23-runtime/dsh-home-24` 未删除，回滚后历史 profile 与会话元数据仍在。

## 7. 结论

`dsh-home` 的基线设计是「Pod 级 emptyDir + 启动前物化 + 可重建」：卷不持久、容量有上限、权限归运行用户、内容只有 profile 副本/凭据/投影缓存，会话真相源不在 home。dsh23 现网已按此落地，删除 Pod 重建后 profile 重物化与对话均通过。Agent CLI（`dsh --profile headless`）与 Agent SDK（`/v1/sessions` + `/v1/sessions/<sid>/turns`）均已真机跑通；`profiles/headless` 由 ConfigMap 种子恢复，凭据重放、跨 Pod 续聊、生产矩阵与 SDK 鉴权契约差异照实登记，不写成已验证。
