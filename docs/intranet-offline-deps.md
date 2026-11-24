# 内网离线依赖清单（物理隔离 · ARM64）

> 结论先说：**现有三个包都不自包含，物理隔离内网直接解包跑不起来。** 缺四类依赖：运行时、npm 依赖闭包、容器基础镜像、工具链/脚本依赖。
> 本文是采集与校验口径。第 1 类（运行时）我已经下载并校验完成，见第 2 节。

## 1. 缺口总览

| # | 类别 | 现状 | 后果 | 负责 |
|---|---|---|---|---|
| 1 | **运行时**（Node 24 / pnpm） | 三个包都没有 | `pnpm`、`node` 命令不存在，装不了也跑不了 | **已备（本机下载+官方哈希校验）** |
| 2 | **npm 依赖闭包** | p3 只有源码 + `vendor/*.tgz`，**无 node_modules**；lock 3283 条，本地 metadata 仅 360，**缺 2923 条** | 内网 `pnpm install` 必然失败，源码无法编译 | 待采（须在能联网的 linux 机器上做，见 §4） |
| 3 | **容器基础镜像** | 一个都没带；`deploy/` 里只有自研镜像引用 | 集群 `ImagePullBackOff`，门户/引擎起不来 | 待采（见 §5） |
| 4 | **工具链 / 脚本依赖** | python3 有、参数依赖没带；kubectl/helm 假设预装 | `scripts/*.py` 跑不了（缺 paramiko） | **已备 wheels（aarch64 cp311/cp39）**；kubectl/helm 需确认预装 |

**为什么必须提前采**：内网与互联网物理隔离，缺一个包现场补不了，只能整包重来一次。

## 2. 已备好的运行时（本包 `07-runtime/`）

| 文件 | 大小 | sha256 | 校验 |
|---|---|---|---|
| `node-v24.11.0-linux-arm64.tar.xz` | 31,021,640 | `33a6673b2c7bffeae9deec7f9f8b31aad9119b08f13d49b2ca3ee3bebfe8260f` | 已对 Node 官方 `SHASUMS256.txt` 匹配 |
| `node-v24.11.0-linux-x64.tar.xz` | 32,077,964 | `46da9a098973ab7ba4fca76945581ecb2eaf468de347173897044382f10e0a0a` | 同上，匹配 |
| `pnpm-9.15.9.tgz` | 4,311,450 | `cf86a7ad764406395d4286a6d09d730711720acc6d93e9dce9ac7ac4dc4a28a7` | 与 `packageManager` 版本一致 |
| `SHASUMS256.txt` | 2,967 | — | 官方校验清单，供内网二次核 |

安装方式（不污染系统 PATH 也行）：

```
tar -xf node-v24.11.0-linux-arm64.tar.xz -C /opt
ln -sf /opt/node-v24.11.0-linux-arm64/bin/node /usr/local/bin/node
ln -sf /opt/node-v24.11.0-linux-arm64/bin/npm  /usr/local/bin/npm
npm i -g /path/pnpm-9.15.9.tgz
node -v   # 必须 v24.11.0
pnpm -v   # 必须 9.15.9
```

> 注意：项目 `engines` 是 `node >=24 <25`，22 只能作交叉验证，不能当基线。

## 3. 已备好的 python wheels（本包 `08-python/`）

`scripts/*.py` 用 paramiko 走 SSH（本机也是这么用的）。已按 **aarch64** 下好两代解释器的闭包（各 7 个 wheel：paramiko / bcrypt / cryptography / cffi / pynacl / invoke / pycparser）：

- `08-python/aarch64/cp311/`（Python 3.11）
- `08-python/aarch64/cp39/`（Python 3.9，麒麟 V10 常见版本）

内网按实际 `python3 -V` 选目录：

```
python3 -m pip install --no-index --find-links=/path/08-python/aarch64/cp311 -r <(echo paramiko)
```

若麒麟自带 python 是 3.7/3.8，用同样方式在联网机器补 `--python-version 37/38`；**不要在内网用源码编译 cryptography**（需要 Rust/OpenSSL 头文件，必失败）。

## 4. npm 依赖闭包怎么采（最容易出事的一步）

三条硬约束：

1. **不能直接搬 Windows 的 `node_modules`**。原生模块（bcrypt、sharp、`@napi-rs/*` 等）按平台编译，Windows x64 的二进制在 aarch64 linux 上必炸。
2. **不能只搬 x86 linux 的 `node_modules`**，同理。
3. **必须按 aarch64 过滤 optional dependencies**，否则装出来缺包。

推荐做法（在能联网的 linux 机器上，x86 也可以）：

```
cd <repo>
# 1) 在 package.json 增加架构过滤（不改业务代码，只影响安装裁剪）
#    "pnpm": { "supportedArchitectures": { "os": ["linux"], "cpu": ["arm64"], "libc": ["glibc"] } }

# 2) 拉全量 tarball 进 store（会补齐 2923 条缺口）
pnpm install --frozen-lockfile --ignore-scripts

# 3) 打包 store（路径用 pnpm store path 查，别硬编码）
tar -czf pnpm-store-arm64.tar.gz -C "$(pnpm store path)" .

# 4) 内网侧
pnpm config set store-dir /data/pnpm-store   # 解开第 3 步的包到这里
pnpm install --offline --frozen-lockfile
```

替代方案（对账更直观，也更适合交付）：按 `_probe/item8/lock-closure-gap.json` 把 2923 条逐个 `npm publish` 到内网 verdaccio，形成真正的内部源；`scripts/offline/registry-sim.mjs` + `verdaccio-offline.yaml` 可作本地仿真模板。

**验收**：内网 `pnpm install --offline --frozen-lockfile` 0 error；`pnpm -r build` 全过；`node_modules/.pnpm` 里原生包带 `linux-arm64` 字样，不带 `win32-x64`。

## 5. 容器基础镜像怎么采（必须 arm64）

最小集（按 `packages/portal/librechat/deploy-compose.yml` 与 `deploy/` 现状）：

| 镜像 | 用途 | 必需 |
|---|---|---|
| `node:24-alpine` | 自研 platform-core / scheduler / engine-bridge / 门户镜像的构建基座 | 是 |
| `mongo:8.0.20` | 门户会话与消息（随 LibreChat 入栈） | 是 |
| `minio/minio`（当前测试环境对应 `dsh-minio`） | 工作区存档对象存储 | 是 |
| `nginx:1.31.9-alpine` | 门户反代 / placeholder | 是 |
| `getmeili/meilisearch:v1.35.1` | 门户搜索（若启用） | 否 |
| `pgvector/pgvector:0.8.0-pg15-trixie` | 门户 RAG（若启用） | 否 |
| `librechat-rag-api-dev-lite:latest` | 门户 RAG 服务（若启用） | 否 |

采集（在能联网、有 docker 的机器上，架构必须显式指定）：

```
docker pull --platform linux/arm64 node:24-alpine
docker pull --platform linux/arm64 mongo:8.0.20
docker pull --platform linux/arm64 nginx:1.31.9-alpine
docker pull --platform linux/arm64 minio/minio:<内网实际 tag>

docker save -o images-base-arm64.tar \
  node:24-alpine mongo:8.0.20 nginx:1.31.9-alpine minio/minio:<tag>

# 内网导入并核对架构
ctr -n k8s.io images import images-base-arm64.tar
ctr -n k8s.io images ls | grep -E 'node|mongo|nginx|minio'
```

**验收**：每个镜像 `architecture=arm64`（`docker manifest inspect` 或 `crictl inspecti` 均可）；不带 `amd64` 的镜像混进来。

自研镜像（platform-core / scheduler / engine / 门户）按 `prompts/内网研发/03-Harbor与发布通道.md` 在内网构建或离线导入，不要依赖任何 registry 在监听。

## 5.1 导入后必须对齐的两处（漏一条就卡）

离线包的 tag 与部署清单不完全一致，`ctr images import` 成功后仍需手工对齐：

| # | 项 | 包内 tag | 部署引用 | 不对齐的后果 |
|---|---|---|---|---|
| 1 | minio | `minio/minio:RELEASE.2025-09-07T16-13-09Z` | `dsh/minio:local` | ImagePullBackOff；**工作区存档/恢复/产物回传全部不可用** |
| 2 | rag-api | `registry.librechat.ai/librechat-ai/librechat-rag-api-dev-lite:latest` | 内网 Harbor 前缀 | 内网解析不到域名；且 `deploy-compose.yml` 里 librelchat 把 `rag_api` 写进 `depends_on`，可能整组起不来 |

```
# 1) minio 打 tag（或改部署清单 image 引用）
ctr -n k8s.io images tag minio/minio:RELEASE.2025-09-07T16-13-09Z \
  192.168.11.50:30090/weknora/minio:local
# 并核启动参数一致：server /data --console-address :9001，9000 探针必须 200

# 2) rag-api 二选一
#   A. 要 RAG：retag 到内网 Harbor 并改 compose 引用
#   B. 不要 RAG：删 depends_on 里的 rag_api + RAG_API_URL 留空 + librechat.yaml 关 RAG（两处一起改）
```

细节与验收见 `prompts/内网研发/03-Harbor与发布通道.md` 的"导入后强制对齐"一节。

## 6. 工具链确认项（到内网第一件事就核）

| 工具 | 谁用 | 缺了怎么办 |
|---|---|---|
| `kubectl` | 发布机 `192.168.11.47` | k3s 自带 `k3s kubectl` 可替代 |
| `helm` | 若用 helm 发布 | 需提前带二进制（arm64） |
| `docker` / `ctr` | 构建机与节点 | k3s 节点自带 containerd，`ctr` 可用 |
| `python3` + 上表 wheels | `scripts/*.py` | 已备 wheels |
| `tar` / `gzip` / `xz` | 解包 | 系统自带 |

## 7. 桌面形态（若做 09 步，另需一份）

Electron 打包是**另一个平台依赖**：`electron-v33.x-win32-x64.zip` + electron-builder 的 NSIS 资源，约 100MB+。做 09 步之前先确认要不要，别到打包时才发现下不到。
