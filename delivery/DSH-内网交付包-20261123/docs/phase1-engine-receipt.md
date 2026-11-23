# Phase 1 任务6 引擎镜像 v1 完成回执

- 日期：2026-11-22
- 仓库根：`D:\DoubaoRepo\DSH产品化重构`
- 覆盖工作线：引擎镜像线（任务6）
- 未触碰：`packages/portal/**`、`packages/platform-core/src/**`、`packages/scheduler/**`、`scripts/k8s/warmpool*`、`deploy/scheduler/**`、`config/base.yaml`；既有 `dsh` ns 只读复用；未连接 192.168.11.x。

## 一、完成项（对照任务要求）

| 要求 | 状态 | 落点 / 证据 |
|---|---|---|
| `packages/engine-bridge`：Node/TS 零依赖 HTTP 服务，实现契约 §1（healthz / sessions / turns NDJSON / DELETE 204） | 完成 | `packages/engine-bridge/src/`（`config.ts`、`types.ts`、`runner.ts`、`http-server.ts`、`main.ts`） |
| turn 起 `dsh --profile headless --json [--session-id] -`，stdin 送 input，stdout 逐行转发，首行补 `bridge.session`；idleTimeout 与断流处理 | 完成 | `runner.ts`、`http-server.ts` |
| 凭据只从 `DOUBAO_API_KEY` 环境变量读；`DSH_PATCH_PATH` / `DSH_BRIDGE_PORT` 可配；stderr 收集进日志 | 完成 | `config.ts`；桥不解析/记录/转发 key 明文 |
| 单测：fake dsh 模拟事件流、工具调用、异常退出、续接；lint/test 必过 | 完成 | `bridge.test.ts`（7 例）；lint 0 warning，test 7/7，build 通过 |
| 引擎镜像 v1 Dockerfile：基于 dsh 基线增量；基线自带 Node 24.22.1，无需 multi-stage 拷 Node；打入桥、默认 patch、基础插件层；ARG 参数化，地址凭据零硬编码 | 完成 | `deploy/engine/Dockerfile`、`deploy/engine/patch.yml` |
| 基础插件层：固化默认工具清单，写明启用方式与增删方法 | 完成 | `docs/engine-image-v1.md` §3；实测 dump `_probe/phase1/engine/default-headless-config.yml` |
| VM 构建并推本地 registry，记录 image id / 大小 / df 前后 | 完成 | `_probe/phase1/engine/build.log`、`image-info.txt` |
| 部署到新命名空间 `dsh-engine`：Deployment `dsh-engine-test` + PVC `dsh-engine-data` 挂 `/root/.dsh` + Service NodePort；不改既有 `dsh` ns | 完成 | `scripts/engine/deploy.py`；清单脱敏证据 `deploy-manifest.redacted.yaml` |
| 端到端验证：healthz、会话-流式-工具调用-强杀续接、RSS 峰值采样、DELETE | 完成（见 §三 实测结果） | `scripts/engine/verify.py`；证据 `verify-report.txt`、`turn1/2/3.ndjson`、`rss.txt` |
| 创建凭据 Secret `dsh-engine-secret`（key `doubaoApiKey`），经 `secretKeyRef` 注入 `DOUBAO_API_KEY`；stdin 注入不落明文 | 完成 | `scripts/engine/inject_secret.py`；证据 `secret-manifest.redacted.yaml`、`secret-verify.txt` |
| 镜像 tag 固定 `phase1-v1`、桥端口固定 8100，供暖池调度线直接引用 | 完成 | 见 §二 |

## 二、镜像与服务标识

| 项 | 值 |
|---|---|
| 镜像 tag | `192.168.66.10:30002/myapps/dsh-engine:phase1-v1` |
| 镜像 ID | `sha256:baf41bd7836729ddf04ab28c0d68882ca2b928dcf29c1397f70b619a632d5b62` |
| push digest | `sha256:9ead6ed46b4e50fff2250826ab50a6309a4b5bb12024ae8c0487991f33c4eace` |
| 镜像大小 | 1,163,700,038 字节（约 1.08 GiB）；arch=amd64，os=linux |
| 桥端口 | **8100**（容器端口 / targetPort 固定） |
| 命名空间 / Deployment / PVC / Service | `dsh-engine` / `dsh-engine-test` / `dsh-engine-data` / `dsh-engine-test` |
| 凭据 Secret | `dsh-engine-secret`（Opaque，key `doubaoApiKey`）→ env `DOUBAO_API_KEY`，`optional: true` |
| NodePort | 本轮 Service 临时分配 `30322`；**不固定**：本任务 Service 可能被调度控制器按 `service-gone` 周期删除（见 §四.1）；验证链路可直连 `podIP:8100`。暖池实例 NodePort 由调度线分配，非本任务资源 |

## 三、实测验证结果（2026-11-22，Secret 注入后）

Pod `dsh-engine-test-6b4598f79b-h6f4s`（podIP 10.42.0.39，NodePort 30322）：

| 验证项 | 结果 |
|---|---|
| 镜像内 patch.yml / 桥产物就位，`dsh --version` | PASS，0.2.1-rc.3 |
| Secret 注入 `DOUBAO_API_KEY` | PASS，Pod env 长度 46（值不回显）；Deployment 无内联明文 |
| `GET /healthz` | PASS，`{"ok":true,"engine":"dsh","version":"0.2.1-rc.3"}` |
| `POST /v1/sessions` 建会话 | PASS |
| 首轮 `tool_call(read)` → `tool_result` → `final`，顺序正确，final 带真实正文 | PASS，答出 `PHASE1-ENGINE-OK`（非 error 事件） |
| 首轮拿到 DSH 内部会话 id | PASS |
| RSS 峰值采样 | PASS，峰值 ≈ 202,748 KB（桥 ≈ 57MB；dsh 子进程 ≈ 197MB） |
| 运行期 `kill -9` dsh → 异常/错误事件 | PASS，`bridge.session` + `error` |
| 强杀后磁盘会话文件保留 | PASS |
| 同 sessionId 续接：`session` 事件、复用同一 dshSid、`final` 带回答 | PASS，resumed == real dshSid |
| `DELETE /v1/sessions/{sid}` 204 | PASS |

### 复跑命令

```bash
# 本地质量门
pnpm --filter @dsh/engine-bridge lint
pnpm --filter @dsh/engine-bridge test
pnpm --filter @dsh/engine-bridge build

# VM 构建 + 推送
python scripts/engine/build_image.py

# 凭据 Secret（抽取只读 key -> stdin 建 Secret -> 核验）
python scripts/engine/inject_secret.py create
python scripts/engine/inject_secret.py verify

# 部署 / 状态 / 下线
python scripts/engine/deploy.py apply
python scripts/engine/deploy.py status
python scripts/engine/deploy.py down

# 端到端验证（NodePort 缺失时自动直连 podIP:8100）
python scripts/engine/verify.py
```

## 四、未完成项 / 遗留阻塞

1. **调度控制器跨工作负载回收（调度线侧缺陷，未在我方边界内根治）**：`dsh-scheduler` 控制器每 10s 对账，曾把我方引擎 Pod 判 draining 回收（`drain-recycle`）、把我方 Service 判残留删除（`service-gone`）。
   - 已缓解：Pod 注解 `dsh/revision: phase1-v1` 后 Pod 连续观察 110s+ 无重启、未再被回收；`verify.py` 支持 podIP:8100 兜底。
   - 待调度线处理：对账选择器应只覆盖 `app=warmpool` 工作负载；源码选择器与线上行为不一致。按文件边界未改 `packages/scheduler/**` / `deploy/scheduler/**`。
2. **本任务 Service NodePort 不固定**：Service 名不匹配 `warmpool-<pod后缀>` 命名，`service-gone` 判定不受 revision 注解影响；正式接入由调度线为暖池实例分配并维护 NodePort。
3. **arm64 镜像未构建**：本阶段仅 amd64；生产鲲鹏 920 / 麒麟 V10 的 ARM64 镜像待构建链路与磁盘允许后补。
4. **节点内存水位偏紧**：16Gi 节点绑定请求量约 15.4Gi；单 turn 峰值 RSS ≈ 193MB（dsh）+ 桥 ≈ 57MB，暖池并发上限需在生产节点按此重算。
5. **暖池需滚动重建才能拿到 Secret**：`secretKeyRef` 在 Pod 创建时解析；Secret 创建前已运行的暖池 Pod 抽查仍为 NO_KEY。暖池 Deployment 引用已正确指向 `dsh-engine-secret/doubaoApiKey`，**无需改引用**；需调度线触发暖池滚动重建（或等现有实例回收后新副本拉起），新副本自动注入。本任务边界不删除暖池 Pod。
6. **桥 open 显式 id 结论：v1 不在桥层预建磁盘会话，代码不改**。会话落盘格式由 DSH 持有并校验，桥伪造占位文件有损坏/污染风险；空 turn 预热会产生垃圾会话并占配额。`open` 无状态不校验磁盘，未知 id 在首个 turn 以 NDJSON error 下发；桥重启后续接由适配器/调度器保存 handle→dshSid 映射并重传 dshSid。可选增强（open 不存在返回 404）需先改契约，本阶段不做。
7. **观察到一次 in-place 容器重启（根因未定位）**：Pod 出现 1 次容器重启，`exitCode=255`、`reason=Unknown`；无 OOM、无探针杀死事件、审计无我方 Pod drain-recycle。重启后自动恢复，复跑验证全部 PASS，当前未复现；再发需抓桥 stderr / runtime 事件定位。
8. **正式环境凭据**：本阶段 Secret 由测试脚本从既有 dsh Pod 只读抽取创建；生产必须由凭据服务 / 部署流水线管理 Secret 并轮换，key 不入镜像、Manifest 明文或仓库。
9. **未做的范围（任务边界）**：引擎适配器、调度器、门户二开、四库网关，均不在本任务交付内。MCP 网关令牌增量（1–7）已登记为 Phase 2 待办，本期不实现，见 `docs/engine-image-v1.md` §11。

## 五、证据绝对路径

目录：`D:\DoubaoRepo\DSH产品化重构\_probe\phase1\engine\`

| 证据 | 文件 |
|---|---|
| 构建日志 | `build.log` |
| 镜像 ID / 大小 / 磁盘前后 | `image-info.txt` |
| 部署清单（脱敏） | `deploy-manifest.redacted.yaml` |
| Secret 清单（脱敏）/ 核验记录 | `secret-manifest.redacted.yaml`、`secret-verify.txt` |
| 部署 / 最终状态 | `deploy-status.txt`、`final-status.txt` |
| healthz / 会话 | `healthz.json`、`session.json` |
| 三轮 NDJSON | `turn1.ndjson`、`turn2-killed.ndjson`、`turn3-resume.ndjson` |
| RSS 采样 | `rss.txt` |
| 验证报告 | `verify-report.txt` |
| 默认插件配置 dump | `default-headless-config.yml` |
| 镜像内静态检查 | `image-inside.txt` |
| MCP 增量轮低成本验证（patch 覆盖层对比 + MCP 客户端建连时机源码取证） | `patch-env-check/`（`README.md`、`patch-env-conclusion.txt`、`dump-compare.txt`、`patchA.yml`、`patchB.yml`、`mcp-client-lifecycle.txt`、`mcp-client-src.txt`、`mcp-activate-context.txt`） |

设计文档：`D:\DoubaoRepo\DSH产品化重构\docs\engine-image-v1.md`

## 六、MCP 增量轮（2026-11-22 晚）：文档口径修正 + 两项低成本验证

> 范围：本期**不实现** MCP 网关令牌；仅文档口径修正、两项只读探测、Phase 2 待办登记。未改桥源码、未重建镜像、未动部署清单。

### 6.1 两处验证结论

| 验证 | 结论 | 证据 |
|---|---|---|
| ① `--patch` / `DSH_PATCH_PATH` 覆盖层是否生效 | **生效（配置层）**。基线镜像内两组 patch（A 关 `tool-fs`、B 关 `tool-bash`）跑 `dsh --patch <file> --profile headless --dump-config`，合成结果中被禁插件状态与 patch 一一对应，两轮插件清单不同。桥 spawn 时由 `config.ts` 读 `DSH_PATCH_PATH`、`runner.buildArgv` 拼 `--patch`，代码路径已核对。边界：本期桥启动期读取一次 `DSH_PATCH_PATH`；按 turn 动态合成 `/run/dsh/sessions/<sid>/patch.yml` 属 Phase 2（增量4）。注意 `--dump-default-config` 拒绝 `--patch`，对比合成结果须用 `--dump-config`。 | `patch-env-check/README.md`、`patch-env-conclusion.txt`、`dump-compare.txt`、`patchA.yml`、`patchB.yml`、`check_patch_env.py` |
| ② DSH 0.2.1-rc.3 MCP 客户端是否懒连接 | **启动即建连（eager），非懒连接**。源码：基线镜像内 `@deepseek-ai/dsh-mcp-client/lib/index.js`；`apply(ctx, config)` → `startConnection` → `connectGeneration(true)` → `createTransport` → `await generation.connect(transport)` → `enqueueSync(listTools)`。MCP server 在插件激活 / 子进程启动阶段完成连接与初始工具发现；`failOnStartupError` 默认 false，连接失败不阻断启动、工具不注册。Phase 2 增量6 的懒连接设计意图与基线现状不符，已在 §11.1 标注「待 DSH 版本升级后复验」。 | `patch-env-check/mcp-client-lifecycle.txt`、`mcp-client-src.txt`、`mcp-activate-context.txt` |

### 6.2 文档改动点（`docs/engine-image-v1.md`）

1. §3 口径：原「MCP 工具接入属后续阶段、不在本镜像范围」改为「本镜像已含桥与 per-turn patch 合成挂点；MCP 令牌与插件声明 Phase 2 随增量落地」。
2. §3.1 新增插件生命周期口径：每 turn 独立 dsh 子进程，插件每轮从本地缓存重载，MCP 连接每轮重建；对外「会话内插件清单稳定、每轮从本地缓存快速加载」，不称插件常驻实例；删除「插件常驻在实例里」说法。
3. §3.3 配置改动由「新会话生效 / 不重启即可调整」改为「下一轮（下一个子进程）生效」；面向运行中子进程的热生效 / 延后应用逻辑本期不做。
4. §3.4 新增 MCP 客户端行为小节（eager 结论、源码位置、对 per-turn 合成的含义、patch 覆盖层验证记录）。
5. §11 新增 Phase 2 待办：MCP 网关令牌增量 1–7、三项待拍板决策、三项待补验证。

### 6.3 对现有镜像的影响

**零影响**：本轮为纯文档修改 + 容器内只读探测（`docker run --rm`，无模型调用、无凭据明文落盘）；桥 `dist`、镜像 tag、Deployment / Secret / PVC 均未重建或变更。
