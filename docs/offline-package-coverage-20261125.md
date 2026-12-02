# 离线交付包覆盖审计（内网离线开发 / 内网离线打包桌面版）

- 审计日期：2026-11-25
- 审计对象：`delivery/` 下现有全部离线交付件
- 审计口径：内网物理隔离、鲲鹏 920 ARM64、麒麟 V10、k3s；Node 24 基线；门户 LibreChat（MIT）二开。
- 审计边界：
  - 只读审计；未提交、未 push；本轮未在断网 Win10 复跑打包、未安装 NSIS；本机 Win11 既有打包产物（`dist-out/`）仅作基线部分证据；未访问 `192.168.11.x`；未打镜像；未改动本机在跑进程（LibreChat 3080 / platform-core 3100 / mongod 27017 / 仿真 4310/4320/8201 均未触碰）。
  - 解包取证目录：`_probe/release-20261125/audit/`（仓库根目录下，不在 `delivery/` 交付目录内）。
  - 本机为 Windows 11，本机产出的验证只算部分证据；**Win10 真机验收属于内网清单**。
  - 判定规则：要么命令 + 证据，要么明写"未验证"；全文不使用"应该可以"类表述。
- 证据根目录：`_probe/release-20261125/audit/`（仓库根目录下；下文证据路径均相对该目录，另有注明的除外）。

---

## 0. 结论先行

1. **离线开发：现有包 = 部分可；补齐列明缺口后可在内网完成。**
   自研 workspace 闭包（318 包）与门户 LibreChat 闭包（3317 包）已在联网测试 VM（x86_64 Debian 13）上以 `--offline` 复装成功（rc=0，日志在案）；但**断网环境下的 `build` / `test` 尚未实跑**；vendor file: 依赖 tgz 已由增量补丁包 G5 补齐，其余测试二进制未采等项属可补齐缺口。
2. **离线打包桌面版：桌面打包闭包已入交付；闭包覆盖 ≠ 已验证，须内网 Win10 x64 终端按 §4 SOP 复跑并真机验收后才算通过。**
   桌面闭包 `DSH桌面版-离线打包依赖-20261125.tar.gz`（182,781,152 B，sha256 `5f345e33807b39eea25960f32169392b18db0710df14af7a2bd12c2685a351fb`）已落盘，解包 12 件 / 184,264,443 B，五组构成见 §3.5；内层 `SHASUMS256.txt` 复核 0 mismatch。本机 Win11 已产出定版安装包（仅部分证据），安装/启动/进门户/卸载残留全部列内网 Win10 真机验收。
3. **剩余缺口（带证据位置；桌面打包闭包已补齐，不再列入缺口）**：
   - **源码包缺 vendor file: 依赖 tgz（已由增量补丁包补齐）**：`vendor/sheetjs-ce-0.20.3.tgz`（2,409,498 B）被 `api/package.json` 与闭包 lock 以 `file:` 引用，未进入 `DSH-项目源码交付包-20261125.tar.gz`；已出增量补丁包 `DSH-项目源码补丁-vendor-sheetjs-20261125.tar.gz`（2,397,724 B，sha256 `9f2b60bd…28c428c4284`，见 §6 G5）；证据：`audit-coverage-findings-20261125.json` → `source.vendor_missing_from_source`。
   - **门户测试二进制未采**：mongodb-memory-server 的 mongod、Playwright/Puppeteer 浏览器二进制均未采集；证据：`closure-lc/arch-report-librechat.txt` §6、`evidence/npm/librechat/README-内网安装.md` §6。
   - **4 个前端 runtime tgz 散落未入 base 包**：`framer-motion 12.40.0 / mermaid 11.17.2 / @mermaid-js/parser 1.2.1 / motion-dom 12.40.0` 仅散落在 `离线依赖-20261124/07-runtime/`，未打入 arm64 base tar.gz；版本与门户闭包 lock 一致，闭包离线复装已含这些包；散 tgz 是否为冗余副本或另有分发用途，需内网核对；证据：§1.5。
   - **7z 分卷不齐**：说明称 5 卷，磁盘仅 001/002，内容未验证；证据：§1.10。

---

## 1. 表 1：现有包覆盖了什么

> 体积与 sha256 已由本次审计复核；8 个有旁车 `.sha256` 的包全部 MATCH，明细见 `audit-hashes-20261125.json` / `.txt`。

| # | 交付件（`delivery/` 下） | 体积 / sha256 前 12 位 | 覆盖类别 | 能给谁用 | 怎么用（可粘贴命令，linux/arm64 内网机） | 证据位置 |
|---|---|---|---|---|---|---|
| 1 | `DSH-内网离线依赖-arm64-images-20261124.tar` | 3,668,847,616 B；`0d032556d9a5`（MATCH 旁车） | 容器镜像（7 个，全部 `linux/arm64`） | 内网 k3s 节点 / containerd 部署运行时基础镜像 | `ctr -n k8s.io images load DSH-内网离线依赖-arm64-images-20261124.tar`；`ctr -n k8s.io images ls | grep -E 'node\|mongo\|minio\|meili\|nginx\|pgvector\|rag'`；逐镜像 `crictl inspecti <tag>` 核 `architecture=arm64` | `images/audit-images-arch.json`（7 个 config blob 的 os/arch 实测）；`audit-images-list.txt`；原始导入日志 `离线依赖-arm64-20261124/evidence/images/` |
| 2 | `DSH-内网离线依赖-arm64-npm-20261124.tar.gz` | 21,902,766 B；`c918643648d0`（MATCH） | 服务端自研 workspace npm 闭包（pnpm store v3，318 包） | 自研 `shared / scheduler / engine-bridge / platform-core / desktop / agent-memory` 的离线安装、构建、lint、单测依赖 | 解包到 store 目录后：`pnpm install --offline --frozen-lockfile --ignore-scripts --store-dir <解出的 store 目录>`；须先用闭包内 `pnpm-lock.yaml` 覆盖源码 lock（见 §2.1 注） | `closure-ws/arch-report.txt`（318 包、离线 rc=0）；`closure-ws/pnpm-lock.yaml`；`evidence/npm/install-offline.log`（reused 318 / downloaded 0）；成员清单 `audit-DSH-内网离线依赖-arm64-npm-20261124-list.txt` |
| 3 | `DSH-内网离线依赖-arm64-npm-librechat-20261124.tar.gz` | 455,749,764 B；`57b2a349718e`（MATCH） | 门户 LibreChat 二开 npm 闭包（npm `_cacache`，3317 包） | 门户 `api / client / packages/*` 工作区离线安装与构建依赖 | 解出 `cacache/`；用包内 `lock/package-lock.json` 覆盖源码 lock；然后：`npm ci --offline --ignore-scripts --no-audit --no-fund --cache=<cacache 目录> --registry=https://registry.npmmirror.com --os=linux --cpu=arm64 --libc=glibc` | `closure-lc/arch-report-librechat.txt`（3317 包、离线 rc=0）；`evidence/npm/librechat/lc-offline-final-D.log`（`added 3317`、`FINAL_D_RC=0`）；deadproxy 复测 `lc-offline-final-E-deadproxy.log`；成员清单 `audit-DSH-内网离线依赖-arm64-npm-librechat-20261124-list.txt` |
| 4 | `DSH-内网离线依赖-arm64-20261124.tar.gz` | 79,284,743 B；`8c8e8c4691d0`（MATCH） | 运行时 + python wheels + 清单/MANIFEST：Node 24.11.0 linux-arm64 / linux-x64、pnpm 9.15.9、aarch64 wheels 14 个（cp311 7 + cp39 7） | linux 开发/打包机运行时；`scripts/*.py`（paramiko 链）的离线 python 依赖 | `tar -xf node-v24.11.0-linux-arm64.tar.xz -C /opt`；`npm i -g /path/pnpm-9.15.9.tgz`；`python3 -m pip install --no-index --find-links=/path/08-python/aarch64/cp311 paramiko`；`node -v` 须 v24.11.0，`pnpm -v` 须 9.15.9 | `MANIFEST.sha256` 复核记录 `audit-manifest-verify-20261125.txt`（24/24 通过）；成员清单 `audit-DSH-内网离线依赖-arm64-20261124-list.txt` |
| 5 | `离线依赖-20261124/07-runtime/` 4 个前端 tgz（散落件，未打入上表 base tar.gz） | framer-motion 1,228,169 B；mermaid 17,796,365 B；mermaid-js-parser 2,228,172 B；motion-dom 764,730 B | 前端图表/动效依赖 tarball；版本与门户闭包 lock 一致：`framer-motion 12.40.0`、`mermaid 11.17.2`、`@mermaid-js/parser 1.2.1`、`motion-dom 12.40.0` | 门户闭包离线复装已含上述包（3317 包内）；这 4 个散 tgz 是冗余副本还是另有独立分发用途，交付文档未标注，需内网核对 | 不单独提供安装命令；若核对后需随包归档，按 MANIFEST sha256 校验后入包 | 磁盘目录 `离线依赖-20261124/07-runtime/`；base tar.gz 成员清单中无 `framer/mermaid/motion`（已逐条比对）；版本比对 `closure-lc/lock/package-lock.json` |
| 6 | `DSH-项目源码交付包-20261125.tar.gz` | 24,411,905 B；`a99ea9a8b58b`（MATCH） | 全量源码（自研包 + 门户二开 + config/deploy/scripts/prompts/docs） | 内网继续研发的源码基线；不含 `node_modules`、`dist`、`.env/.env.*`、vendor 下 `*.tgz`（缺失的 `sheetjs-ce-0.20.3.tgz` 由 #11 补丁包补齐） | 解包后先解 #11 补丁包，再按 #2 / #3 闭包离线安装；**注意源码包内 lock 与闭包重生成 lock 不一致，须按 §2.1 替换** | `src-pkg/`（本次解包副本）；lock 哈希：源码包 `aeb015d0…de487c3`，ws 闭包 `1ad0ee09…f0058f0`；排除规则见包内 `00-接收说明.txt` |
| 7 | `DSH-内网继续研发交付包-20261124.tar.gz` | 203,952 B；`0f6db5aacf93`（MATCH） | 研发资料：`prompts/内网研发/*`、`docs/*`、`config/*`、`deploy/*`、`scripts/sim/*`、证据 JSON | 内网研发流程依据、仿真替身脚本、部署模板 | 解包到源码树对应位置；仿真脚本直接 `node scripts/sim/fourlib-sim.mjs` 等（端口见脚本头部） | `audit-rdkit-list.txt` |
| 8 | `DSH插件-agent-memory-内网开发包-20261124.tar.gz` / `…-20261123.tar.gz` | 16,819,137 B（`68c878ae4e88`，无旁车）；9,075,654 B（`578d2b5ddfcd`，无旁车） | 记忆反思单插件：源码 + 提示词 + tools 脚本 + win32-x64 `yaml` 运行时（WIP） | 插件内网开发/调试 | 按包内 `MANIFEST.sha256` 与 tools 脚本使用；win32-x64 那份 `yaml` 仅插件调试用，非服务端闭包 | 本次仅列成员与哈希，未解包复核内部一致性 |
| 9 | `DSH内网交付包-20261123-p3.tar.gz` / `…-p2fix.tar.gz` | 66,671,405 B（`15feeb3ee20d`）；35,283,440 B（`31f2decccfcd`） | 历史基线包（20261123）；磁盘另有同名解包副本 | 回溯对照用；**现行源码基线以 #6（20261125）为准** | 不作为内网安装源 | 哈希明细 `audit-hashes-20261125.json` |
| 10 | `DSH交付材料-20261124.7z.001` / `.002` | 943,718,400 B（`acd3e9b2dbe0`）；675,003,538 B（`c2afc167dd4d`） | 分卷压缩材料 | **不可用：`00-接收说明` 称共 5 卷，磁盘仅 001/002，分卷不齐，无法解压，内容未验证** | 补齐 003/005（或确认废弃）前不提供安装/解压命令 | `00-接收说明-20261124.txt`；本次哈希仅记录分卷本级 |
| 11 | `DSH-项目源码补丁-vendor-sheetjs-20261125.tar.gz`（+ `.sha256`） | 2,397,724 B；`9f2b60bdea39c7…28c428c4284`（旁车 MATCH） | 增量补丁：`vendor/sheetjs-ce-0.20.3.tgz`（2,409,498 B，sha256 `ffb3006b…081390b`）+ `README.txt` | 补齐源码包遗漏的门户 file: 依赖；不重打原源码包、不覆盖现有交付件 | 源码根目录：`tar -xzf DSH-项目源码补丁-vendor-sheetjs-20261125.tar.gz`；`sha256sum vendor/sheetjs-ce-0.20.3.tgz` 比对 `ffb3006b…081390b` | 内层 tgz 已解包回环复核一致；暂存与校验副本 `_probe/release-20261125/audit/vendor-patch-stage/`、`vendor-patch-verify/` |
| 12 | `DSH桌面版-离线打包依赖-20261125.tar.gz`（+ `.sha256`；解包目录同名） | 外层 182,781,152 B；sha256 `5f345e33807b39eea25960f32169392b18db0710df14af7a2bd12c2685a351fb`（旁车自洽）；内层 12 件 / 184,264,443 B，`SHASUMS256.txt` 复核 0 mismatch | 桌面离线打包闭包，五组：A Win10 打包机运行时（Node v24.11.0 win-x64 + pnpm 9.15.9）、B Electron 33.4.11 win32-x64 运行时、C builder 工具集（7zip / nsis-3.0.4.1 / nsis-resources-3.4.1 / winCodeSign-2.6.0）、D builder npm 树（electron-builder 26.18.1 + lock + `electron-builder.yml`）、E 验收基线（win-unpacked 清单） | 内网 Win10 x64 打包机离线出 NSIS x64 安装包；**覆盖 ≠ 已验证**，须按 §3.9 / §4 SOP 在断网 Win10 复跑 | 外层哈希对旁车；解包后 `sha256sum -c SHASUMS256.txt`（PowerShell 逐件 `Get-FileHash` 比对）12 件全 OK；详见 §3.5 与 `prompts/内网研发/11-桌面版内网打包与验收提示词.md` | 闭包目录 `delivery\DSH桌面版-离线打包依赖-20261125\`（`清单.md` / `manifest.json` / `SHASUMS256.txt`）；定版产物基线 `_probe/release-20261125/dist-out\`、`win-unpacked-manifest.json` |
| 13 | **本地引擎运行时（`runtime\`，尚未入交付包）** | 解压 62,899 文件 / 664,054,591 B；归档 `dsh-0.2.1-rc.3.tar.gz` 148,496,012 B，sha256 `57e7af3f5c0218754157660f72d42ae90deb3f0815991092cd3c976b62c00093`；清单 `dsh-manifest.json` 13,312,028 B | 本机 Windows x64 便携 dsh 发行物（`@deepseek-ai/dsh@0.2.1-rc.3`）+ 启停脚本 + 桌面壳本地引擎段源码；**当前被 `.gitignore` 忽略，未打成 `delivery\` 归档** | 仅开发态 / 复跑使用；安装包内不含引擎本体（打包态强制禁用） | 逐文件 sha256 与来源 digest 见 `runtime\dsh-manifest.json`；运行时口径与校验命令见 `docs\local-engine-runtime.md` §1、§6；随包清单见 §3.10 | 本机磁盘 `runtime\`；证据 `_probe\local-engine-20261125\`（已忽略） |

### 1.1 镜像清单（7 个，逐件实测 `linux/arm64`）

| 镜像 tag | os / arch |
|---|---|
| `docker.io/library/node:24-alpine` | linux / arm64 |
| `docker.io/library/mongo:8.0.20` | linux / arm64 |
| `docker.io/minio/minio:RELEASE.2025-09-07T16-13-09Z` | linux / arm64 |
| `docker.io/getmeili/meilisearch:v1.35.1` | linux / arm64 |
| `docker.io/nginx:1.31.9-alpine` | linux / arm64 |
| `docker.io/pgvector/pgvector:0.8.0-pg15-trixie` | linux / arm64 |
| `registry.librechat.ai/librechat-ai/librechat-rag-api-dev-lite:latest` | linux / arm64 |

> 对齐提醒：minio 包内 tag 与部署引用 `dsh/minio:local` 不一致；rag-api 需 retag 内网 Harbor 或关闭 RAG，见 `docs/intranet-offline-deps.md` §5.1。

---

## 2. 表 2：离线开发够不够

判定口径：**够** = 现有包在断网条件下可完成该类开发动作并有命令/证据；**部分** = 安装闭包已离线验证，但构建/测试/特定依赖仍有缺口；**不够** = 现有包缺关键件，无法完成。

| 判定项 | 服务端开发（自研 workspace：shared / scheduler / engine-bridge / platform-core / desktop 壳） | 门户前端开发（LibreChat 二开） | 桌面开发（Electron 壳） |
|---|---|---|---|
| **总体判定** | **部分** | **部分** | **部分**（打包链已由闭包 #12 覆盖；断网 Win10 复跑与真机验收未验证） |
| 测试与构建工具链离线可用性（vitest / eslint / tsc / jest / turbo） | **部分**。ws 闭包内已含 `vitest 2.1.9`、`eslint 9.39.5`、`typescript 5.9.3`、`typescript-eslint 8.73.0`、`@eslint/js 9.39.5`、`@types/node 22.20.5`，离线复装 rc=0（`evidence/npm/install-offline.log` 第 10–18 行逐件列出）。**但断网环境下的 `pnpm -r build` / `vitest` 尚未实跑验证**；本次审计未在本机执行构建 | **部分**。门户闭包 lock 内含 `jest 30.2.0`、`eslint 9.39.x`、`turbo 2.10.5`、typescript 工具链；`npm ci --offline` rc=0（`lc-offline-final-D.log`）。**断网环境下的 `npm run build` / `jest` 尚未实跑**（`closure-lc/arch-report-librechat.txt` §4 取证边界：只到安装成功）；Playwright/Puppeteer 浏览器二进制未采，E2E 不可用 | **部分**。桌面打包链已由闭包 #12 带入：A 组 Node/pnpm、B 组 Electron 33.4.11、C 组 builder 工具集、D 组 electron-builder 26.18.1 全量 npm 树 + `electron-builder.yml`；但断网 Win10 上的 `tsc` 构建 / 出包尚未复跑，本机 Win11 产物只算部分证据（见 §3、§7） |
| 四库与 MCPHub 的离线件 | **部分**。源码包带 `scripts/sim/fourlib-sim.mjs`、`mcphub-sim.mjs`、`scheduler-sim.mjs` 进程内仿真替身（`audit-rdkit-list.txt`）；适配器与端点契约代码在源码内。真实四库（WeKnora / 准绳 / mnemon / mem0）与 MCPHub 是内网端点，按口径不在离线件范围；仿真不能替代真链路验证（IN-07 / IN-08） | 不适用（门户不直连四库） | 不适用 |
| PG / MinIO 真实例之外的测试替身 | **部分**。MinIO 真实例由镜像包 #1 提供；自研侧测试用进程内 fake + 仿真脚本；**无 PG 测试替身容器/库**；`mongodb-memory-server` 的 mongod 二进制未采（见下行）。`pgvector/pgvector:0.8.0-pg15-trixie` 镜像为 RAG 用途，未对审计 PG 行为做过本地验证 | **不够（DB 单测）**。门户 api 的 `*.database.spec.js` 依赖 mongodb-memory-server；npm 包在闭包内，但 postinstall 下载的 mongod 二进制未采集，相关单测离线跑不起来（`closure-lc/arch-report-librechat.txt` §6） | 不适用 |
| mongosh / psql / mc 等客户端 | **不够**。`delivery/` 内未发现 `mongosh`、`psql`、`mc`、`redis-cli`、`kubectl`、`helm` 二进制；按 `06-工具链/核对清单.txt` 假设内网节点预装，需在内网首件事核对；未预装则需另采 arm64 二进制 | 同左 | 不适用 |
| 商店 / OSS 依赖（file: 本地包、私有包） | **部分**。ws 闭包 lock 与源码对齐情况已核对；`vendor/code/`（@librechat/code，5 文件 35,103 B）已随源码包带入，与磁盘一致 | **部分（补丁包待内网解包）**：`api/package.json` 声明 `"xlsx": "file:../../../../vendor/sheetjs-ce-0.20.3.tgz"`，闭包 lock 含 3 条 `file:...sheetjs-ce-0.20.3.tgz` 引用；源码包 `vendor/` 原本只剩 `README.md`，已由增量补丁包 G5 补齐；内网须先解补丁包再 `npm ci`，未解前解析 file: 会 ENOENT | 不适用 |
| 系统级依赖（gcc / python 头文件 / 原生编译） | **部分**。两份闭包均 `--ignore-scripts`；arch-report 结论：未发现 node-gyp / cmake-js / prebuild-install 编译型安装脚本，原生模块走预编译 optional 包。未随包带 gcc / 头文件；python wheels 仅 aarch64 cp311 / cp39，麒麟若自带 3.7/3.8 需另补对应 wheels；**禁止在内网用源码编译 cryptography**（`docs/intranet-offline-deps.md` §3） | 同左；client 侧 vite/tsdown/rolldown/tailwind oxide/lightningcss 等均走预编译包（`closure-lc/README-内网安装.md` §4） | 不适用 |
| 运行时（Node / pnpm） | **够（linux）**。Node 24.11.0 linux-arm64 + linux-x64、pnpm 9.15.9 tgz 在 base 包 #4，MANIFEST 24/24 校验通过 | **够（linux）**，同上 | **已由闭包覆盖**：A 组带 `node-v24.11.0-win-x64.zip`（36,356,854 B）+ `pnpm-9.15.9.tgz`（4,311,450 B）；内网就位后判据 `node -v`=v24.11.0、`pnpm -v`=9.15.9，复跑前仍属未验证 |

### 2.1 两个必须执行的 lock 替换动作（离线安装前）

1. **自研 workspace**：闭包内 `pnpm-lock.yaml`（sha256 `1ad0ee09…f0058f0`）是失步后重生成版本；源码包内 lock（`aeb015d0…de487c3`）仍含 `packages/dsh-plugin-agent-memory: {}` 失步条目。内网安装时须用闭包内 lock 覆盖源码 lock，再 `pnpm install --offline --frozen-lockfile`。依据：`closure-ws/arch-report.txt` §6(a)、`evidence/npm/pnpm-lock.patch.diff`。
2. **门户**：用闭包内 `lock/package-lock.json`（重生成，3328 条目）覆盖源码 `package-lock.json`；原始 lock 留存于 `lock/package-lock.orig.json` 仅存证，不能直接 `npm ci`。依据：`closure-lc/arch-report-librechat.txt` §5、`evidence/npm/librechat/lc-lock-drift-ci.txt`（25 条 range 内 patch/minor 上浮）。

### 2.2 离线开发尚未验证的事项（不得写成"已具备"）

- 断网环境下自研 `pnpm -r build` / `vitest` / `eslint` 全量跑通：**未验证**（现有证据仅到离线安装 rc=0）。
- 断网环境下门户 `npm run build`（turbo + vite + tsdown/tsc）与 `jest` 全量跑通：**未验证**（同上；README §4 明确取证边界）。
- arm64 真机（鲲鹏 920 / 麒麟 V10）离线复装：本机与测试 VM 均非该机型，**未验证**，属内网 IN-01 验收项。

---

## 3. 表 3：离线打包桌面版够不够

**口径基线**：内网已有 Win10 x64 终端，可承担离线打包与验收；桌面打包闭包在联网机采集、校验哈希后带入内网。目标最低系统 **Windows 10 x64（1809+）**；默认 **per-user 安装（无需管理员）**，保留 per-machine 开关；首批不出 win32-arm64 包。

**总体结论：打包依赖已由桌面闭包 #12 覆盖；覆盖 ≠ 已验证。** 闭包五组 12 件已落盘并通过内层哈希复核；Win10 x64 打包机按 §4 SOP 断网复跑、干净机安装/启动/进门户/卸载验收通过后，才算内网可离线出包。

| # | 判定项 | 现有包状态（证据） | 判定 | 内网复跑判据（覆盖 ≠ 已验证） |
|---|---|---|---|---|
| 3.1 | Electron win32-x64 运行时 | **已由闭包 B 组覆盖**：`02-electron-runtime/electron-v33.4.11-win32-x64.zip`，115,028,145 B，sha256 `f64c8a5a81d9b420b636fdba13e180f49d69f2198e1d86a8b01f858b17a9483c`，与官方 checksums MATCH；旧两个 linux/arm64 闭包原本不含 Electron 二进制（`closure-ws/arch-report.txt` §6(b)） | 已由闭包覆盖（未真机验证） | 内网按 §3.9 第 4 步解包到 `electronDist` 目录（提示词 11 §2.4），`electron.exe` 在位且可 `-v` 输出版本；sha256 对 `SHASUMS256.txt` MATCH |
| 3.2 | electron-builder 依赖闭包（win32-x64 npm 树） | **已由闭包 D 组覆盖**：`04-builder-npm/builder-node_modules.tar.gz`（20,284,348 B，解包 7,042 文件 / 75,372,614 B）+ `package.json` + `package-lock.json`（276 顶层包）+ `electron-builder.yml`；`electron-builder@26.18.1`，win32-x64 预编译产物；旧闭包按 `os=linux / cpu=arm64` 过滤，原本命中为 0 | 已由闭包覆盖（未真机验证） | 内网直解 `builder-node_modules.tar.gz` 到 builder 目录，`node_modules\electron-builder\package.json` 在位；断网出包 rc=0，无 ENOTCACHED / 无出站请求 |
| 3.3 | NSIS / winCodeSign 等构建期资源 | **已由闭包 C 组覆盖**（legacy 工具集，builder 26.18.1 默认）：`7zip-win-x64.tar.gz` 491,982 B、`nsis-3.0.4.1.7z` 1,287,512 B、`nsis-resources-3.4.1.7z` 730,800 B、`winCodeSign-2.6.0.7z` 5,635,384 B；**版本口径：nsis-3.0.4.1 / nsis-resources-3.4.1 / winCodeSign-2.6.0，不是 nsis-3.0.4.9**；app-builder-bin 随 D 组 npm 树带入 | 已由闭包覆盖（未真机验证） | 四个归档按发布名摆入本地 file 镜像（§3.9 第 2 步，提示词 11 §2.2）；逐件 sha256 对 `SHASUMS256.txt` MATCH；离线出包时 builder 缓存命中，不从网络拉取 |
| 3.4 | win32-x64 Node / pnpm 打包机运行时 | **已由闭包 A 组覆盖**：`01-win10打包机运行时/node-v24.11.0-win-x64.zip` 36,356,854 B、`pnpm-9.15.9.tgz` 4,311,450 B；旧 base 包两份 Node 均为 linux xz，原本无 win-x64 件 | 已由闭包覆盖（未真机验证） | 内网解包后 `node -v` = v24.11.0、`pnpm -v` = 9.15.9；哈希对 `SHASUMS256.txt` MATCH |
| 3.5 | 桌面闭包交付件 | **已落盘**：外层 `delivery/DSH桌面版-离线打包依赖-20261125.tar.gz`，182,781,152 B，sha256 `5f345e33807b39eea25960f32169392b18db0710df14af7a2bd12c2685a351fb`（同名 `.sha256` 自洽）；解包目录 `delivery/DSH桌面版-离线打包依赖-20261125\`，**12 件 / 184,264,443 B**，五组：A `01-win10打包机运行时/`（Node win-x64 + pnpm）、B `02-electron-runtime/`（Electron zip）、C `03-builder-binaries/`（7zip / nsis / nsis-resources / winCodeSign）、D `04-builder-npm/`（builder-node_modules.tar.gz + package.json + package-lock.json + `electron-builder.yml`）、E `05-验收基线/`（`win-unpacked-manifest.json`）；内层 `SHASUMS256.txt` 复核 **0 mismatch**（12/12 OK）；`清单.md` / `manifest.json` 为派生对账件 | 已入交付（未真机验证） | 外层哈希对旁车 MATCH；`sha256sum -c SHASUMS256.txt` 12 件全 OK；与 §3.1–3.4 逐项勾稽一致；内网首次成功构建后按 §4.3 重新基线化 |
| 3.6 | 打包机形态与环境 | 新口径：内网已有 Win10 x64 终端。Node 24 x64 + pnpm 已随闭包 A 组带入，现场解包就位；剩余三类需确认/准备：① 环境准备（按 §4.1 摆离线缓存 / `ELECTRON_MIRROR` / `ELECTRON_BUILDER_BINARIES_MIRROR` / `ELECTRON_BUILDER_CACHE` 本地目录）；② 版本确认（x64、Win10 1809+；若有 Win7 终端须单独标注不可用）；③ 权限确认（默认 per-user 不需管理员；per-machine 需管理员） | 部分（机器存在，闭包已带入；现场环境布置与复跑未验证） | §4 SOP 在断网 Win10 上复跑通过；版本/权限两项有书面确认记录 |
| 3.7 | 桌面壳源码与打包配置 | 壳源码已接等待页/健康探测/子进程托管（`packages/desktop/src/` 17 个源文件，32 用例绿，见 `docs/desktop-shell.md` §6 当前本地状态）；打包配置 `electron-builder.yml` 与 builder npm 树在闭包 D 组（独立 builder 目录，不进 monorepo pnpm-lock）；源码侧 `package.json` 脚本仅 `lint / test / build(tsc) / start`，打包由独立 builder 目录调 electron-builder（提示词 11 §2.3 / §3） | 部分（壳在；builder 配置/工具链已随闭包带入，离线出包未复跑） | 内网按提示词 11 §2.3 就位 builder 目录，`--projectDir` 指向 `packages/desktop`；离线出包 rc=0，产物含 setup.exe + win-unpacked + blockmap |
| 3.8 | 代码签名 | 无签名材料；无证书 | 不够（不阻断测试包） | 第一版测试包可无签名但须标注"测试版"；正式分发另备证书（内网自签或企业 CA），SmartScreen 提示有记录 |

### 3.10 本地引擎运行时闭包（20261125 增补；尚未入交付包）

> 口径：本机 Windows x64 以便携 Node 拉起从引擎镜像抽出的 dsh，经 engine-bridge → platform-core 门面形成回环本地栈。完整运行时文档、env 契约、失败对照与回收策略见 `docs\local-engine-runtime.md`；本节只列离线闭包应随包走的文件、体积口径与仍缺项。**本次不重建安装包**，也未把 `runtime\` 打成独立离线归档入 `delivery\`。

#### 3.10.1 必须随包走的文件清单（按目录）

**A. 运行时本体（`runtime\`；当前被 `.gitignore:45` 忽略，入库 / 入包前须显式携带）**

| 路径（仓库相对） | 文件数 / 体积 | 口径 |
|---|---|---|
| `runtime\dsh\` | 62,899 文件 / 664,054,591 B（解压实测） | 镜像 `192.168.66.10:30002/myapps/deepseek-harness:devtools-min-0.2.1-rc.3`（digest `sha256:1a884554…2b8b2f32`）抽出的 `@deepseek-ai/dsh@0.2.1-rc.3`；入口 `lib\bin.js`；逐文件 size/sha256 在清单内 |
| `runtime\dsh-0.2.1-rc.3.tar.gz` | 148,496,012 B；sha256 `57e7af3f5c0218754157660f72d42ae90deb3f0815991092cd3c976b62c00093` | 归档副本；旁车 `runtime\dsh-0.2.1-rc.3.tar.gz.sha256`（88 B） |
| `runtime\dsh-manifest.json` | 13,312,028 B | 来源 tag/digest、抽取时间、9 项排除清单、4 个 win32 替换分包、逐文件哈希 |
| `runtime\README.md` | 3,633 B | 调用形态、argv、env 与复核命令 |
| `runtime\.dsh-home\` | 运行态 19 文件 / 130,004 B | **不随包**；目标机首跑自建（DSH_HOME 覆盖目录） |
| `runtime\.tmp\` | 运行态 6 文件 / 791,988 B | **不随包**；隔离 TEMP，首跑自建 |

**B. 被跟踪启停脚本（`scripts\local-engine\`，已入库，随源码包 #6 走）**

| 文件 | 体积 | 作用 |
|---|---|---|
| `scripts\local-engine\common.ps1` | 4,429 B | 路径 / 端口（8101/3111）/ 占位令牌 / 共享函数定义 |
| `scripts\local-engine\start.ps1` | 5,274 B | 前置校验 → 拉起 bridge 8101 → healthz 就绪 → 拉起 platform-core 3111 → healthz 就绪 |
| `scripts\local-engine\stop.ps1` | 2,834 B | PID 树 `taskkill /T /F` + 孤儿 dsh 兜底 + 端口释放核验 |
| `scripts\local-engine\README.md` | 3,130 B | 前置条件、复跑命令、端口与配置口径 |
| 合计 | 15,667 B | — |

**C. 桌面壳新增 / 改动源码（`packages\desktop`，被跟踪）**

| 文件 | 体积 | 性质 |
|---|---|---|
| `src\local-engine-env.ts` | 7,149 B | 新增：本地栈路径解析与 env 集中组装（纯逻辑，可单测） |
| `src\local-engine-manager.ts` | 14,117 B | 新增：整栈拉起 / 健康等待 / 外部实例判定 / PID 身份校验 / 按树回收 |
| `src\local-engine-env.test.ts` | 6,981 B | 新增单测 |
| `src\local-engine-manager.test.ts` | 3,868 B | 新增单测 |
| `src\config.ts` | （改动） | 新增 `LocalEngineConfig` 段与打包态强制禁用分支 |
| `src\main.ts` | （改动） | 启动分支接入、自管 PID 汇总、停止 / 退出 / 崩溃 / 自检四条回收路径 |
| `src\dist-check.ts` | （改动） | 产物门禁 +2 模块（本地引擎 env / manager） |
| `config\desktop.default.env` | （改动） | 本地引擎段默认值（`enabled=false`，端口 8102/3112） |
| `scripts\desktop\start-shell.ps1` | （改动） | dist 门禁 +2 模块 |

**D. 编译产物（`dist\`，不入库；内网离线构建产出，不随源码包携带）**

| 文件 | 体积 |
|---|---|
| `dist\local-engine-env.js` | 5,762 B |
| `dist\local-engine-env.js.map` | 4,430 B |
| `dist\local-engine-env.d.ts` | 3,066 B |
| `dist\local-engine-env.d.ts.map` | 1,204 B |
| `dist\local-engine-manager.js` | 13,876 B |
| `dist\local-engine-manager.js.map` | 11,209 B |
| `dist\local-engine-manager.d.ts` | 3,300 B |
| `dist\local-engine-manager.d.ts.map` | 1,207 B |
| 合计 | 44,054 B |

**E. 桥契约改动（随源码包 #6 走）**

- `packages\engine-bridge\src\config.ts`：`DSH_BIN` 单元素原样（缺省 `dsh`）、`DSH_BIN_ARGS` 引号感知 argv（非法形态直接抛错）；runner 顺序为「可执行 → 固定前缀 → 运行时参数」。

**F. 便携 Node（运行时依赖）**

- `node-v24.11.0-win-x64`：解压 2,183 文件 / 103,257,956 B；打包机 Node 已由桌面闭包 #12 A 组 zip（36,356,854 B）覆盖。若离线复跑形态脱离打包机目录，需复用同一 zip 或另行携带便携 Node；镜像内 Node 为 v24.22.1，本机便携为 v24.11.0。

#### 3.10.2 仍缺 / 未达成（单列，不含糊表述）

| # | 缺口 | 现状 | 后续口径 |
|---|---|---|---|
| L1 | 安装包内引擎本体 | 打包态 `app.isPackaged=true` 强制本地段 `enabled=false`，桥 / 门面入口与运行时根置空；安装包不含 `runtime\dsh`、便携运行时与仓库工作区 | 是否把引擎本体随安装包分发属形态决策，本批不做；`runtime\` 独立离线归档亦未生成 |
| L2 | runtime 独立离线归档 | `runtime\` 被 `.gitignore:45` 忽略，`delivery\` 内无对应 tar/zip；清单与归档旁车只在本机磁盘 | 若内网验收需要本机本地模式，须先把 §3.10.1 A 组打成归档并补 sha256 旁车 |
| L3 | NSIS 出包资源 | **不缺**：7zip / nsis-3.0.4.1 / nsis-resources-3.4.1 / winCodeSign-2.6.0 已由闭包 #12 C 组覆盖 | 不要把 NSIS 列入本地引擎缺口；缺口在引擎本体分发，不在打包工具集 |
| L4 | ARM64 桌面包 / 引擎交付 | 本批只出 Windows x64；引擎运行时为 win32-x64 抽取物（ELF=0，PE=18）；win32-arm64 属后续可选增量 | 鲲鹏 920 / 麒麟 V10 服务端走 linux-arm64 镜像 #1，与桌面 x64 线分开 |
| L5 | 平台归属端点分叉 | `/v1/sessions/mine`、`/v1/conversations/:cid/session` 仅在 `D:\DoubaoRepo\wt-ui\packages\platform-core` 构建；主仓 `packages\platform-core` 旧快照缺这两条，门户归属回查会落空 | 主仓快照补齐前，门户下载通路只能配 wt-ui 构建；分叉未并回 |
| L6 | 断网对照 | 当前非管理员，未加临时出站阻断规则；零出站结论为两侧连接采样 + 配置证据 | 真断网实验列内网验收项 |
| L7 | 强杀残留 | 任务管理器强杀壳主进程时异步 `taskkill /T` 来不及，dsh 孙进程可能残留 | 风险未消除；回收边界见运行时文档 §7.2 |
| L8 | 门户前端新一轮对话 | 取证门户下载读取既有 archive-store 产物，未经门户前端发起新一轮引擎对话；`conversationId` 映射通路未验证 | 端到端「门户聊天 → 引擎产出 → 门户下载」同一会话闭环待补验 |

> **本次不重建安装包**：本节清单只描述离线闭包应携带的文件与体积口径；本批不跑 electron-builder、不产出 setup.exe、不更新 `05-验收基线` 清单；L1/L2 的归档与入包动作待形态决策后另立任务。

### 3.9 补齐后"够"的验证命令（在断网 Win10 x64 上执行；与提示词 11 §2/§3 对齐）

```powershell
# 0) 前置：$WORK 现场指向纯 ASCII、可写本地目录（不写死开发机盘符/绝对路径）；
#    闭包解到 $DEPS，源码解到 $REPO
$WORK   = ".\work"
$DEPS   = "$WORK\closure"
$REPO   = "$WORK\repo"
$BCACHE = "$WORK\eb-cache"
$NCACHE = "$WORK\.npm-cache"
$MIR_E  = "$WORK\mirror\electron"
$MIR_B  = "$WORK\mirror\bin"
$EDIST  = "$WORK\electron-dist"
$EB_OUTPUT_DIR = "$WORK\dist-out"

# 1) 装打包机 Node 24.11.0 + pnpm 9.15.9（A 组，离线）
tar -xf "$DEPS\01-win10打包机运行时\node-v24.11.0-win-x64.zip" -C $WORK
$env:Path = "$WORK\node-v24.11.0-win-x64;$env:Path"
node -v    # v24.11.0
npm i -g "$DEPS\01-win10打包机运行时\pnpm-9.15.9.tgz" --offline --cache "$NCACHE"
pnpm -v    # 9.15.9

# 2) 摆离线 file 镜像：Electron 运行时（B 组）+ builder 工具集（C 组），按发布名子目录
New-Item -ItemType Directory -Force "$MIR_E\v33.4.11",
  "$MIR_B\7zip@1.0.0", "$MIR_B\nsis-3.0.4.1",
  "$MIR_B\nsis-resources-3.4.1", "$MIR_B\winCodeSign-2.6.0" | Out-Null
Copy-Item "$DEPS\02-electron-runtime\electron-v33.4.11-win32-x64.zip" "$MIR_E\v33.4.11\"
Copy-Item "$DEPS\03-builder-binaries\7zip-win-x64.tar.gz"      "$MIR_B\7zip@1.0.0\"
Copy-Item "$DEPS\03-builder-binaries\nsis-3.0.4.1.7z"          "$MIR_B\nsis-3.0.4.1\"
Copy-Item "$DEPS\03-builder-binaries\nsis-resources-3.4.1.7z"  "$MIR_B\nsis-resources-3.4.1\"
Copy-Item "$DEPS\03-builder-binaries\winCodeSign-2.6.0.7z"     "$MIR_B\winCodeSign-2.6.0\"

# 3) builder 工具目录就位（D 组，直解 node_modules，不跑联网 install）
$BUILDER = "$REPO\_probe\release-20261125\builder"
Copy-Item "$DEPS\04-builder-npm\package.json" "$DEPS\04-builder-npm\package-lock.json" "$DEPS\04-builder-npm\electron-builder.yml" "$BUILDER\"
tar -xzf "$DEPS\04-builder-npm\builder-node_modules.tar.gz" -C "$BUILDER"
Test-Path "$BUILDER\node_modules\electron-builder\package.json"

# 4) 解 Electron 运行时供 electronDist 复用（B 组）；yml 的 electronDist 指向该解包目录
New-Item -ItemType Directory -Force $EDIST | Out-Null
tar -xf "$DEPS\02-electron-runtime\electron-v33.4.11-win32-x64.zip" -C $EDIST
Get-ChildItem -Recurse -Filter electron.exe $EDIST

# 5) 离线开关与输出目录：输出目录由 EB_OUTPUT_DIR 指定，yml 内不写死盘符
$env:EB_OUTPUT_DIR = "$EB_OUTPUT_DIR"
$env:ELECTRON_BUILDER_CACHE           = $BCACHE
$env:ELECTRON_MIRROR                  = "file:///$($MIR_E -replace '\\','/')/"
$env:ELECTRON_BUILDER_BINARIES_MIRROR = "file:///$($MIR_B -replace '\\','/')/"
$env:npm_config_cache    = $NCACHE
$env:npm_config_offline   = "true"

# 6) 桌面壳 tsc 构建后离线出包；builder 配置取自 D 组 electron-builder.yml
Set-Location "$REPO\packages\desktop"
node "$REPO\node_modules\typescript\bin\tsc" -p tsconfig.build.json
Set-Location $BUILDER
.\node_modules\.bin\electron-builder.cmd `
  --projectDir "$REPO\packages\desktop" `
  --config "$BUILDER\electron-builder.yml" `
  --config.directories.output="$env:EB_OUTPUT_DIR" `
  --win nsis --x64

# 7) 等价性比对（见 §4.3）：app.asar sha256 + win-unpacked 文件清单
```

> 本次审计**未在断网 Win10 执行**上述打包命令；命令与 `prompts/内网研发/11-桌面版内网打包与验收提示词.md` §2/§3 对齐，首次在内网实跑结果以记录为准。

---

## 4. 离线打包 SOP 可复现性

### 4.1 断网 Win10 打包机目录布局

```text
$WORK\                             # 现场纯 ASCII 可写目录（不写死开发机盘符/绝对路径）
├── node-v24.11.0-win-x64\         # A 组 Node 解包目录（打包机用，不进安装包）
├── closure\                       # 闭包解包目录（01–05 五组，对应 §3.5）
│   ├── 01-win10打包机运行时\      # Node win-x64 zip + pnpm tgz
│   ├── 02-electron-runtime\       # Electron v33.4.11 win32-x64 zip
│   ├── 03-builder-binaries\       # 7zip / nsis-3.0.4.1 / nsis-resources-3.4.1 / winCodeSign-2.6.0
│   ├── 04-builder-npm\            # builder-node_modules.tar.gz + lock + electron-builder.yml
│   └── 05-验收基线\               # win-unpacked-manifest.json 对账基线
├── repo\                          # 源码包解出副本（含 packages/desktop 与构建产物 dist/）
├── electron-dist\                 # B 组 Electron zip 解包目录（electronDist 复用）
├── mirror\electron\v33.4.11\      # ELECTRON_MIRROR 本地 file 目录
├── mirror\bin\<releaseName>\       # ELECTRON_BUILDER_BINARIES_MIRROR 本地 file 目录
├── eb-cache\                      # %ELECTRON_BUILDER_CACHE%
├── .npm-cache\                    # npm 本地缓存（离线不写入）
└── dist-out\                      # EB_OUTPUT_DIR 安装包输出目录
```

环境变量（打包前在 PowerShell 会话内设置；取值相对 `$WORK` 派生，配置内不写死盘符）：

| 变量 | 取值 | 作用 |
|---|---|---|
| `npm_config_offline` | `true` | npm/pnpm 只读写本地缓存，不发起 registry 请求 |
| `npm_config_cache` | `$NCACHE`（`.npm-cache`） | npm 离线缓存目录 |
| `ELECTRON_MIRROR` | `file:///$MIR_E/`（`mirror\electron`） | Electron zip 本地源，替代公网 electron 镜像 |
| `ELECTRON_BUILDER_BINARIES_MIRROR` | `file:///$MIR_B/`（`mirror\bin`） | builder 工具集本地 file 镜像（7zip / nsis / nsis-resources / winCodeSign） |
| `ELECTRON_BUILDER_CACHE` | `$BCACHE`（`eb-cache`） | builder 外部 bundle 本地缓存 |
| `EB_OUTPUT_DIR` | `$EB_OUTPUT_DIR`（`dist-out`） | 安装包输出目录；yml `directories.output` 默认相对 `dist-out`，现场以此变量 / CLI 覆盖，配置内不含本机绝对路径 |
| `electronDist`（yml 覆盖项） | `$EDIST`（`electron-dist`）解包目录 | 复用离线解压的 Electron 运行时，不再 postinstall 下载 |

### 4.2 离线复跑步骤

1. 断网：拔网线 / 禁无线 / 防火墙出站拒绝；先清空本机旧的 `npm-cache` / `pnpm-store` / `builder-cache`，再解入本次闭包，不保留历史缓存（避免"复用旧缓存"假通过）。
2. 按 §3.9 命令序列：装 Node/pnpm → 摆离线 file 镜像 → 直解 builder `node_modules`（不跑联网 install）→ tsc 构建 → `electron-builder --win nsis --x64`（输出目录由 `EB_OUTPUT_DIR` 指定）。
3. 日志留存：安装与打包全程 stdout/stderr 落盘，检查无 `https?://` 出站请求、无 ENOTCACHED / 404 / 超时。

### 4.3 等价判定口径（两次出包比对）

安装包整体 exe/nsis 的 sha256 **会因时间戳、构建序号、签名而不同**，不能用整包哈希判定等价。等价性按下列两项比对：

1. **`app.asar` sha256**：两次产物 `resources\app.asar` 哈希一致（应用代码与依赖未漂移）。
2. **`win-unpacked` 文件清单**：相对路径 + 文件大小 + sha256 三列逐项一致；允许差异仅限 Electron 运行时版本锁定项与签名占位文件。

```powershell
# win-unpacked 清单生成（两次产物各跑一次，diff 两份清单）
Get-ChildItem "win-unpacked" -Recurse -File | ForEach-Object {
  $h = (Get-FileHash $_.FullName -Algorithm SHA256).Hash.ToLower()
  "{0}  {1}  {2}" -f $_.FullName.Replace($PWD.Path,''), $_.Length, $h
} | Sort-Object | Out-File manifest.txt
```

### 4.4 真离线验证方案与未验证标注

- **可在本机先做的部分验证**：本机 Windows 11 不真断网，可通过清空缓存目录 + `npm_config_offline=true` 模拟缓存缺失场景；结果只算**部分证据**。
- **必须内网真机完成的验证**：Win10 x64（1809+）断网机复跑 §4.2；干净用户目录（或干净机器）装包 → 等待页 → 门户登录 → 一轮会话；关窗后无残留进程/端口（3080/3100/3110）。本报告涉及桌面出包的所有结论，在该真机验收完成前均属"未验证"。

---

## 5. 安装包口径（per-user / per-machine / 目标系统）

| 口径项 | 默认值 | 说明 |
|---|---|---|
| 安装范围 | **per-user（默认，无需管理员）** | 安装到 `%LocalAppData%\Programs\<应用名>`；注册表卸载项写 `HKCU`；仅当前用户可见；升级时在同一目录覆盖安装；卸载残留仅限当前用户目录与 HKCU 项 |
| 可选开关 | **per-machine（需管理员）** | 安装到 `Program Files`；注册表写 `HKLM`；所有用户可用；安装/卸载/升级需提权；卸载残留涉及机器级目录与 HKLM 项，清理规则需单列 |
| 目标最低系统 | **Windows 10 x64（1809+）** | 首批只出 x64；**Win7 不在支持范围**，若现场有 Win7 终端须单独标注不可用；win32-arm64 列入后续可选增量，不在本批 |
| 签名 | 测试包无 Authenticode 签名，须标注"测试版"；正式分发另备证书 | 无签名包首次安装可能触发 SmartScreen 拦截，验收记录中留痕 |
| 包内裁剪 | 不含 Node/pnpm、`.ts` 源码、`*.test.ts`、`*.map`、vitest/eslint/typescript 等 dev 产物 | 验收时扫描 `app.asar` 与安装目录（`docs/intranet-only-blockers.md` IN-20 第 4 步） |
| 形态切换归属 | **壳内不实现**本地/云主机（含局域网远程）切换；归属 LibreChat 会话层（另一团队后续新增 `/api/dsh/runtime*` 路由与两个 custom endpoint）。壳无引导页、无「运行形态」菜单、不写形态持久化文件，本版安装包不含形态切换界面 | 验收核对：包内无形态切换界面；壳只整页承载门户，不解析、不硬编码门户内 runtime 路由 |
| 部署期配置键（非用户可切形态） | `DSH_DESKTOP_PORTAL_URL`（兜底 `http://127.0.0.1:3080`）、`DSH_DESKTOP_CORE_URL`（兜底 `http://127.0.0.1:3100`）、`DSH_DESKTOP_AUTO_START_CORE`（打包态强制 `false`） | 解析优先级：包内 `config/desktop.default.env` → 用户目录 `desktop.local.env`（未跟踪、不入库）→ 进程环境变量（最高）；壳不写配置文件，人工覆盖文件名固定为 `desktop.local.env` |
| 门户地址与多 endpoint | 安装包**不写死**门户 `.env` / `librechat.yaml` 里的地址；**不假设只有一个 DSH endpoint**；包内门户地址默认只回环，且必须可被部署/用户覆盖；解包树与默认配置不得出现写死的远端 IP/域名 | 多 endpoint 由 LibreChat 侧配置，与本壳无关；验收逐项核对提示词 11 §1.4 / §6 第 6 条 |
| 定版产物基线（本机 Win11，仅部分证据） | `DSH 工作台-0.1.0-x64-setup.exe` 87,367,738 B，sha256 `a8560384855c3052c55e4e83f28544ee1c33ab74b60c6a37cd5b36a7a81c8914`；`resources\app.asar` 63,780 B，sha256 `cd9ab9fdca82219461bbca50fb273b73ce5a69a0ef7a25f2fa23f9ac5f221b05`；`win-unpacked` 74 文件 / 281,128,901 B | asar 内 `package.json`：`productName: "DSH 工作台"`、`name: "@dsh/desktop"`、`main: "dist/main.js"`，无 `devDependencies`/`dependencies` 键；基线清单 `05-验收基线/win-unpacked-manifest.json`；内网首次成功构建后按 §4.3 重新基线化 |
| NSIS 提权助手 | 默认 per-user：`packElevateHelper: false`，不打包 `elevate.exe`；改 per-machine 必须把该开关改回 `true`（`perMachine=true` 时会被强制忽略，助手自动纳入） | 见提示词 11 §4；per-user + 本开关下需提权的自动更新不可用 |

---

## 6. 补齐清单（缺口 → 采什么 / 多大 / 从哪采 / 放哪 / 怎么验）

> 大小标注：实测 = 有命令或文件复核；估算 = 未实测，以闭包实装后复算为准。国内镜像源仅作联网采集期使用，内网不可达。

| # | 缺口 | 采什么 | 大小（量级） | 采集来源（联网期） | 内网放置路径 | 验证方式 |
|---|---|---|---|---|---|---|
| G1 | Electron win32-x64 运行时（**已由桌面闭包 B 组覆盖，20261125**） | `electron-v33.4.11-win32-x64.zip` | 115,028,145 B（实测）；sha256 `f64c8a5a81d9b420b636fdba13e180f49d69f2198e1d86a8b01f858b17a9483c` | 闭包 `02-electron-runtime/`；官方 npmmirror 同名件，checksums MATCH | 内网解到 `$EDIST`（electronDist 复用目录） | `Get-FileHash` 对 `SHASUMS256.txt` MATCH；解包后 `electron.exe` 在位可 `-v` 输出版本 |
| G2 | electron-builder 26.18.1 闭包（win32-x64 npm 树）（**已由桌面闭包 D 组覆盖，20261125**） | `builder-node_modules.tar.gz` + `package.json` + `package-lock.json` + `electron-builder.yml` | 归档 20,284,348 B；解包 7,042 文件 / 75,372,614 B；electron-builder 26.18.1，lock 276 顶层包 | 闭包 `04-builder-npm/`；仅可在联网 Win x64 用同一 lock 复现，内网直解归档 | builder 目录（提示词 11 §2.3） | 直解后 `node_modules\electron-builder\package.json` 在位；断网出包 rc=0，无 ENOTCACHED / 无出站请求 |
| G3 | NSIS / winCodeSign 等构建期资源（**已由桌面闭包 C 组覆盖，20261125**） | `7zip-win-x64.tar.gz`、`nsis-3.0.4.1.7z`、`nsis-resources-3.4.1.7z`、`winCodeSign-2.6.0.7z`（legacy 工具集；**版本为 nsis-3.0.4.1 / nsis-resources-3.4.1 / winCodeSign-2.6.0，不是 nsis-3.0.4.9**） | 491,982 / 1,287,512 / 730,800 / 5,635,384 B（实测） | 闭包 `03-builder-binaries/`；builder 26.18.1 硬编码校验和一致；app-builder-bin 随 D 组 npm 树带入 | 本地 file 镜像 `$MIR_B\<releaseName>\`（提示词 11 §2.2） | 逐件 sha256 对 `SHASUMS256.txt` MATCH；离线出包缓存命中，不触发下载 |
| G4 | win-x64 Node 24 + pnpm（**已由桌面闭包 A 组覆盖，20261125**） | `node-v24.11.0-win-x64.zip`、`pnpm-9.15.9.tgz` | 36,356,854 B / 4,311,450 B（实测） | 闭包 `01-win10打包机运行时/`；Node 官方 SHASUMS256 MATCH，pnpm 跨平台 tgz | 打包机 `$WORK` 解包目录 | `node -v`=v24.11.0、`pnpm -v`=9.15.9；哈希对 `SHASUMS256.txt` MATCH |
| G5 | 门户 vendor file: 依赖 tgz（**已出增量补丁包**） | 补丁包 `DSH-项目源码补丁-vendor-sheetjs-20261125.tar.gz`：内含 `vendor/sheetjs-ce-0.20.3.tgz`（2,409,498 B）+ `README.txt` | 补丁包 2,397,724 B，sha256 `9f2b60bdea39c7da26a2338153fe6e01a7d2e5de207aa4649cad2dc8e28c4284`；内层 tgz sha256 `ffb3006bbd43e014d9b023c11e47047ec3683e55eb91802ce0611c829081390b`，sha512 integrity 与闭包 lock 记录一致 | 源码树既有件；补丁包已落 `delivery/`，未重打原源码包、未覆盖任何现有交付件 | 内网解到源码根目录：`vendor/sheetjs-ce-0.20.3.tgz`（门户 `api/package.json` 引用路径） | ① `sha256sum DSH-项目源码补丁-vendor-sheetjs-20261125.tar.gz` 对同名 `.sha256` 旁车；② `tar -xzf DSH-项目源码补丁-vendor-sheetjs-20261125.tar.gz`；③ `sha256sum vendor/sheetjs-ce-0.20.3.tgz` 须为 `ffb3006bbd43e014d9b023c11e47047ec3683e55eb91802ce0611c829081390b`；④ `npm ci --offline` 解析 file: 依赖无 ENOENT |
| G6 | （待核对）`xlsx-0.20.3.tgz` | 旧版 xlsx 备用包，1,589,230 B；当前闭包 lock 未引用 | 1.59 MiB（实测磁盘件） | 源码树既有 | 同上 `vendor/` | 先在 lock / package.json 核对是否仍被引用；不引用则不随包，引用则入包并哈希对账 |
| G7 | 门户 DB 测试 mongod 二进制 | mongodb-memory-server 11.3.0 对应 mongod（linux arm64） | 未实测（按 mongod 二进制量级另行复算） | MongoDB 官方下载 / npmmirror 对应镜像 | `delivery\离线依赖-20261124\09-test-runtime\mongodb-memory-server\` | 断网执行依赖该二进制的 `*.database.spec.js` 通过；不编译、不现场下载 |
| G8 | （按需）浏览器测试二进制 | Playwright 1.62.1 / Puppeteer 25.16.0 对应 Chromium（linux arm64） | 未实测；仅当内网要跑 E2E 才采 | `https://npmmirror.com/mirrors/playwright/` / puppeteer 镜像 | `delivery\离线依赖-20261124\09-test-runtime\browser\` | 断网 `playwright test` 可起浏览器；不跑 E2E 则本项不阻塞交付 |
| G9 | 4 个前端 runtime tgz 归档口径确认 | framer-motion 12.40.0 / mermaid 11.17.2 / @mermaid-js/parser 1.2.1 / motion-dom 12.40.0 | 合计 22,017,436 B（21.00 MiB，实测 4 文件） | 已在磁盘 `07-runtime/`；版本与门户闭包 lock 一致；确认是冗余副本（可剔出交付）还是需随包归档 | `离线依赖-20261124\07-runtime\`（随包归档或标注冗余） | 与闭包 lock 版本逐件比对；入包后 MANIFEST 补 sha256；冗余则在清单中注明不随包 |
| G10 | （按需）DB/运维客户端 | mongosh、psql、mc（MinIO）、redis-cli、kubectl/helm 的 arm64 二进制 | 未实测 | 各官方 release / npmmirror 镜像 | `delivery\离线依赖-arm64-20261124\06-工具链\` | 内网首件事核对预装情况；未预装则入包，`--version` 可执行 |
| G11 | （按需）低版本 python wheels | 麒麟若为 3.7/3.8，补对应 abi3 wheels（paramiko 链） | 未实测 | 联网机 `pip download --python-version 37/38 --platform manylinux2014_aarch64` | `08-python/aarch64/cp37|cp38/` | `pip install --no-index --find-links` 离线装入；不源码编译 cryptography |
| G12 | 7z 分卷补齐或废弃 | `DSH交付材料-20261124.7z.003/004/005`（若材料仍需交付） | 未实测 | 按原打包机补卷 | `delivery/` | 五卷齐全后 `7z x` 解压成功；否则在清单中标注该归档废弃 |

### 6.1 真离线验证方案（至少一种）

- **方案 A（推荐，内网 Win10 打包机）**：机器断网（拔网线 + 禁无线）→ 先清空本机旧的 npm/pnpm/builder 缓存目录，再解入本次闭包 → 按 §3.9 复跑安装与出包 → 留存日志与 §4.3 等价清单。
- **方案 B（linux arm64 开发机）**：断网或出口代理指向无效地址（参照 `evidence/npm/librechat/lc-offline-final-E-deadproxy.log` 的 deadproxy 做法）→ `pnpm install --offline --frozen-lockfile` / `npm ci --offline` rc=0 → 再跑 `build` / `test`，日志落盘。
- 本机（Win11，在线）无法真断网的项目，本报告一律标 **未验证**；内网按上述方案验收后回填结果。

---

## 7. 未验证项与证据边界（汇总）

| 项 | 状态 | 说明 |
|---|---|---|
| 两个闭包离线安装（linux arm64 依赖树解析） | VM 已验证 rc=0；arm64 真机未验证 | 证据为 x86_64 Debian 13 VM 上的 `--offline` 复装日志；真机复装属内网 IN-01 |
| 断网 `build` / `test` | **未验证** | 两份闭包 README 均明确取证边界只到安装成功；本机未跑构建 |
| 桌面打包（Electron zip / builder / NSIS 出包） | 闭包已入交付；**内网 Win10 复跑未验证** | 本机 Win11 已出定版安装包（部分证据，基线见 §5）；断网 Win10 按 §3.9 复跑、干净机安装/启动/进门户/卸载验收属内网清单 |
| 本机 Win11 packaged 归档模式启动 | **未验证（环境性阻断）** | 本机 packaged 归档模式启动仍崩 `0xC0000005`（访问冲突；提示词 11 §7 对照：运行时路径含非 ASCII 或缺运行时文件）；安装/启动/进门户/卸载残留全部列内网 Win10 真机验收 |
| 本地引擎运行时入离线包 | **未入包** | `runtime\`（dsh 62,899 文件 / 664,054,591 B + 归档 148,496,012 B + 清单）当前被 gitignore 忽略，未打成 `delivery\` 归档；清单见 §3.10.1；安装包内不含引擎本体 |
| 本地引擎断网复跑 | **未验证** | 本机栈对话 / 产物三方一致 / 零出站采样已留证（`docs\local-engine-runtime.md` §9），但未做防火墙断网对照（非管理员）；断网 + 无 VM + 本地模式对话并下载产物的内网验收口径见提示词 11 本地引擎节 |
| 门户下载同会话闭环 | **未验证** | 门户取证读取既有 archive-store 产物，未触发新一轮引擎对话；平台归属端点依赖 wt-ui 构建（分叉 §3.10.2 L5） |
| 7z 交付材料 | **未验证** | 分卷不齐（仅 001/002），无法解压 |
| G5 补丁包离线安装解析 | **未验证** | 补丁包内层 tgz 哈希已回环复核一致；但断网 `npm ci --offline` 解析该 file: 依赖未在本机执行，属内网验收项 |
| 本机 Win11 结论效力 | 部分证据 | Win10 x64 真机安装/打包/验收属内网清单 |
| 内网端点（四库 / MCPHub / Harbor / 模型端点） | 不在本次离线包范围 | 按 IN-07/IN-08/IN-13 内网验收 |

## 8. 附：本次对 `docs/intranet-only-blockers.md` 的增量改动（前后对照）

> 改动原则：仅增量改写旧口径"内网出不了 Windows 安装包 / 内网本身不出打包链"，未整体重写文件。
>
> **历史对照，已作废**：本节下列"改前"原文仅留存修订痕迹，旧口径已作废，不得作为现行判定依据；现行口径以 §3 / §5 / §6 为准。

**改动 1（§1 条件第 6 条）**

- 改前：
  > 6. **交付物形态**：桌面安装包闭包采集、干净机安装实测、代码签名、卸载残留清理，只能在打包机与目标 Windows 环境完成。
- 改后：
  > 6. **交付物形态**：桌面安装包闭包采集在联网机完成；安装包构建与验收在内网已有 Win10 x64 终端上按 SOP 配置后离线完成；代码签名、卸载残留清理在目标 Windows 环境实测。

**改动 2（总表 IN-20 行）**

- 改前：
  > | IN-20 | N-6 | P2 | 桌面安装包打包闭包采集（Electron win32-x64、builder 闭包、NSIS/winCodeSign）与干净机实测 | 桌面开发 / 打包 | 干净 Windows 双击安装包 → 等待页 → 门户登录 → 一轮会话；包内无 Node/pnpm/测试文件 |
- 改后：
  > | IN-20 | N-6 | P2 | 桌面安装包打包闭包采集（Electron win32-x64、builder 闭包、NSIS/winCodeSign）；内网 Win10 x64 机离线打包与干净机实测 | 桌面开发 / 打包 | 内网 Win10 x64（1809+）双击安装包 → 等待页 → 门户登录 → 一轮会话；包内无 Node/pnpm/测试文件 |

**改动 3（IN-20 章节"为什么必须内网/打包机"与 SOP 代码块）**

- 改前：
  > **为什么必须内网/打包机**
  >
  > - Electron win32-x64 运行时、electron-builder v26 闭包、NSIS/winCodeSign 外部 bundle 必须在可联网打包机采集并校验哈希；物理隔离内网本身不出打包链。
  > - 安装包能否在干净 Windows（无 Node/pnpm/源码目录）双击起、到门户登录、跑一轮会话，只能干净机实测。
  >
  > （SOP 代码块）打包机侧（联网采集，闭包单独成包，不并入 linux/arm64 服务端总包）：1. 采集 … 2. 接入 electron-builder … 干净机侧：3. … 4. … 5. …
- 改后：
  > **为什么必须内网/打包机**
  >
  > - Electron win32-x64 运行时、electron-builder v26 闭包、NSIS/winCodeSign 外部 bundle 在可联网机采集并校验哈希，闭包单独成包带入内网。**内网已有 Win10 x64 终端，可承担离线打包与验收**，不再以"内网无 Windows 打包机"为由判为出不了安装包；打包机需按 SOP 准备环境（Node 24 x64 + pnpm 离线安装、`%ELECTRON_BUILDER_CACHE%`、`ELECTRON_MIRROR` 指向本地目录），并确认系统版本（x64、Win10 1809+；Win7 终端不支持，需单独标注）与权限口径（默认 per-user 安装无需管理员；per-machine 需管理员）。
  > - 安装包能否在干净 Windows（无 Node/pnpm/源码目录）双击起、到门户登录、跑一轮会话，只能在干净 Win10 x64 真机实测；本机（Windows 11）产出的验证只算部分证据，Win10 真机验收列入内网清单。
  >
  > （SOP 代码块）闭包采集侧（联网机…）：1. 采集 … 2. 接入 electron-builder …；**内网 Win10 x64 打包机侧（离线出包）：2a. 离线安装 Node 24 x64 + pnpm；2b. 设置离线缓存/ELECTRON_MIRROR/builder 缓存环境变量；2c. `npm ci --offline` 后跑 electron-builder，确认版本与权限口径**；干净机侧：3. … 4. … 5. …

### 8.1 口径同步记录与待办

- `docs/desktop-shell.md` 第 24 行、第 42 行②旧口径（"当前物理隔离内网出不了安装包"、"内网本身不需要这套打包链"）已按新口径增量改写：内网已有 Win10 x64 终端（1809+）承担离线打包与验收，本机 Win11 产出只算部分证据，Win10 真机验收列入内网清单。
- `docs/intranet-offline-deps.md` §7 仅称桌面"另需一份"，未写内网 Win10 x64 打包机 SOP，可后续补齐。

---

## 9. 证据清单（本次审计落盘）

| 证据文件 | 内容 |
|---|---|
| `audit-hashes-20261125.json` / `.txt` | 首批 12 个交付件体积 + sha256 + 旁车比对结果（8 MATCH / 4 NO-SIDECAR）；桌面闭包与 G5 补丁包哈希记录见 `audit-coverage-findings-20261125.json` |
| `audit-manifest-verify-20261125.txt` | 07-runtime + 08-python 24 条对 MANIFEST.sha256 全部通过 |
| `images/audit-images-arch.json` | 7 镜像 config blob 的 os/architecture 实测记录 |
| `audit-images-list.txt` | 镜像 tar 成员清单 |
| `audit-DSH-内网离线依赖-arm64-npm-20261124-list.txt` | ws pnpm 闭包成员清单（8606 成员） |
| `audit-DSH-内网离线依赖-arm64-npm-librechat-20261124-list.txt` | 门户 npm 闭包成员清单 |
| `audit-DSH-内网离线依赖-arm64-20261124-list.txt` | base 运行时/wheels 包成员清单（28 成员） |
| `audit-rdkit-list.txt` | 继续研发包成员清单 |
| `audit-src-20261125-list.txt` | 源码交付包成员清单 |
| `closure-ws/arch-report.txt`、`closure-ws/pnpm-lock.yaml`、`closure-ws/package.json`、`closure-ws/.npmrc` | ws 闭包报告与锁文件副本 |
| `closure-lc/arch-report-librechat.txt`、`closure-lc/lock/package-lock.json` | 门户闭包报告与锁文件副本 |
| `src-pkg/` | 源码包解包副本（vendor 缺失核对、lock 哈希比对） |
| `vendor-patch-stage/`、`vendor-patch-verify/` | G5 补丁包暂存目录与解包回环校验副本（内层 tgz sha256 与源码树一致） |
| 闭包 `清单.md` / `manifest.json` / `SHASUMS256.txt` | 桌面闭包 12 件逐文件路径 / 体积 / sha256 对账清单（`delivery\DSH桌面版-离线打包依赖-20261125\`；本次复核 12/12 OK，0 mismatch） |
| `dist-out\`（定版产物，本机 Win11 部分证据） | `DSH 工作台-0.1.0-x64-setup.exe`、`win-unpacked\`、`resources\app.asar`；对账基线 `win-unpacked-manifest.json`（74 文件 / 281,128,901 B） |
| `audit-coverage-findings-20261125.json` | 本次审计结构化结论与缺口索引 |
| 原始安装/采集日志（未复制到取证目录） | `delivery/离线依赖-arm64-20261124/evidence/npm/install-offline.log`、`evidence/npm/librechat/lc-offline-final-D.log`、`lc-offline-final-E-deadproxy.log`、`evidence/images/` |
