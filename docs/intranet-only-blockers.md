# 内网专属阻塞清单（intranet-only blockers）

> 版本：2026-11-25
> 适用环境：物理隔离内网（鲲鹏 920 / ARM64 / 麒麟 V10 / k3s），含真实 PG、MongoDB、MinIO、四库实例、MCPHub 与生产 Harbor。
> 来源依据：`docs/project-code-review-20261125.md` 附录 C（16 条 CR + N-1～N-8）、`_probe/delivery-20261125/fix-*.md` 各修复回执、`docs/intranet-offline-deps.md`、`docs/audit-pg-production.md`、`prompts/内网研发/10-内网开工与验收提示词.md`。

---

## 1. 定位与判定标准

### 1.1 本文只写什么

本文只列**必须到内网（生产/交付内网或带真服务的预演集群）才能解决或验证**的阻塞项：依赖物理隔离网络、ARM64 真机、真 PG / MongoDB / MinIO、真四库端点、真 MCPHub、真调度器与暖池 Pod、生产 Harbor、企业签名环境的条目。

### 1.2 本地已修、不在本文列的部分

以下条目代码面、单测、静态断言已在本地收口，本文**不再重复列为阻塞**；其内网复验只作为对应阻塞项的"本地状态"附注，不单独成章：

- 适配器 close 路径 release 兜底、门面关闭失败不再全静默、强制回收三态结果、healthz 错误分类与 registry 摘除（CR-001 / CR-003 / CR-004 / CR-021，代码与单测已绿）。
- 审计 PG 写失败降级缓冲与补写、prune 定时入口、非 local 审计 PG 关闭 fail-fast 逃生舱（CR-016 / CR-017 / CR-018，代码与单测已绿；真库行为见 IN-04）。
- 远端四库/上下文注入/MCP 绑定等未跟踪源码随主提交入库，干净检出三包 tsc 0 错（CR-041 入库面、CR-010 入库面、CR-005 入库面，已收口；镜像与离线供应链复核见 IN-01 / IN-03）。
- 暖池 livenessProbe 代码与清单生成器双份同步（CR-009，单测与 dry-run 已绿；真机重启观测见 IN-10）。
- 门户代理白名单/大小上限/错误体、前端角色能力口径、令牌徽标、表格 key、桌面壳沙箱与进程身份等代码面（CR-022～CR-033、CR-025～CR-030、CR-032 / CR-033，本地单测或静态收口）。
- 脚本 BOM、本机路径探测化、测试口令占位化（CR-038 / CR-039 / CR-040，本地卫生收口）。

> 口径：**本地单测全绿不计为功能结论**。凡本清单列出的条目，即使代码侧已绿，也以"内网真机/真库实测通过"作为关闭判据。

### 1.3 判定标准（一条问题是否进本文）

满足下列任一条件即属"必须内网"：

1. **物理隔离**：依赖公网不可达的内网端点、内网 Harbor、内网 npm 源/verdaccio，或需要在隔离环境解包验证离线闭包完整性。
2. **ARM64 真机**：需要在鲲鹏 920 / 麒麟 V10 节点上验证镜像架构、原生模块二进制、进程冷启动与性能；x86 交叉构建只作证明，不算数。
3. **真数据服务**：连接真实 PG / MongoDB / MinIO，验证持久化、分区、保留期、对象存档/GC、归属与权限，本地内存 provider 或仿真端点不能替代。
4. **真业务链路**：连接真实四库（WeKnora / 准绳 / mnemon / mem0）与 MCPHub，验证片段验签、派生令牌、绑定下推、工具交集与吊销联动。
5. **真调度器/集群**：依赖 k3s 内调度器、暖池 Pod、PVC、NetworkPolicy、滚动发布与探针重启行为。
6. **交付物形态**：桌面安装包闭包采集在联网机完成；安装包构建与验收在内网已有 Win10 x64 终端上按 SOP 配置后离线完成；代码签名、卸载残留清理在目标 Windows 环境实测。

不满足以上条件的（纯代码修改、本地可复现断言、文档口径），一律归入本地可解清单，不在本文重复。

---

## 2. 总表

优先级沿用评审口径：P0 = 阻断上线 / 数据丢失 / 凭据泄露；P1 = 功能正确性偏差、部署配置缺口、真机未验证；P2 = 纵深防御、体验与卫生项。

| 编号 | 对应 CR / N | 优先级 | 阻塞什么 | 责任方 | 退出判据（一句话） |
|---|---|---|---|---|---|
| IN-01 | CR-041（部分） | P1 | 离线依赖包校验、Node24/pnpm/python wheels/npm 闭包在内网解包就位 | 交付 / 部署 | 全部 `.sha256` 校验 OK；离线 install 0 error；原生包为 linux-arm64 |
| IN-02 | CR-036 | P1 | 基础/第三方镜像 load → tag → push 内网 Harbor，架构与两处强制对齐 | 部署 / 存储 | 基础镜像全部 arm64/linux 且节点可拉；minio/rag-api 对齐完成 |
| IN-03 | CR-036、CR-041（部分） | P0 | 四个自研镜像 ARM64 构建、入 Harbor、节点可拉 | 部署 / 后端 | 四镜像 `Architecture=arm64`；`docker pull` 节点侧成功；版本 tag 非 latest |
| IN-04 | N-4、CR-017、CR-016 | P1 | 真审计 PG 持久化、分区迁移、保留期 prune、故障降级与补写真机核对 | 后端 + DBA | 审计事件落库可检索；CronJob prune 删超期行；PG 抖动恢复后补写无重复遗漏 |
| IN-05 | CR-019、BLK-6、BLK-7 | P1 | 真 MinIO 工作区存档、代次恢复、半写残留兜底、孤儿对象/墓碑 GC | 后端 + 存储 | 存档→恢复字节一致；5xx 墓碑可被 GC 跳过/清除；对象列表无孤儿载荷 |
| IN-06 | CR-020 | P2 | 存档 manifest 签名密钥独立配置与轮换多密钥验签窗口演练 | 后端 + 安全 | 密钥轮换后旧代次在兼容窗口内仍可验签；manifest 带密钥 id |
| IN-07 | N-1、CR-011、BLK-4、BLK-5 | P1 | 真四库 knowledge/rule/param/memory 端点接通、鉴权与归属台账核对 | 四库 / 后端 | 远端真实数据进入上下文；越界条目被拒或落 failure 审计；台账与服务端一致 |
| IN-08 | N-2、CR-012、CR-014、BLK-8 | P1 | 真 MCPHub 绑定、片段验签、三级工具交集、派生令牌签发/校验/吊销联动 | MCP / 后端 | bind→派生令牌→verify 全链通过；主令牌吊销后派生失效；nonce 不重复消费 |
| IN-09 | CR-012（残留） | P1 | 平台合成 patch 下传桥、桥读取落盘并进入 dsh spawn argv；tokenRef 解析 | 后端 / 引擎 | 真机 Pod 内 patch.yml 含合法鉴权引用与交集工具；子进程工具清单一致 |
| IN-10 | N-3、CR-009 | P1 | 暖池真实 Pod 对账：状态字段、槽位释放、探针假死重启观测 | 调度器 / 后端 | 台账与调度器 `/v1/status` 字段一致；强制回收后槽位回落；假死 Pod 被 k8s 重启 |
| IN-11 | CR-008、IMP-24 | P1 | 调度器单副本 PVC 状态重建；PVC 未挂载失败告警；多副本约束登记 | 调度器 / 部署 | 重建 Pod 后实例/会话/队列/门闩从 JSON 重建；未挂载即失败或醒目 WARN |
| IN-12 | CR-005、CR-007、CR-006 | P0 | 真引擎桥接冷启动：子进程凭据透传、内部令牌同源、会话主链路网络边界、SIGTERM 收口 | 引擎 / 部署 | 首轮 turn 无 `MISSING_CREDENTIAL`；无头/错 token 401；Pod 终止无孤儿子进程 |
| IN-13 | CR-037 | P2 | 物理隔离环境覆盖内网模型端点 patch，替换镜像内公网 ark 地址 | 引擎 / 部署 | 离线 Pod 内公网端点不通；覆盖内网 patch 后首轮 turn 走内网端点成功 |
| IN-14 | CR-035、N-5、CR-018 | P1 | 生产 Secret 逐键注入；非 local 守卫逐键缺注入拒启；轮换口径 | 部署 + 安全 | 逐键缺注入启动被 ConfigError 拒绝；Secret 就位后正常起；`kubectl get secret` 键齐全 |
| IN-15 | CR-034 | P0 | 干净集群按清单全量拉起 platform-core / portal / MongoDB / MinIO / PG，探针全绿 | 部署 | 各健康探针 200；一轮端到端会话通过；MANIFEST 列全工作负载 |
| IN-16 | CR-026 | P1 | 门户生产构建；端点发现；USER 角色越权访问管理接口 401/403 | 门户 / 后端 | 门户镜像生产构建通过；`/api/endpoints` 含 DSH 引擎；USER 直访 `/api/dsh-admin/*` 被拒 |
| IN-17 | BLK-1 ～ BLK-10 | P1 | Phase 2 十条阻断在真引擎/真 PG/真 MinIO/真 MCPHub 下独立运行时复评 | 后端 + 安全 | 十条逐条有命令/操作与实测证据；未复现项保留复现方法，不以代码走查替代 |
| IN-18 | BLK-9、backlog §一.2/§5.3.12 | P1 | 端到端场景与压测：粘滞、排队 429、扩缩 2↔8、TTL 回收、强杀迁移、并发 30/50 用户 | 调度器 / 后端 | 九类场景各有独立证据；QPS/P50/P95/峰值资源/429 次数入回执；无残留会话 Pod |
| IN-19 | N-4、CR-013、BLK-6 | P0 | 重启数据不丢：暖池 Pod 删除恢复、Mongo 会话消息、审计可检索、令牌/绑定跨重启语义核对 | 后端 + DBA | 恢复后产物字节一致；Mongo 会话仍在；审计按 sessionId 可检索；跨重启失效项有明确结论与处置 |
| IN-20 | N-6 | P2 | 桌面安装包打包闭包采集（Electron win32-x64、builder 闭包、NSIS/winCodeSign）；内网 Win10 x64 机离线打包与干净机实测 | 桌面开发 / 打包 | 内网 Win10 x64（1809+）双击安装包 → 等待页 → 门户登录 → 一轮会话；包内无 Node/pnpm/测试文件 |
| IN-21 | N-7 | P2 | 真引擎是否入安装包的决策与评估（本地 platform-core / 引擎运行时分发） | Owner + 后端 | Owner 拍板；若入包，另出本地运行时、工作区持久化与凭据分发评估 |
| IN-22 | N-8 | P2 | 生产代码签名、卸载残留（进程/端口/目录/注册表/`%AppData%`）清理规则 | 桌面开发 + 安全 | 装包/卸载后无残留进程与端口；注册表卸载项与用户目录按约定清理；未签名包标注测试版 |

---

## 3. 逐项章节

> 命令变量沿用 `prompts/内网研发/10-内网开工与验收提示词.md` §3 取值表：`$HARBOR`、`$NS`、`$TAG`、`$REPO_HOST`、`$PUB_HOST`、`$NODE_HOST`、`$SCHED_NS`、`$ENG_NS`、`$APP_DIR`、`$DEPS_DIR`、`$DELIVERY_DIR`、`$NPM_REG`、`$SECRET_DIR`、`$PG_HOST`、`$MINIO_HOST`、`$MONGO_HOST`、`$SCHED_PORT`、`$PORTAL_PORT`。凭据一律从 `$SECRET_DIR` stdin 注入，正文不写值。

### IN-01 离线依赖校验与运行时 / 闭包就位

**对应**：CR-041（部分，镜像内产物与离线供应链复核）；`docs/intranet-offline-deps.md` §1～§4。

**为什么必须内网**

- 物理隔离环境内缺一个包现场补不了；离线包在拷贝/介质环节是否损坏，只有在内网解包前用 `.sha256` 双向校验才能确认。
- npm 闭包是否覆盖全部 3283 条 lock 条目、原生模块是否按 linux-arm64 过滤，只能在内网 `pnpm install --offline` 时暴露；Windows 本机 `node_modules` 与 x86-linux 二进制不能搬入 aarch64。
- Node 24（`engines: node >=24 <25`）、pnpm 9.15.9、python wheels（cp311/cp39）的实际就位状态以内网机器为准。

**内网怎么验**

```bash
# 1) 逐包校验哈希；任一 BAD 立即停，不带伤解包
cd "$DELIVERY_DIR"
sha256sum -c DSH-内网交付包-20261123-p3.tar.gz.sha256
sha256sum -c DSH-内网离线依赖-arm64-20261124.tar.gz.sha256
sha256sum -c DSH-内网离线依赖-arm64-images-20261124.tar.sha256
sha256sum -c DSH-内网离线依赖-arm64-npm-20261124.tar.gz.sha256
sha256sum -c DSH-内网离线依赖-arm64-npm-librechat-20261124.tar.gz.sha256

# 2) 解包
tar -xzf "$DELIVERY_DIR/DSH内网交付包-20261123-p3.tar.gz" -C "$APP_DIR"
tar -xzf "$DELIVERY_DIR/DSH-内网离线依赖-arm64-20261124.tar.gz" -C "$DEPS_DIR"
tar -xzf "$DELIVERY_DIR/DSH-内网离线依赖-arm64-npm-20261124.tar.gz" -C "$DEPS_DIR"
tar -xzf "$DELIVERY_DIR/DSH-内网离线依赖-arm64-npm-librechat-20261124.tar.gz" -C "$DEPS_DIR"

# 3) 运行时就位
tar -xf "$DEPS_DIR/07-runtime/node-v24.11.0-linux-arm64.tar.xz" -C /opt
ln -sf /opt/node-v24.11.0-linux-arm64/bin/node /usr/local/bin/node
ln -sf /opt/node-v24.11.0-linux-arm64/bin/npm  /usr/local/bin/npm
npm i -g "$DEPS_DIR/07-runtime/pnpm-9.15.9.tgz"
node -v    # 预期 v24.11.0（v24.x；Node 22 只作交叉验证，不算基线）
pnpm -v    # 预期 9.15.9

# 4) 脚本依赖（按现场 python3 -V 选 cp311 / cp39）
python3 -m pip install --no-index --find-links="$DEPS_DIR/08-python/aarch64/cp311" paramiko

# 5) 离线安装与编译
cd "$APP_DIR"
pnpm config set store-dir "$DEPS_DIR/pnpm-store"
pnpm install --offline --frozen-lockfile
pnpm -r build
```

预期输出：哈希全部 `OK`；`node -v` 为 v24.x、`pnpm -v` 为 9.15.9；离线 install 0 error；`node_modules/.pnpm` 内原生包带 `linux-arm64` 字样，不带 `win32-x64`。

**当前本地状态**

- 源码 18 项未跟踪文件 + 21 个联动文件已随主提交入库；干净检出 worktree 三包 `tsc -p tsconfig.build.json --noEmit` 0 错（回执 fix-P0-1）。
- 本地工作态 vitest 定向用例全绿；但仓内未提交依赖，离线全新环境 `pnpm install` 一环未验。
- 运行时 tarball、python wheels 已下载并对官方哈希复核；npm 闭包以离线包内重生成 lock 为准。

**失败对照与回退**

- 哈希 `BAD`：包在拷贝/介质环节被换或损坏，整包重传，不要带伤解包继续。
- `OUTDATED_LOCKFILE` / `EUSAGE`：必须用离线包内重生成 lock，不回退原仓库 lock，不改 lock 里的 integrity 迁就源上的包。
- 原生模块报平台错：停止排查代码，确认闭包按 arm64 过滤；不要把开发机 `node_modules` 拷入。
- Node 22 跑通不算数：`@librechat/agents` 等包要求 `>=24`。

---

### IN-02 基础 / 第三方镜像导入 Harbor 与强制对齐

**对应**：CR-036；`docs/intranet-offline-deps.md` §5、§5.1；提示词 10 §b。

**为什么必须内网**

- 基础镜像只在内网仓库机上 `ctr images import` 后才能进 k3s containerd；镜像架构核对、tag 对齐与 push 只能在内网 Harbor 链路完成。
- minio 包内 tag 与部署引用不一致、rag-api 外网前缀内网解析不到，这两处对齐只有在真实集群起栈时才会暴露。

**内网怎么验**

```bash
# 在仓库机 $REPO_HOST 上
ctr -n k8s.io images import "$DELIVERY_DIR/DSH-内网离线依赖-arm64-images-20261124.tar"

# 逐个核对架构，必须 arm64；不带 amd64 变体混入
for img in node:24-alpine mongo:8.0.20 nginx:1.31.9-alpine \
           minio/minio:RELEASE.2025-09-07T16-13-09Z; do
  crictl inspecti "$img" | grep -E '"architecture"|"os"'
done

# 打 tag 并推送（tag 用 $TAG 或固定基础版本号，不用 latest）
docker tag node:24-alpine "$HARBOR/$NS/node:24-alpine"
docker push "$HARBOR/$NS/node:24-alpine"
docker tag mongo:8.0.20 "$HARBOR/$NS/mongo:8.0.20"
docker push "$HARBOR/$NS/mongo:8.0.20"
docker tag nginx:1.31.9-alpine "$HARBOR/$NS/nginx:1.31.9-alpine"
docker push "$HARBOR/$NS/nginx:1.31.9-alpine"

# 对齐 1：minio 包内 tag → 部署引用 dsh/minio:local
ctr -n k8s.io images tag minio/minio:RELEASE.2025-09-07T16-13-09Z \
  "$HARBOR/$NS/minio:local"
curl -fsS "http://127.0.0.1:9000/minio/health/live"   # 预期 200
```

预期输出：各镜像 `architecture=arm64`、`os=linux`；push 成功；minio 9000 探针 200。rag-api 二选一处置（要 RAG：retag 入 Harbor 并改引用；不要 RAG：删 `depends_on` 里的 `rag_api` + `RAG_API_URL` 留空 + `librechat.yaml` 关 RAG，两处一起改）。

**当前本地状态**

- 部署清单镜像字段已全部参数化占位（`${HARBOR}` / `${HARBOR_NAMESPACE}` / `${IMAGE_TAG}`），测试 VM 网段与旧仓库地址在 `deploy/` 下 0 命中；VM client dry-run 21 个清单 RC=0（回执 fix-P1-E）。
- 基础镜像最小集与采集口径已在离线依赖文档列出；minio / rag-api 两处对齐为已知待办，未在真实集群验证。

**失败对照与回退**

- push 401 或命名空间不存在：核对 `$HARBOR` 与 `$NS`，先在 Harbor 建命名空间；push 免登录指本内网仓库，不配公网账号；确认不带 `registry.librechat.ai/` 这类外网前缀。
- ImagePullBackOff 找不到 `dsh/minio:local`：tag 未对齐，补 tag 或改清单引用，并核对启动参数 `server /data --console-address :9001`。
- rag-api 拉取超时：按上述二选一处置；只删 depends_on 不关配置，或只关配置不删 depends_on，都会运行时残留问题。
- 误推 amd64 基础镜像：撤下重出，鲲鹏节点上不跑 x86 镜像。

---

### IN-03 自研镜像 ARM64 构建与 Harbor 推送

**对应**：CR-036、CR-041（部分，镜像内产物复核）；`docs/arm64-build.md`；提示词 10 §c。

**为什么必须内网**

- 生产是 ARM64 真机，自研四个镜像（scheduler / engine-bridge / platform-core / portal）必须在 arm64 上原生构建或经内建 BuildKit 交叉构建后核对架构；x86 上 QEMU 只证明能构建、能导出，真机兼容性不算数。
- 构建期 npm 源必须指向内网 verdaccio，基础镜像必须已在 Harbor 或离线包内联；构建产物与源码提交是否一致，只有重建镜像后才能复核。

**内网怎么验**

```bash
cd "$APP_DIR"
pnpm install --offline --frozen-lockfile
pnpm -r build

# 1) 调度器
DOCKER_BUILDKIT=1 docker build --platform linux/arm64 \
  --build-arg NODE_IMAGE="$HARBOR/$NS/node:24-alpine" \
  --build-arg NPM_REGISTRY="$NPM_REG" \
  -f deploy/scheduler/Dockerfile \
  -t "$HARBOR/$NS/dsh-scheduler:$TAG" .

# 2) 引擎桥（基线镜像 + 桥产物 + 默认 patch；key 不入镜像，经环境注入）
DOCKER_BUILDKIT=1 docker build --platform linux/arm64 \
  --build-arg DSH_BASE_IMAGE="$HARBOR/$NS/dsh-engine-base:$TAG" \
  --build-arg NODE_IMAGE="$HARBOR/$NS/node:24-alpine" \
  --build-arg NPM_REGISTRY="$NPM_REG" \
  -f deploy/engine/Dockerfile \
  -t "$HARBOR/$NS/dsh-engine:$TAG" .

# 3) platform-core
DOCKER_BUILDKIT=1 docker build --platform linux/arm64 \
  --build-arg NODE_IMAGE="$HARBOR/$NS/node:24-alpine" \
  --build-arg NPM_REGISTRY="$NPM_REG" \
  -f packages/platform-core/Dockerfile \
  -t "$HARBOR/$NS/dsh-platform-core:$TAG" .

# 4) 门户（LibreChat 二开）
DOCKER_BUILDKIT=1 docker build --platform linux/arm64 \
  --build-arg NPM_REGISTRY="$NPM_REG" \
  -f packages/portal/librechat/Dockerfile \
  -t "$HARBOR/$NS/dsh-portal:$TAG" .

# 逐个核架构
for img in dsh-scheduler dsh-engine dsh-platform-core dsh-portal; do
  docker image inspect --format '{{.Architecture}}/{{.Os}}' "$HARBOR/$NS/$img:$TAG"
done

# 核对通过后逐个 push
docker push "$HARBOR/$NS/dsh-scheduler:$TAG"
docker push "$HARBOR/$NS/dsh-engine:$TAG"
docker push "$HARBOR/$NS/dsh-platform-core:$TAG"
docker push "$HARBOR/$NS/dsh-portal:$TAG"
```

预期输出：四个镜像均为 `arm64/linux`；`pnpm -r build` 全过；节点侧 `docker pull "$HARBOR/$NS/<name>:$TAG"` 成功。

**当前本地状态**

- 部署清单与 Dockerfile 构建参数已参数化：`DSH_BASE_IMAGE` 未传构建参数时在 `FROM` 处 fail-fast；`NODE_IMAGE` / `NPM_REGISTRY` 为可覆盖参数位（回执 fix-P1-E）。
- Phase 0 已在 x86 VM 用 QEMU 交叉构建骨架镜像并验证 `uname -m=arm64`、`/healthz` 200；生产鲲鹏真机未验。
- 前端构建若缺 `dist/es` 产物（framer-motion / motion-dom / mermaid / parser），用 `07-runtime/` 对应 tarball 解包覆盖 `node_modules`（`--strip-components=1`）。

**失败对照与回退**

- `exec format error` / 架构不匹配：amd64 镜像混入，或基础镜像未显式指定 arm64；逐个 `crictl inspecti` / `docker image inspect` 复核，误推的 amd64 撤下重出。
- 门户构建报模块解析错、缺 `dist/es`：按上述 tarball 覆盖；四个包 `dist/es` 目录在位后再构建。
- 构建期去拉公网：先确认门户 Dockerfile 跨阶段基础镜像已入 Harbor 或已内联；构建不允许访问公网 npm / CDN。
- 镜像被 kubelet GC 清掉后表象"暖池挂了"：确认镜像已在 Harbor，节点本地被清后可从 Harbor 重新拉；保留足够磁盘水位。

---

### IN-04 真审计 PG 持久化、分区迁移与保留期 prune

**对应**：N-4、CR-017、CR-016；`docs/audit-pg-production.md`；回执 fix-P1-C §5。

**为什么必须内网**

- 审计 PG 实例与连接串只在内网；本地 `audit.pg.enabled=false` 走内存环形缓冲，重启即失，不能代表生产持久化行为。
- 月分区表迁移、保留期 DELETE、PG 断连/抖动/恢复窗口的降级缓冲与补写、补写与在线新写的排序分页，只有真 PG 连接池行为下才能核对。

**内网怎么验**

```bash
# 0) PG 就绪探针
pg_isready -h "$PG_HOST" -p 5432

# 1) 审计库分区表迁移（幂等；新库自动建父表 + default 分区 + 近两月/未来两月分区）
node "$APP_DIR/packages/platform-core/dist/audit/migrate.js"

# 2) 表结构核对：audit_events 应为按 ts 月分区的分区表
psql "$DSH__AUDIT__PG__URL" -c "\dt+ audit_events"
psql "$DSH__AUDIT__PG__URL" -c "SELECT count(*) FROM audit_events;"

# 3) 写一批事件后按 sessionId 检索（脱敏核对：authorization/password/token 落库应为 [REDACTED]）
psql "$DSH__AUDIT__PG__URL" -c \
  "SELECT session_id, action, actor, payload FROM audit_events WHERE session_id = '<测试 sessionId>' ORDER BY ts DESC LIMIT 20;"

# 4) 手动跑一轮 prune（retentionDays>0 才删；=0 为 no-op）
DSH__AUDIT__PG__RETENTIONDAYS=30 node "$APP_DIR/packages/platform-core/dist/audit/prune.js"

# 5) CronJob 实跑一轮（集群形态由 CronJob 单路承担清理，进程内定时已置 0）
kubectl create job --from=cronjob/audit-prune -n dsh-platform audit-prune-verify
kubectl logs -n dsh-platform job/audit-prune-verify
kubectl get cronjob -n dsh-platform audit-prune
```

预期输出：`pg_isready` 为 `accepting connections`；`audit_events` 为分区表；敏感字段落库 `[REDACTED]`；prune 只删旧分区行、超期行被删且返回行数；CronJob 调度 `schedule` 非空、并发策略 `Forbid`；PG 抖动恢复后 `backfillDegraded` 按序补写，无重复、无遗漏。

**当前本地状态**

- 代码侧已绿：降级缓冲（有界环形 + 失败计数 + 滞留量 getter）、PG 恢复补写、`retentionDays=0` 三层 no-op、prune 调度器与 CronJob 清单、非 local fail-fast 逃生舱，均有单测覆盖（fix-P1-C：audit/config 69 用例通过）。
- 本地 FakePool 只模拟抛错，未覆盖 pg 连接池重连/超时真实行为；WAL/磁盘死信未做（进程崩溃仍会丢缓冲内事件，登记为后续批次）。
- 旧库（非分区表）不能原地 `CREATE TABLE IF NOT EXISTS` 升级，需维护窗口按 `audit-pg-production.md` §1 五步迁移（pg_dump → rename legacy → 建新分区表 → INSERT 回灌 → 校验后删 legacy）。

**失败对照与回退**

- PG 未就绪就起平台：先过 `pg_isready`，再启 platform-core；`fourlib.pg.enabled=true` 时不得回落内存 provider，回执要记录实际生效 provider 类型。
- prune 一行未删：核对 `retentionDays` 是否为 0（默认不清理）；生产 overlay 注入 30 或 90。
- 补写后分页错位/重复计数：核对补写事件 ts 早于在线新写，`ORDER BY ts DESC` 分页无错位；有重复则查 `backfillDegraded` 出队条件。
- 降级缓冲水位告警：失败计数/滞留量已经 getter 暴露，尚未接独立 metrics/告警通道；待内网监控口径确定后补指标上报。

---

### IN-05 真 MinIO 工作区存档、代次恢复与墓碑 GC

**对应**：CR-019、BLK-6、BLK-7；`docs/phase2-backlog.md` §三；提示词 10 §g.4。

**为什么必须内网**

- 真对象存储的打包/上传/代次核对/恢复/孤儿对象回收只能在 MinIO 实例上联调；本地 Local store 与仿真端点不覆盖 S3 5xx、墓碑跳过、跨代次回退行为。
- 存档桶配额（200MB/会话）、`out/` 产物回传门户消息的链路依赖真实 MinIO 与 Mongo 配合。

**内网怎么验**

```bash
# 1) MinIO 存活与存档桶可写
curl -fsS "http://$MINIO_HOST:9000/minio/health/live"

# 2) 一轮会话后触发存档：核对 out/ 产物打包到中心 MinIO，代次（generation）落档
#    恢复未完成时新请求应返回 429 SESSION_RESTORE_PENDING

# 3) 删除/漂移暖池 Pod，从最新完整代次恢复；比对产物字节一致
#    （产物哈希/字节数以平台存档记录为准，逐条贴进回执）

# 4) 制造一条 5xx 删除失败的墓碑记录，触发 GC 后核对：
#    - 墓碑对象被清除或被 list 跳过；
#    - 孤儿载荷不再长期占存储；配额与水位不失真。

# 5) 桶侧列表核对（mc 别名指向内网 MinIO；凭据从 Secret 注入）
mc alias set internal "$MINIO_HOST:9000" "$ARCHIVE_AK" "$ARCHIVE_SK"
mc ls --recursive internal/<存档桶>/ | head -50
mc admin info internal
```

预期输出：MinIO live 200；存档→恢复产物字节一致；恢复未完成返回 429；GC 后 list 不返回旧墓碑对象；孤儿对象被回收。

**当前本地状态**

- 代码侧已认：staging + 双向核对 + size + 原子 rename + 上一代回退；prune await + 404 成功 + 5xx 墓碑 + list 跳过 + GC 与 failing 上报（BLK-6 / BLK-7 走查结论，未做真 MinIO E2E）。
- 墓碑 GC（`gcTombstones`）当前无 HTTP 端点、无周期任务调用点；代码面归档单测覆盖本地 store，真对象存储联调未做。
- secretRef 解析为 B 类：工厂仍直注 AK/SK，上线前由部署层/密钥管理把 secretRef 解析为实际 AK/SK 注入环境变量。

**失败对照与回退**

- 存档/恢复报 S3 连接错：核对 MinIO 探针、桶初始化 Job 与 AK/SK 注入；minio tag 未对齐见 IN-02。
- 恢复半写残留：核对 staging 目录、size 双向核对与原子 rename 生效；回退到上一代次不应纳入候选。
- 孤儿对象越积越多：补内部管理端点或周期任务调 `gcTombstones`；墓碑加 TTL；GC 结果进审计/指标。
- 半写恢复失败：回到上一代完整代次，禁止把残缺代次挂为当前代次。

---

### IN-06 存档 manifest 签名密钥轮换兼容窗口

**对应**：CR-020。

**为什么必须内网**

- 密钥轮换演练依赖内网 Secret 下发与多密钥验签窗口；历史代次 manifest 验签是否兼容，只有在真实存档对象上才能核对。

**内网怎么验**

```bash
# 1) 用 secret A 打包一批会话代次 manifest
# 2) 轮换为 secret B（manifestSecret 独立配置项，不与 archive.internalToken 复用）
# 3) 用 B 验签 A 期历史代次：兼容窗口内应通过；manifest 记录所用密钥 id
# 4) 超出兼容窗口的旧代次：有明确迁移/重新打包流程文档，不静默拒绝
```

预期输出：轮换后旧代次在多密钥窗口内可验签；历史代次恢复不被误拒；密钥 id 可追溯。

**当前本地状态**

- 现状 manifest 签名密钥复用 `archive.internalToken`；`workspace-archive.service.ts` 验签用当前 secret 重算 digest，无旧密钥兼容/多密钥窗口，也不记密钥 id（CR-020 走查结论）。
- 代码面单测覆盖当前密钥单路径验签；独立配置项与窗口逻辑属待实现/待配置项。

**失败对照与回退**

- 轮换后旧代次全部验签失败：说明无兼容窗口；立即回退旧密钥或按迁移流程重新打包，禁止在无兼容方案时强推轮换。
- 密钥与内部访问令牌同值轮换导致存档验签连带失效：拆分两个配置项，轮换节奏解耦。

---

### IN-07 真四库端点接通与归属台账核对

**对应**：N-1、CR-011、BLK-4、BLK-5；`docs/local-vs-intranet-scope.md` §2；`prompts/内网研发/04-四库真连.md`。

**为什么必须内网**

- 四库真实端点（WeKnora 业务 API、准绳 zs-api/zs-mcp/zs-web、mnemon/mem0 HTTP 适配层）与机器账号 token 只在内网；本地为内存 provider 与仿真端点，不能替代真实鉴权与归属裁剪。
- 条目归属（userId / assistantId / projectId / scope）由远端服务端裁剪，平台侧只做契约 DTO 校验；越界过滤是否生效要接真远端才能观测。

**内网怎么验**

```bash
# 1) 四库服务可达性（集群内地址）
#    WeKnora / zs-api / zs-mcp / mnemon 适配层逐个 /healthz 或业务健康探针

# 2) 平台侧台账对照
curl -fsS -H "X-Admin-Token: <从 Secret 读取>" \
  "http://$NODE_HOST:$PORTAL_PORT/api/dsh-admin/fourlib/overview"

# 3) 一轮会话内核对四库真实命中（非仿真）：
#    知识 / 规则 / 参数 / 记忆条目进入上下文视图；provider 类型为 PG/远端，不是内存

# 4) 归属抽测：构造他人 scope 条目返回，断言平台侧拒绝或落 gateway.context failure 审计
psql "$DSH__FOURLIB__PG__URL" -c \
  "SELECT scope, scope_id, count(*) FROM fourlib_entries GROUP BY scope, scope_id;"
```

预期输出：台账资源数与远端服务端一致；`gateway.fourlib.overview` 条目归属清晰；越界条目不进入上下文，越界尝试落 `gateway.context` failure 审计；`fourlib.pg.enabled=true` 时生效 provider 为 PG provider。

**当前本地状态**

- 远端适配器（knowledge / rule / param Port + `gateway.*` 配置键）与契约 DTO 校验本地完成，对仿真端点五类用例（正常/401/5xx/超时/字段缺失）通过；上下文注入失败不阻断对话、落 failure 审计。
- 本地通路有 `isHitInScope` 白名单与越界审计；远端通路无二次兜底（CR-011）。
- 记忆通路选型未决：(a) 头less profile 内置 mnemon 插件 / DSH_HOME 持久化；(b) 独立 mnemon HTTP 适配层；mem0 server 待按选型部署。

**失败对照与回退**

- 远端 401：先核对机器账号 token 与登录方式，不归因为网络不通；凭据走 Secret 注入，不写进配置跟踪文件。
- 远端返回他人 scope 条目：平台侧应拒绝或审计；若无二次兜底，在 `assembleContextView` 后补一层 scope 断言与越界审计（代码缺口，登记遗留，不在内网现场改实现）。
- 记忆通路未接：`memoryRecall` 不得用仿真数冒充真命中；选型结论与部署状态记入回执。
- 误把 `fourlib.pg.enabled=false` 当生产配置：会回落内存 provider，仅本地/mock 可接受，生产不允许。

---

### IN-08 真 MCPHub 绑定与派生令牌全链路

**对应**：N-2、CR-012、CR-014、BLK-8；`prompts/内网研发/05-记忆通路与MCPHub.md`。

**为什么必须内网**

- 真实 MCPHub 地址、片段 HMAC secret、端点白名单属内网配置；本地 sim MCPHub 不能替代真实建连、插件工具清单与令牌签发/吊销联动。
- 片段验签、时效、主体、白名单、nonce 一次性消费、三级工具交集、主令牌与派生令牌关系，需要在真服务上跑完整绑定生命周期。

**内网怎么验**

```bash
# 1) 平台侧发起绑定：POST 绑定片段（HMAC 验签 + 时效 + 主体 + 白名单 + nonce）
#    绑定记录落平台台账：GET /admin/mcp/binds
curl -fsS -H "X-Admin-Token: <从 Secret 读取>" \
  "http://$NODE_HOST:$PORTAL_PORT/api/dsh-admin/mcp/binds"

# 2) 派生令牌签发 → verify 一次成功；台账：主令牌 / 派生令牌
curl -fsS -H "X-Admin-Token: <从 Secret 读取>" \
  "http://$NODE_HOST:$PORTAL_PORT/api/dsh-admin/mcp/tokens/main"
curl -fsS -H "X-Admin-Token: <从 Secret 读取>" \
  "http://$NODE_HOST:$PORTAL_PORT/api/dsh-admin/mcp/tokens/derived"

# 3) 吊销联动：吊销主令牌后，其派生令牌应失效；重放同一 nonce 片段应被拒
curl -sS -X POST -H "X-Admin-Token: <从 Secret 读取>" \
  "http://$NODE_HOST:$PORTAL_PORT/api/dsh-admin/mcp/tokens/main/<tokenId>/revoke"

# 4) 下一轮 turn 子进程工具清单 = 三级交集（平台允许 ∩ 插件声明 ∩ 令牌授权）；越权工具被拒

# 5) 审计核对：只记主体标识/插件/令牌 id/工具集，不落明文；跨会话跨主体复用令牌即拒
```

预期输出：bind → 派生令牌 → verify 全链通过；主令牌吊销后派生 401；同一 nonce 重放 403；工具集与三级交集一致；审计无明文令牌。

**当前本地状态**

- 代码侧已认：三级交集（平台 `*` 时取插件∪令牌后再交，空交集 403）、scope 四元对齐、nonce 在验签/时效/主体/白名单之后一次性消费、审计无明文；平台侧 bind 下推桥已接 `POST /v1/sessions/:sid/bind`（带 `X-Internal-Token`），turn 可携带 `patch`（回执 fix-P1-A）。
- 限制：令牌/绑定/nonce 为进程内态，重启失效；吊销/过期记录本地无淘汰；桥侧消费 turn body `patch` 与 tokenRef 解析未接线（见 IN-09）。
- nonce 文件非 PG，多副本共享未验证（BLK-8 遗留）。

**失败对照与回退**

- 桥 bind 401：核对平台 `internalToken` 与桥 `DSH_INTERNAL_TOKEN` 为同一份密钥；HMAC secret 两端同值。
- 绑定下推失败：当前为单次 best-effort，无重试/对账补推；本地记录不回滚、不阻断响应，落 error 日志；漂移后等下一次 bind 重新下推。
- 重放被误判合法：核对 nonce 存储与一次性消费语义；多副本共享 nonce 未落地前，避免把绑定状态跨副本迁移。
- 片段校验前置失败时 nonce 已消费（CR-015 边角）：令牌过期/吊销场景需重新获取片段；两阶段预占为后续优化。

---

### IN-09 patch 落盘进 spawn argv 与 tokenRef 解析

**对应**：CR-012（残留 1）、CR-014；`docs/engine-adapter-contract-v0.md` §4.3；`docs/phase2-backlog.md` §2.1。

**为什么必须内网**

- 平台合成 patch 是否被桥读取、落盘到会话 patch 文件、再进入 `dsh --patch` / `DSH_PATCH_PATH` argv，链路跨平台→桥→子进程，只有真机 Pod 内可核对。
- tokenRef 解析依赖内网 K8s Secret / 密钥管理；patch 段是否含合法鉴权引用与裁剪后工具集，需要真 MCP 客户端 eager 建连时观测。

**内网怎么验**

```bash
# 1) 绑定一轮后，进桥 Pod 查看 per-turn patch.yml（tmpfs，0600）
kubectl exec -n "$ENG_NS" <桥 Pod> -- \
  sh -c 'cat /run/dsh/sessions/<sessionId>/patch.yml'

# 2) 核对：
#    - MCP server 段含合法鉴权引用（不是只有 tokenRef 注释）；
#    - allowedTools 与三级交集一致；
#    - 子进程 dsh argv 含 --patch / DSH_PATCH_PATH 指向该文件；
#    - 无 tokenRef 时不产出可连配置。

# 3) 下一轮 turn 子进程 MCP 客户端已连插件，工具清单与 patch 段一致

# 4) 进程命令行核对（不打印凭据值）
kubectl exec -n "$ENG_NS" <桥 Pod> -- ps -ef | grep dsh
```

预期输出：patch.yml 鉴权引用合法、工具集一致；argv 携带 patch 路径；子进程工具清单与交集一致；凭据值不出现在命令行明文与日志。

**当前本地状态**

- 平台侧 `withBindPatch` 按最新绑定记录调 `synthesizePatch`，产物 YAML 挂到 `TurnRequest.patch`；合成成功/失败落 `mcp.patch-synth` 审计（成功记 digest/插件数，失败不阻断对话）。
- 桥 `runner.ts` 当前按桥侧自有绑定记录合成 patch 并落盘进 spawn argv，尚未读取 turn body 的 `patch` 字段；patch-synth 产物中 tokenRef/allowedTools 仍为注释，明文解析/header 注入由 Secret 侧完成（CR-014，B 类后置）。
- 平台 base patch 为空，base 文件仍由桥侧 `config.patchPath`（`DSH_PATCH_PATH`）提供。

**失败对照与回退**

- 子进程没加载插件：先查平台绑定记录是否下推到桥，再查桥是否读取 turn body patch；两段分别定位。
- 工具集未裁剪：核对引擎 mcp-client 侧或 patch 段工具白名单落地状态。
- tokenRef 解析不出：核对 Secret 注入与 tokenRef 引用关系；无凭据不产出可连配置，避免 eager 建连裸奔。
- patch 含明文凭据：立即撤出，改走环境变量/Secret 引用；patch 文件权限保持 0600。

---

### IN-10 暖池真实 Pod 对账与探针假死重启观测

**对应**：N-3、CR-009；`prompts/内网研发/07-真机端到端与压测.md`。

**为什么必须内网**

- 调度器实例表/会话表/队列/忙锁与平台台账的对账、`/v1/release` 槽位回落，依赖 k3s 内调度器与引擎 Pod；本地 static/mock 无此链路。
- livenessProbe 连续失败后 k8s 是否重启 Pod、桥假死（事件循环卡死/子进程挂住不吐 NDJSON）是否被摘除，只有集群观测可得。

**内网怎么验**

```bash
# 1) 调度器健康与鉴权
curl -fsS "http://$NODE_HOST:$SCHED_PORT/healthz"
# 无头访问 /v1/status 必须 401
curl -sS -o /dev/null -w '%{http_code}\n' "http://$NODE_HOST:$SCHED_PORT/v1/status"
# 带 token 才 200
curl -sS -H "X-Scheduler-Token: <从 Secret 读取>" \
  "http://$NODE_HOST:$SCHED_PORT/v1/status"

# 2) 台账与调度器原始状态对照：容量卡片、在线会话表、实例表、审计尾表字段一致
curl -fsS -H "X-Admin-Token: <从 Secret 读取>" \
  "http://$NODE_HOST:$PORTAL_PORT/api/dsh-admin/runtime/status"

# 3) 强制回收后槽位回落：本地登记摘除 + 调度器确认释放；unreachable 分支按三态呈现
kubectl get pods -n "$SCHED_NS"
kubectl get pods -n "$ENG_NS"

# 4) 探针复核：Pod 模板含 livenessProbe（/healthz:8100，initialDelay 20s / period 10s / threshold 3）
kubectl describe deploy warmpool -n "$ENG_NS" | grep -A8 livenessProbe

# 5) 注入桥事件循环阻塞或子进程挂死，观察 k8s 连续 3 次失败后重启 Pod
```

预期输出：`/healthz` 200；无头 401、带 token 200；台账字段与 `/v1/status` 一致；强制回收后槽位回落；假死 Pod 被自动重启，会话不粘滞到死实例。

**当前本地状态**

- livenessProbe 已在基线 yaml 与清单生成器双份补齐，单测断言字段一致；VM client dry-run RC=0（回执 fix-P2-2）。
- 适配器 close 失败 release 兜底、强制回收三态与 registry 摘除代码/单测已绿（fix-P1-A / fix-P1-B）；真机调度器不可达分支未跑过 HTTP 复核。
- 暖池基线常驻 2、峰值 8；allocate 响应 `workspaceGeneration`、实例 `archiveStatus` 等字段以源码 HEAD 为准，线上旧镜像不含。

**失败对照与回退**

- 台账与调度器字段对不上：先核对平台适配器句柄与调度器记录双份状态，TTL 回收兜底口径；不一致态记入回执。
- 假死 Pod 不重启：核对 livenessProbe 端口与 `DSH_BRIDGE_PORT` 自定义覆盖值一致；`/healthz` 免鉴权分支在 `assertInternalToken` 之前返回，探针不带 token。
- 回收后槽位仍占：按 `released / local-only / failed` 三态区分；`local-only` 需人工核对后重试，不弹成功提示。
- 扩缩未按水位自动突发：当前 `max` 仅用于 `/healthz` 与配置上限，空闲不足时排队/429；按队列水位自动扩缩属调度器行为变更，见 IN-18 与 backlog。

---

### IN-11 调度器单副本 PVC 状态重建与多副本约束

**对应**：CR-008、IMP-24；`docs/phase2-backlog.md` §0.4、§一.10；回执 fix-P1-E §4。

**为什么必须内网**

- 实例表/会话表/队列/忙锁/扩缩冷却与防抖代次落 PVC `/data/scheduler-state.json`；Pod 重建后能否从 JSON 重建、PVC 未挂载是否失败或告警，只有 k3s 环境可验。
- 多副本选主与状态外置（PG）为后置项；上线拓扑固化为单副本，该约束必须在真机部署时守住。

**内网怎么验**

```bash
# 1) 记录当前状态
curl -sS -H "X-Scheduler-Token: <从 Secret 读取>" \
  "http://$NODE_HOST:$SCHED_PORT/v1/status" | tee /tmp/sched-before.json

# 2) 删除/重建 scheduler Pod
kubectl delete pod -n "$SCHED_NS" -l app=scheduler
kubectl rollout status deploy/scheduler -n "$SCHED_NS"

# 3) 重建后实例表/会话表/队列/门闩从 JSON 文件恢复，与 before 对账
curl -sS -H "X-Scheduler-Token: <从 Secret 读取>" \
  "http://$NODE_HOST:$SCHED_PORT/v1/status" | tee /tmp/sched-after.json

# 4) PVC 未挂载/挂载失败场景：启动应失败或输出醒目 WARN（不在生产忽略该告警）

# 5) 约束核对：replicas 保持 1，strategy 为 Recreate；禁止扩到 1 以上
kubectl get deploy scheduler -n "$SCHED_NS" -o jsonpath='{.spec.replicas}{"\n"}{.spec.strategy.type}{"\n"}'
```

预期输出：重建后 `/v1/status` 表项从 PVC JSON 恢复；pending 门闩仍在；PVC 未挂载时启动失败或 WARN；`replicas=1`、`strategy=Recreate`。

**当前本地状态**

- 拓扑口径已写入部署 README 第 7 节：单副本 + PVC 备份；PVC 丢失/未挂载/挂载失败时槽位/队列/忙锁全丢；平台句柄与调度记录双份状态靠 TTL 兜底一致，重建窗口以调度器 PVC 记录为准。
- 门闩（latch）为 StateStore JSON，非 PG；无 pending 超时死线；多副本选主 + 状态外置前置条件（状态机去文件依赖、跨副本一致性、选主切换与脑裂防护、外置恢复对账）已登记 backlog，本轮不改代码。

**失败对照与回退**

- 重建后状态丢失：核对 PVC 挂载与 `/data/scheduler-state.json` 落盘；PVC 备份由内网定时备份/DBA 方案承担，清单不提供快照声明。
- 想扩多副本提可用性：选主 + 状态外置落地前禁止 `replicas > 1`；双写脑裂风险高于单点收益。
- 门闩超时悬挂：补 pending 超时死线与清理，登记后续批次。

---

### IN-12 真引擎桥接冷启动、凭据透传与会话主链路边界

**对应**：CR-005（P0）、CR-007、CR-006；回执 fix-P0-1 §3.3、fix-P1-A §4。

**为什么必须内网**

- 子进程能否继承 `DOUBAO_API_KEY`、首轮 turn 是否报 `MISSING_CREDENTIAL`，只有新 dist 入镜像后的真引擎 Pod 上可见；本地跑工作区代码带透传改动，不复现。
- 桥 NodePort 暴露面与 NetworkPolicy 源网段限制、会话主链路（open/turns/DELETE）内部 token 鉴权、Pod 终止时在端子进程/进程组收口，都需要集群网络与滚动发布环境验证。

**内网怎么验**

```bash
# 1) 镜像为本轮构建 tag；核对 Pod 内环境变量透传（不回显明文值，只看存在性与长度）
kubectl describe pod -n "$ENG_NS" <桥 Pod> | grep DOUBAO_API_KEY
kubectl exec -n "$ENG_NS" <桥 Pod> -- sh -c 'test -n "$DOUBAO_API_KEY" && echo KEY_PRESENT'

# 2) 一轮真 turn：日志/审计无 MISSING_CREDENTIAL，正文与工具事件真实出现
#    子进程 env.DOUBAO_API_KEY 非空

# 3) 会话主链路鉴权：无 token / 错 token 直连桥 NodePort
#    POST /v1/sessions 当前应被拒（401）或被 NetworkPolicy 拒绝
curl -sS -o /dev/null -w '%{http_code}\n' -X POST \
  "http://$NODE_HOST:<桥 NodePort>/v1/sessions" -H 'Content-Type: application/json' \
  -d '{"sessionId":"probe-noauth"}'

# 4) 内部端点带 X-Internal-Token 通过；空头/错头 401（常量时间比较）

# 5) SIGTERM 收口：起一轮在途 turn，kubectl exec 向桥 Pod 发 SIGTERM，
#    5s 内 Pod 内无残留 dsh 子进程；无孤儿子进程与 emptyDir 残留泄漏
kubectl exec -n "$ENG_NS" <桥 Pod> -- sh -c 'ps -ef | grep dsh'
```

预期输出：`KEY_PRESENT`；首轮 turn 无凭据错误；会话端点无 token 被 401/策略拒绝；内部端点带 token 200、无头 401；SIGTERM 后子进程被集中回收。

**当前本地状态**

- 凭据透传改动（`PARENT_ENV_PASSTHROUGH_KEYS` 含 `DOUBAO_API_KEY`，支持 `DSH_BRIDGE_PASSTHROUGH_ENV` 扩展）已随源码提交入库；从 commit 重建镜像后子进程可继承（回执 fix-P0-1 §3.3）。
- 适配器 open 失败路径 best-effort release 恰好一次；忙锁 finally 清；请求侧 env 敏感键拦截；内部端点空值 fail-closed 401。
- 待真机：桥 `runner.ts` 子进程环境真实继承；会话主链路补 `X-Internal-Token` 校验（过渡期 NetworkPolicy 限定源网段）；shutdown 遍历关闭活动会话/进程组兜底（CR-006）。

**失败对照与回退**

- 首轮报 `MISSING_CREDENTIAL`：核对镜像 tag 是否为本轮构建；Secret 是否挂载并透传到桥子进程；key 不烘进镜像层。旧镜像/HEAD 时代构建同样带此风险，必须重建。
- 同网段其它负载可直连桥开会话/推 turn/删会话：补会话主链路内部 token 校验；过渡期收紧 NetworkPolicy 源网段为 platform-core/调度器网段。
- 滚动发布后 Pod 内残留 dsh 进程：shutdown 未清理在端子进程；补活动会话逐个 closeSession 与进程组 SIGKILL 兜底。
- 桥 internalToken 与平台 archive token 不同值：桥 fail-closed 401；Secret 侧对齐同一份密钥。

---

### IN-13 公网 ark 端点离线 patch 覆盖

**对应**：CR-037；`prompts/内网研发/05-记忆通路与MCPHub.md` patch 章节。

**为什么必须内网**

- 生产与互联网物理隔离，镜像内固化的公网 ark 端点不可达；内网模型端点地址、provider 配置只能在内网 patch/配置层注入。
- 覆盖方式（`DSH_PATCH_PATH` 指向内网 patch 或配置层注入 provider baseURL）需要离线 Pod 内验证连通性。

**内网怎么验**

```bash
# 1) 离线 Pod 内确认公网端点不通（预期连接失败，不作为缺陷）
kubectl exec -n "$ENG_NS" <桥 Pod> -- \
  curl -fsS --max-time 3 "https://ark.cn-beijing.volces.com/api/v3" || true

# 2) 以内网 patch 覆盖（挂载覆盖层 / DSH_PATCH_PATH 指向内网 patch；
#    修改前先 kubectl cp 从 Pod 拷出原文件，在现有内容上增量修改后回写，禁止整体替换示例文件）

# 3) 覆盖后首轮 turn 走内网模型端点成功；模型名/endpoint 与内网清单一致
#    日志无公网地址回退、无 DNS 解析公网域名失败重试
```

预期输出：公网地址不通符合隔离预期；内网 patch 生效后首轮 turn 走内网端点成功；patch 内不含公网地址与明文凭据。

**当前本地状态**

- `deploy/engine/patch.yml` 随镜像 COPY，当前含公网 ark baseURL 与模型名；代码侧未改动该文件（回执 fix-P0-2 §7）。
- patch 覆盖链路（`--patch` / `DSH_PATCH_PATH`）在 Phase 1 验证过两组不同 patch 下工具启用状态变化；内网端点 patch 模板待现场填值。

**失败对照与回退**

- 首轮 turn 报端点不可达：核对覆盖 patch 是否挂载生效、`DSH_PATCH_PATH` 是否指向内网文件；不要在镜像层重烘公网地址。
- patch 被示例文件整体覆盖：回退到从 Pod 拷出的原文件，按增量方式补内网端点段；placeholder 未替换不得上线。
- 模型名在内网不存在：核对内网模型清单与 patch 模型字段；`toolCallMode: suppress` 在门户环境必须保持。

---

### IN-14 Secret 逐键注入与非 local 守卫拒启复核

**对应**：CR-035、N-5、CR-018；回执 fix-P1-E §2。

**为什么必须内网**

- 生产 Secret 真实值只在内网下发；非 local 环境逐键缺注入是否被守卫拒绝、Secret 就位后是否正常起，只能在集群内验证。
- 凭据轮换方式、条件凭据（远端四库/记忆 token、MinIO AK/SK）可选口径需要现场核对。

**内网怎么验**

```bash
# 1) Secret 键齐全性核对（平台命名空间）
kubectl get secret -n dsh-platform platform-core-secret -o jsonpath='{.data}' | jq -r 'keys[]'
kubectl get secret -n dsh-platform portal-secret -o jsonpath='{.data}' | jq -r 'keys[]'
kubectl get secret -n dsh-engine dsh-engine-secret -o jsonpath='{.data}' | jq -r 'keys[]'

# 2) 逐键缺注入拒启：临时摘掉一个守卫键（如 facade-api-key）滚动重启，
#    预期启动被 ConfigError 拒绝并打醒目 WARN；恢复后正常起
#    守卫键：facade-api-key / mcp-fragment-hmac-secret / archive-internal-token /
#    audit-ingest-token / audit-admin-token / engine-scheduler-token /
#    fourlib-pg-url / audit-pg-url

# 3) 审计 PG 开关守卫：非 local 且 audit.pg.enabled=false（无逃生舱）→ ConfigError；
#    显式 audit.allowMemoryWithoutPg=true → 仅 WARN，且禁止带入 prod

# 4) 门户 Secret：creds-key/iv、jwt-secret/refresh、mongo-uri、dsh-facade-apikey、
#    dsh-platform-admin-token 逐键就位；缺失时门户启动失败而非裸奔

# 5) 轮换演练：新旧值切换不中断在途会话；轮换记录入运维台账
```

预期输出：守卫键缺一即拒启；Secret 就位后 Running；`kubectl get secret` 键齐全、无悬空引用；逃生舱仅联调环境使用。

**当前本地状态**

- Secret 模板已补齐：7 个 Secret / 32 键 / 35 引用，悬空引用 0、未引用键 0（回执 fix-P1-E §2）；守卫代码（facade apiKey / ingestToken / adminToken / hmacSecret / internalToken / fourlib pg url / schedulerToken / audit pg url）本地单测覆盖缺键拒启。
- 桥侧 `DSH_INTERNAL_TOKEN`、`DSH_MCP_HMAC_SECRET` Secret 模板已补；清单生成器当前仅注入 `DOUBAO_API_KEY`，另两个 env 的 secretKeyRef 引用待接线（未接线不影响主 turn 链路，但桥内部端点 401、MCP 绑定链不启用）。
- Mongo 鉴权 URI：platform-core-config 当前为无凭据 Service DNS 地址；生产 Mongo 开启账号密码时需在 platform-core Secret 补带凭据连接串。

**失败对照与回退**

- 缺键仍启动成功：守卫未生效；核对 `app.env` 是否误置 local、逃生舱是否被带入 prod。
- 条件凭据误判必填：远端四库/记忆 token、MinIO AK/SK 为条件可选；未启用对应后端时不强制。
- 桥 Secret 键未引用：先补清单生成器 secretKeyRef，再上线桥内部端点与 MCP 链。
- 凭据写进 yaml/Dockerfile/日志/前端：立即撤出，改 stdin/Secret 注入；轮换旧值作废。

---

### IN-15 干净集群全量清单部署与探针验收

**对应**：CR-034（P0）；回执 fix-P0-2 §1、§7；提示词 10 §f。

**为什么必须内网**

- platform-core 常驻、门户 LibreChat、MongoDB、MinIO、PG 清单只能在干净集群 apply 后验证拉起；本地进程直跑不依赖清单，不能代表部署完整性。
- 工作负载探针、Service 端口对齐、Secret 引用、端到端一轮会话，只有真实集群可验。

**内网怎么验**

```bash
# 顺序：deps（PG/Mongo/MinIO）→ platform-core → engine/scheduler/warmpool → portal
kubectl diff -f deploy/deps/
kubectl apply -f deploy/deps/
kubectl diff -f deploy/platform-core/
kubectl apply -f deploy/platform-core/
kubectl diff -f deploy/scheduler/
kubectl apply -f deploy/scheduler/
kubectl diff -f deploy/portal/
kubectl apply -f deploy/portal/

# 探针与状态
kubectl get pods -n dsh-deps
kubectl get pods -n dsh-platform
kubectl get pods -n dsh-scheduler
kubectl get pods -n dsh-engine

curl -fsS "http://$NODE_HOST:<platform 端口>/healthz"     # 预期 200，adapter=dsh-bridge
curl -fsS "http://$NODE_HOST:$PORTAL_PORT/health"          # 门户 200
pg_isready -h "$PG_HOST" -p 5432
curl -fsS "http://$MINIO_HOST:9000/minio/health/live"
mongosh "mongodb://$MONGO_HOST:27017/admin" --eval "db.adminCommand('ping')"
```

预期输出：各探针 200 / `ok:1`；一轮端到端会话通过；交付 MANIFEST 列全工作负载（platform-core、portal、mongodb、minio、postgres、scheduler、warmpool、audit-prune CronJob）。

**当前本地状态**

- 14 个部署清单（platform-core 5、portal 3、deps 4、README 2）已落地；VM client dry-run 12 个文件 RC=0，Secret 引用存在性核对无悬空（回执 fix-P0-2）。
- 清单结构、探针、资源 requests/limits、Service 端口对齐已本地核对；真实集群 apply、跨服务连通性与端到端会话未跑。
- 平台 Mongo 鉴权 URI、桥 Secret 两个 env 引用为已知待补项（见 IN-14）。

**失败对照与回退**

- 某负载 ImagePullBackOff：查镜像是否在 Harbor、tag 对齐、imagePullSecrets 是否按内网规则补充。
- platform-core refused：Service/容器端口没对上；401 是凭据问题，不是网络不通。
- 依赖未就绪就起平台：先等 PG / MinIO / Mongo 探针通过，再启平台组件。
- 不得把 compose 或测试 VM 临时部署说成"已上集群"；清单补齐前只能完成镜像构建与入 Harbor。

---

### IN-16 门户生产构建、端点发现与 USER 越权 403

**对应**：CR-026；`prompts/内网研发/06-门户接真引擎与SSO.md`；提示词 10 §f、§g.2。

**为什么必须内网**

- 门户生产构建（client + server）在离线闭包与内网 npm 源下能否出产物，只有构建环境可验；端点发现、custom endpoint 指向、角色/能力鉴权在真会话上才能核对。
- SSO 真实 IdP 连通、角色映射为 B 类；USER 角色直访管理接口必须在真用户体系下验 401/403，前端隐藏入口不算数。

**内网怎么验**

```bash
# 1) 门户生产构建（离线闭包 + 内网源）
cd "$APP_DIR/packages/portal/librechat"
pnpm install --offline --frozen-lockfile
pnpm run build:packages
pnpm run client build

# 2) 端点发现：列表必须含 DSH 引擎；模型列表走 /v1/models 动态拉取
curl -fsS "http://$NODE_HOST:$PORTAL_PORT/api/endpoints"
curl -fsS "http://$NODE_HOST:$PORTAL_PORT/v1/models"

# 3) 越权对照：普通 USER 会话直访管理代理，必须 401/403
curl -sS -o /dev/null -w '%{http_code}\n' \
  -H "Authorization: Bearer <USER 会话令牌>" \
  "http://$NODE_HOST:$PORTAL_PORT/api/dsh-admin/runtime/status"
curl -sS -o /dev/null -w '%{http_code}\n' \
  -H "Authorization: Bearer <USER 会话令牌>" \
  "http://$NODE_HOST:$PORTAL_PORT/api/dsh-admin/mcp/tokens/derived"

# 4) 管理角色会话：四页接口 200；前端入口与服务端 ACCESS_ADMIN 能力口径一致
```

预期输出：构建产物落 `client/dist`；端点列表含 DSH 引擎；模型列表返回 `dsh-default` / `dsh-code`；USER 直访 `/api/dsh-admin/*` 401/403；管理员按能力可访问四页。

**当前本地状态**

- 代理鉴权闭环 `requireJwtAuth + requireAdminAccess`，无 token 实测 401；上游 `baseUrl` / `adminToken` 仅环境变量读取、未配置 fail-closed 503；出站不带浏览器 Cookie、不回写上游响应头。
- 前端入口判定 `role === 'ADMIN'` 与服务端 `ACCESS_ADMIN` 能力两套口径（CR-026）：能力体系下角色与能力可 grant 解耦；代码面统一读取能力的改造口径已定，真机 grant/撤回行为未验。
- `toolCallMode: suppress` 为门户环境必须配置；SSO 未实接，本地注册关闭/审批制、测试账号下线属内网配置项。

**失败对照与回退**

- 前端不显示入口但直访放行：角色与能力分叉；入口判定改读已持有 `ACCESS_ADMIN` 能力，角色仅兜底。
- 显示入口但服务端 403：能力被收回而前端未跟随；按能力探测刷新入口状态。
- 工具调用报 `Tool "bash" not found`：custom endpoint 的 `tool_calls` 被当本地工具执行；核对 `toolCallMode: suppress`。
- 门户构建缺 `dist/es`：按 IN-03 失败对照用 07-runtime tarball 覆盖。

---

### IN-17 Phase 2 十条阻断独立运行时复评

**对应**：BLK-1 ～ BLK-10（CR-041 附表）；`docs/phase2-backlog.md` §0.1；提示词 10 §g。

**为什么必须内网**

- 十条阻断本轮仅代码走查，运行时复评始终未真正发生；必须在真引擎 / 真 PG / 真 MinIO / 真 MCPHub 下逐条独立复跑，代码认账不等于复评通过。

**内网怎么验（逐条）**

| 编号 | 复评动作 | 预期 |
|---|---|---|
| BLK-1 internal 三端点零鉴权 | 无头/错头调三内部端点 | 401，空值 fail-closed |
| BLK-2 主体身份可伪造 | 跨账号会话，body 伪造 `user` | principal 取 API key hash 派生值，伪造不认 |
| BLK-3 断连取消不生效 | 中断连 SSE，查子进程退出 | AbortController 生效，落 `CLIENT_ABORTED`，子进程退出 |
| BLK-4 四库归属缺失 | 接真 PG/远端，越界条目 | PG provider + 归属表拦截；strict 未登记也拒 |
| BLK-5 召回不复核 ctx | 真 mnemon/远端召回他人条目 | `isHitInScope` 白名单 + 越界审计 |
| BLK-6 恢复半写残留 | 中断恢复后核对代次 | staging + size + 原子 rename + 上一代回退生效 |
| BLK-7 MinIO prune 吞错 | 真 MinIO 注入 5xx 删对象 | await + 404 成功 + 5xx 墓碑 + list 跳过 |
| BLK-8 片段可重放 | 真 MCPHub 重放同 nonce 片段 | 一次性消费拒绝；多副本 nonce 共享状态记录 |
| BLK-9 同会话并发 turn | 同会话并发请求 | 进程内 409 `SESSION_BUSY`；全局并发/排队结论单独标注 |
| BLK-10 open 失败池泄漏 | 故障注入 open 失败 | best-effort release 恰好一次，原始错误不被覆盖 |

每条贴命令/操作与实测输出；未复现项保留复现方法，标"未复现"而非通过。

**当前本地状态**

- 十条代码走查结论：BLK-1/2/3/6/7/8/10 代码认；BLK-4/5 部分认（远端归属/真 mnemon 未接）；BLK-9 仅进程内单飞，全局并发/排队未做。
- 本地单测覆盖进程内行为；真服务连接、故障注入、跨账号越权、多副本共享均未跑。

**失败对照与回退**

- 复评不通过：记为遗留阻塞，不进交付 GO 口径；回退到代码走查结论不得宣称已修。
- BLK-9 多实例并发：进程内 409 不算全局上限；全局并发/排队依赖调度器粘滞与水位，随 IN-18 压测一并验证。
- BLK-8 多副本 nonce：共享存储未落地前，绑定/令牌状态不跨副本迁移。

---

### IN-18 端到端场景与规模韧性压测

**对应**：BLK-9、backlog §一.2、§5.3.12；提示词 10 §g.5。

**为什么必须内网**

- 分配粘滞、排队 429、自动扩缩 2→8→2、TTL 回收、强杀迁移、存档恢复、降冷唤醒、并发 30 / 50 用户 10 分钟压测，只能在真集群与真调度器上跑；指标（QPS、首字/整轮 P50/P95、峰值 Pod 与内存、429 次数、release 与 allocate 对账）以真机数据为准。

**内网怎么验**

```bash
# 1) 场景逐项：分配粘滞 / 排队 429 / 扩缩 2↔8 / TTL 回收 / 强杀迁移 / 存档恢复 / 降冷唤醒
#    每个变更性动作（强杀、删 Pod、扩缩）留独立证据，不以稳态观测替代

# 2) 压测：并发 30、50 用户，持续 10 分钟
#    记录 QPS、首字延迟 P50/P95、整轮延迟 P50/P95、峰值 Pod 数与内存、429 次数
#    核对 release() 与 allocate() 对得上

# 3) 压测结束核对无残留会话 Pod
kubectl get pods -n "$ENG_NS"
kubectl get pods -n "$SCHED_NS"
```

预期输出：九类场景各有独立证据；扩缩终态回到 2/2；无残留会话 Pod；`release` 计数与 `allocate` 对账一致；429 仅出现在排队/水位满场景。

**当前本地状态**

- 基础版调度策略已落地：单实例单活跃会话、单用户 4 / 全局 8 / 排队 8、忙锁 120s 兜底；VM 验过 2↔8 自动扩缩与降冷唤醒状态恢复，验完缩回 2。
- 按队列水位自动突发扩缩为设计缺口：`max` 当前仅用于 `/healthz` 与上限，空闲不足只排队/429；全局三层并发策略为后置项。

**失败对照与回退**

- 压测后残留会话 Pod：核对 TTL 回收与忙锁兜底；泄漏槽位按 IN-10 三态回收。
- 扩缩不触发：区分"水位自动突发未实现"与"配置水位不当"；前者记 backlog，后者调配置。
- 429 异常偏多：核对暖池水位、忙锁超时与会话回收链路；不把排队失败误判为引擎故障。

---

### IN-19 重启数据不丢

**对应**：N-4、CR-013、BLK-6；提示词 10 §g.4、§7.2。

**为什么必须内网**

- 暖池 Pod 删除后从 MinIO 恢复、MongoDB 会话与消息重建后仍在、审计事件按 sessionId 可检索，依赖真存储与真库；进程内令牌/绑定/nonce 跨重启语义也要在真机重启后核对。

**内网怎么验**

```bash
# 1) 记一轮会话的 conversationId、sessionId、产物清单与哈希

# 2) 删暖池 Pod，从最新完整代次恢复；out/ 产物字节一致
#    恢复未完成返回 429 SESSION_RESTORE_PENDING

# 3) MongoDB 中会话与消息重建后仍在
mongosh "mongodb://$MONGO_HOST:27017/admin" --eval \
  'db.getSiblingDB("<门户库>").conversations.findOne({conversationId:"<conversationId>"})'

# 4) 审计按 sessionId 检索仍在；actor 为服务端派生值；敏感字段 [REDACTED]
psql "$DSH__AUDIT__PG__URL" -c \
  "SELECT session_id, action, actor, ts FROM audit_events WHERE session_id='<sessionId>' ORDER BY ts DESC;"

# 5) 平台/调度器 Pod 重启后核对：
#    - 已签发派生令牌/绑定/nonce 的现状行为（当前进程内态，重启失效是预期）；
#    - 若已落 PG/共享存储，跨重启应仍有效且 nonce 不重复消费。
```

预期输出：恢复产物字节一致；Mongo 会话消息不丢；审计可检索；跨重启失效项有明确结论（现状内存态 vs 已持久化），不带"重启不丢"的未经验收承诺。

**当前本地状态**

- 工作区存档 staging/核对/rename/回退代码已认；审计 PG 写入/查询脱敏与参数化本地单测绿；调度器 StateStore JSON 落 PVC 重建。
- 令牌/绑定/nonce 纯内存 Map，重启即失效；吊销/过期记录本地无淘汰；平台 nonce 文件随容器重建丢失（无 stateRoot 卷挂载）；持久化落 PG/共享存储与 retention 策略为段 2 后置。

**失败对照与回退**

- 恢复后产物字节不一致：回到上一代完整代次；核对 MinIO 上传完整性与配额截断规则。
- Mongo 会话丢失：核对 `MONGO_URI` 与持久化 PVC；文字进 Mongo、文件进仓库，靠 conversationId 挂钩。
- 重启后旧令牌不可用：属现状内存语义，记遗留；持久化方案落地后再验跨重启有效。
- 审计只在内存环内：生产不允许；按 IN-04 接审计 PG 与逃生舱纪律。

---

### IN-20 桌面安装包闭包采集与干净机实测

**对应**：N-6；`docs/desktop-shell.md` §3、§5、§6；`prompts/内网研发/09-桌面与本地形态.md`。

**为什么必须内网/打包机**

- Electron win32-x64 运行时、electron-builder v26 闭包、NSIS/winCodeSign 外部 bundle 在可联网机采集并校验哈希，闭包单独成包带入内网。**内网已有 Win10 x64 终端，可承担离线打包与验收**，不再以"内网无 Windows 打包机"为由判为出不了安装包；打包机需按 SOP 准备环境（Node 24 x64 + pnpm 离线安装、`%ELECTRON_BUILDER_CACHE%`、`ELECTRON_MIRROR` 指向本地目录），并确认系统版本（x64、Win10 1809+；Win7 终端不支持，需单独标注）与权限口径（默认 per-user 安装无需管理员；per-machine 需管理员）。
- 安装包能否在干净 Windows（无 Node/pnpm/源码目录）双击起、到门户登录、跑一轮会话，只能在干净 Win10 x64 真机实测；本机（Windows 11）产出的验证只算部分证据，Win10 真机验收列入内网清单。

**内网怎么验**

```text
闭包采集侧（联网机；闭包单独成包，不并入 linux/arm64 服务端总包）：
1. 采集 electron-v33.4.11-win32-x64.zip、electron-builder@26.18.x 闭包、
   app-builder-bin / 7zip-bin、nsis-3.0.4.1 / nsis-resources-3.4.1 / winCodeSign-2.6.0，
   逐件 sha256 对账；闭包体积以 lock 实装后 store/缓存目录实测复算。
2. 接入 electron-builder：win.target=nsis、arch=[x64]；files 只收 dist/ 与必要静态资源。

内网 Win10 x64 打包机侧（离线出包，机器需先按 SOP 配置）：
2a. 离线安装 Node 24 x64 与 pnpm 9.15.9（win-x64 Node 运行时随桌面闭包带入；现有 arm64 运行时包只含 linux arm64/x64，不含 win-x64）；
2b. 设置 `npm_config_offline=true`、`npm_config_cache` 指向本地离线缓存目录、`ELECTRON_MIRROR` 指向本地 Electron 包目录、`%ELECTRON_BUILDER_CACHE%` 指向本地 builder 缓存目录；
2c. `npm ci --offline`（或 pnpm 对应离线安装）后跑 electron-builder；先确认系统为 Win10 x64 1809+，安装口径默认 per-user（无需管理员），如需 per-machine 走管理员开关。

干净机侧：
3. 双击安装包 → 等待页 → 门户登录页 → 一轮会话；
4. 核对安装目录内无 pnpm/npm/.ts 源码/*.test.ts/*.map/vitest/eslint/typescript 等 dev 产物；
5. 关窗后无残留进程、无占用端口（3080/3100/3110）。
```

预期输出：干净机装包可用；包内无开发期工具链与测试文件；一轮会话打通；打包闭包清单与哈希可追溯。

**当前本地状态**

- 壳源码 P0 已接等待页/健康探测/子进程托管；窗口安全基线 `nodeIntegration:false / contextIsolation:true / sandbox:true`，desktop 32 用例全绿。
- electron-builder 未引入，无 build 配置、无 `build/` 资源目录；Electron zip 与三 bundle 哈希已实测复核，npm 闭包体积为估算（187 MiB 压缩 / 243 MiB 解包量级）；未出任何 exe/msi/nsis 安装物。
- 建议锁 electron-builder v26 stable；P1 只出 Windows x64 纯壳包，win32-arm64 列后续可选增量。

**失败对照与回退**

- 干净机起不来：核对安装包是否自带 Electron 运行时，未依赖机器 Node/pnpm；TempCopy/受限会话判定与 `--no-sandbox` 开关留痕。
- 包内混入 devDependencies：打包配置按生产依赖裁剪；扫描 `app.asar` 与安装目录确认无测试/类型/map 产物。
- 闭包版本漂移：以 lockfile 实装复算体积与哈希；不上 v27 alpha（架构校验更严、配置 breaking）。

---

### IN-21 真引擎入包决策

**对应**：N-7；`docs/desktop-shell.md` §5.5、§6.3。

**为什么必须内网/Owner 拍板**

- 安装包是否自带本地 platform-core / 引擎运行时，涉及内网引擎形态、工作区持久化与凭据分发，需 Owner 决策；入包方案依赖现场内网运行时与打包环境评估。

**内网怎么验**

```text
1. Owner 拍板：P1 纯壳（连已在跑的本地/远端服务）还是包内自带引擎；
2. 若入包：另立评估——本地 Node 运行时、原生模块、工作区目录持久化、
   凭据分发与升级方式；真引擎二进制/patch/工作区随包规则；
3. 评估结论与工作量、风险记入交付文档，不阻塞纯壳包出包。
```

预期输出：决策结论明确；入包则有独立评估清单与验收口径；不入包则桌面形态只连外部服务。

**当前本地状态**

- 09 口径先 mock 出第一版；真引擎（dsh 二进制 + patch + 工作区 + 凭据分发）属第二版，未评估。
- 本地形态真正难点是 dsh 引擎本体怎么在用户电脑跑，属打包/分发/升级问题，不是平台配置问题。

**失败对照与回退**

- 未拍板就按入包打包：工作量与风险显著高于纯壳；先出纯壳包，入包单列评估。
- 凭据随包分发：禁止；凭据走首次启动配置/内部交接，不烘进安装包。

---

### IN-22 代码签名、卸载残留与清理规则

**对应**：N-8；`docs/desktop-shell.md` §5.4、§6.3。

**为什么必须内网**

- Authenticode 证书/企业 CA 在内网侧；安装/卸载后注册表卸载项、`%AppData%` 配置日志、临时目录、快捷方式与后台进程残留，只能在目标 Windows 环境实测。

**内网怎么验**

```text
1. 测试包无签名时标注"测试版"；正式分发备证书（内网自签或企业 CA），过 SmartScreen 口径；
2. 安装后核对：注册表卸载项、快捷方式、安装目录、用户配置/日志目录；
3. 卸载后核查：无残留进程、无占用端口、目录与注册表项按 NSIS 规则清理；
4. 异常退出（强杀/崩溃）后子进程与日志收口复测；
5. 签名链/时间戳/证书过期策略记入运维台账。
```

预期输出：卸载后无残留进程/端口/目录/注册表项；未签名测试包有明确标注；正式包签名可验。

**当前本地状态**

- `core-manager.ts` 只收口本壳自管子进程，不按端口/进程名枚举杀别人实例；`window-all-closed` 退出；崩溃兜底零弹窗。
- 安装/卸载侧残留核查（注册表卸载项、`%AppData%`、临时目录、快捷方式）未做；NSIS 卸载清理规则未配置；代码签名未引入。

**失败对照与回退**

- SmartScreen 拦截未签名包：测试包标注测试版；正式分发前补签名，不要求用户绕过拦截。
- 卸载后残留子进程/日志：补 NSIS 清理规则与异常退出收口策略；核对自管 PID 表不被 basename 误杀。
- 凭据/日志留存在用户目录：按约定目录可清理，崩溃转储与日志不外泄敏感信息。

---

## 4. 建议执行顺序

严格按依赖排序，每步过退出判据再进下一步；B 类真端点/凭据在对应步骤注入，代码缺口记遗留，不在内网现场改实现。

| 顺序 | 步骤 | 条目 | 依赖前置 |
|---|---|---|---|
| 1 | 依赖栈就位：哈希校验、解包、Node24/pnpm/wheels、离线闭包 install | IN-01 | 交付包与离线闭包到位 |
| 2 | 基础/第三方镜像 load → 核对 arm64 → tag → push Harbor；minio/rag-api 对齐 | IN-02 | IN-01 |
| 3 | 服务栈起栈：PG / MongoDB / MinIO 就绪探针；审计库分区迁移 | IN-04、IN-05、IN-06 | IN-02 |
| 4 | 自研四镜像 ARM64 构建、架构核对、入 Harbor | IN-03 | IN-01、IN-02 |
| 5 | 真四库接通与归属核对 | IN-07 | 步骤 3（PG）、IN-04 |
| 6 | 真 MCPHub 绑定与派生令牌全链；patch 进 argv 与 tokenRef 解析 | IN-08、IN-09 | IN-07、步骤 4 |
| 7 | 暖池/调度器真机：Pod 对账、探针重启、PVC 重建、单副本约束 | IN-10、IN-11 | 步骤 4 |
| 8 | 真引擎桥接冷启动、凭据透传、网络边界、SIGTERM 收口；内网端点 patch 覆盖 | IN-12、IN-13 | 步骤 7 |
| 9 | Secret 逐键注入与守卫拒启复核；干净集群全量清单 apply；门户生产构建与越权对照 | IN-14、IN-15、IN-16 | 步骤 3、4、7、8 |
| 10 | Phase 2 十条阻断独立运行时复评；端到端场景与压测韧性 | IN-17、IN-18 | 步骤 5～9 |
| 11 | 重启数据不丢：Pod 恢复、Mongo/审计可检索、令牌跨重启语义结论 | IN-19 | IN-15、IN-18 |
| 12 | 桌面线：闭包采集、干净机实测、入包决策、签名与卸载 | IN-20、IN-21、IN-22 | 纯壳包不依赖服务端上线；入包评估待 IN-21 决策 |

> 回退原则：任一步骤退出判据未过，不进入下一步；变更性动作（强杀、删 Pod、扩缩、轮换、卸载）必须有独立证据，不以一次稳态观测替代。

---

## 5. 禁止项

1. **凭据不进 yaml / Dockerfile / 镜像层 / 前端 / 日志 / 回执**：主令牌、明文密钥、`DSH__*` 真实值不写进任何跟踪文件；账户口令走内部交接与 `$SECRET_DIR`（权限 700，用完即清），本文命令一律变量或 `CHANGE_ME_*` 占位。
2. **不跳过 placeholder 校验**：部署前核对 Secret 占位值（如 `REPLACE_AT_DEPLOY_TIME`、`CHANGE_ME_*`）已替换；替换值不进跟踪文件。修改引擎 `cordis.patch.yml` 前先 `kubectl cp` 从 Pod 拷出原文件，在现有内容上增量修改后回写，禁止用示例文件整体替换。
3. **不在 ARM64 节点上跑 x86 镜像**：基础镜像与自研镜像必须 `linux/arm64`；x86 二进制只用于预演环境交叉验证；误推的 amd64 立即撤下重出。
4. **不动生产网段以外的共享集群资源**：dify / harbor / weknora / tam / zhunsheng 等既有服务只读；只操作本方案声明的 `dsh-deps` / `dsh-platform` / `dsh-scheduler` / `dsh-engine` 命名空间与指定镜像/配置变更。
5. **不 push 外网、不依赖公网 registry**：所有镜像只推内网 Harbor；构建期不访问公网 npm / CDN；不带 `registry.librechat.ai/` 等外网前缀进 tag。
6. **不用 `latest` tag**：镜像标签用语义化版本 + 日期；不在生产节点手工 `docker build`（除该步明确授权且留构建日志）。
7. **不在内网现场改代码**：环境差异走 `config/<env>.yaml`、环境变量、Secret、镜像 tag；发现要改代码，停下来记遗留并回执，不在内网补实现。
8. **不把内存 provider / 仿真端点 / 本地单测当作已联调结论**：B 类项以真机真服务实测为准；未复现项保留复现方法，标"未复现"。
9. **不把一次稳态观测当变更性动作已验证**：强杀、删 Pod、扩缩容、密钥轮换、卸载各有独立证据与回退记录。
