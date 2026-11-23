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

## 已知上游依赖风险

- `xlsx@0.20.3` 官方 tarball 只发布在 `cdn.sheetjs.com`（物理隔离网不可达），已用 npm 透明重发布包
  `@oleg_tarasov/sheetjs-ce@0.20.3`（integrity 与上游 lock 一致）vendor 到 `vendor/` 下；
- 内网交付时必须把该包同步进内部 npm 源/制品库，否则门户构建会断。
