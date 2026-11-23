# LibreChat 二开 fork 基线（Gitee 归档用）

本仓库**不携带** LibreChat 上游源码（约 8372 文件 / 122MB），仅保留二开必需的配置文件；
上游源码按下列固定基线复现即可，保证可追溯、避免仓库臃肿。

## 上游基线

| 项 | 值 |
|---|---|
| 上游仓库 | `https://github.com/danny-avila/LibreChat` |
| 获取方式（内网外） | `https://ghproxy.net/https://github.com/danny-avila/LibreChat.git`（GitHub 直连不可用时的镜像） |
| 基线提交 | `4700c44`（`perf: Observe Reasoning Headers Only While Interacting (#18553)`） |
| 版本标识 | `librechat.yaml` 基准版本字段 `1.3.19`；上游 `v0.8.9` |
| Node 基线 | 上游 CI/`.nvmrc` 为 `24.22.3`，与平台统一 Node 24 基线一致 |

## 本地落位

```
packages/portal/librechat/      # 上游源码（.gitignore 排除，不入库）
packages/portal/librechat/librechat.yaml   # 二开配置（入库）
```

复现步骤：

```bash
git clone https://ghproxy.net/https://github.com/danny-avila/LibreChat.git packages/portal/librechat
cd packages/portal/librechat && git checkout 4700c44
```

## 本仓库内的二开改动（入库部分）

| 文件 | 说明 |
|---|---|
| `packages/portal/librechat/librechat.yaml` | custom endpoint `DSH 引擎`（`${DSH_FACADE_BASEURL}` / `${DSH_FACADE_APIKEY}` / `models.fetch: true`） |
| `packages/portal/librechat/librechat.example.yaml` | 配置样例 |

其余二开改动（vendor 化 `xlsx` 依赖、容器内构建脚本、`env.phase1.example`、运行命令）记录在
`docs/librechat-phase1.md` 与 `docs/librechat-local-run.md`，未直接改上游源码即视为"不改上游"的边界；
若未来必须改上游代码，应在独立 fork 仓库中提交，并把 fork 提交号回填到本文档。

## 独立 fork 仓库（2026-11-23 建立）

门户源码不再依赖"本机 clone 复现"，改为独立的私有仓库：

| 项 | 值 |
|---|---|
| 仓库 | `https://gitee.com/bulefacehub/librechat-dsh`（私有） |
| 默认分支 | `main` |
| 基线提交 | `cff80f1`（`feat(dsh): 门户二开配置入库`）；其父为 `1fd506a`（基线快照） |
| 内容 | 受跟踪文件 8343 + `librechat.yaml`，约 97MB（`dist/`、`node_modules/` 由上游 `.gitignore` 排除） |
| 克隆 | `git clone https://gitee.com/bulefacehub/librechat-dsh.git packages/portal/librechat` |

**库形态说明（重要）**：本地目录是 `depth=1` 的浅克隆，Gitee 拒绝浅仓库推送，经 `ghproxy`
补全上游历史又超时，因此远端是**独立快照线**（根提交 `1fd506a` 无父提交，内容为 `4700c44`
的工作树 + 二开改动；`cff80f1` 在其上补入 `librechat.yaml`）。本地工作目录仍挂在上游浅克隆上，
**不要从本地直接 `git push` 到这个库**（会因 shallow 被拒）；后续要在这个库上继续开发，请
从 Gitee 重新克隆一份，或先在本地补全上游历史：

```bash
git remote add upstream https://ghproxy.net/https://github.com/danny-avila/LibreChat.git
git fetch --unshallow upstream      # 网络允许时补全历史
git checkout -b merge-base <上游提交>  # 之后正常 merge upstream/main
```

二开改动已随库提交：`librechat.yaml`（三层配置 + custom endpoint 指向 DSH facade）、
依赖锁定（`api/package.json`、`packages/api/package.json`、`package-lock.json`）、
`vendor/sheetjs-ce-0.20.3.tgz`。

主仓库（`dsh-platform`）不再用 gitlink 指向该目录：原索引里躺着一个 `160000 4700c44` 的
gitlink 却没有 `.gitmodules`，克隆端拿不到内容，属半坏引用，已移除；门户版本一律以本节的
仓库地址 + 提交号为准。

## 已知上游依赖风险

- `xlsx@0.20.3` 官方 tarball 只发布在 `cdn.sheetjs.com`（物理隔离网不可达），已用 npm 透明重发布包
  `@oleg_tarasov/sheetjs-ce@0.20.3`（integrity 与上游 lock 一致）vendor 到 `vendor/` 下；
- 内网交付时必须把该包同步进内部 npm 源/制品库，否则门户构建会断。
