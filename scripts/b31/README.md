# scripts/b31 —— B31 批次运维脚本

## sync-vm.sh：VM 源码树同步与校验命令

把 B30 期间手搓的「archive → 上传 → 解包 → 回填 C7 → 校验」规程固化成一条命令，
替代当时散落在 `.b30/r17-*.sh`、`i37-verify.sh` 等一次性脚本里的手工步骤。

### 前置条件

- 开发机装有 Git（自带 bash / ssh / scp）；
- 可经 SSH 访问测试 VM（默认 `raticat@192.168.66.10`），私钥路径默认
  `C:/Users/MR/.dsh-secrets/id_ed25519_dsh`；
- VM 上源码树位于 `$TREE_DIR`（默认 `/home/raticat/dsh-b30`，**无 `.git`**）；
- VM 上 `~/.dsh-secrets/creds.env` 或树内 `deploy/compose/.env` 中存在
  `C7_INTERNAL_TOKEN`。

### 用法

```bash
# 把某个 ref 同步到 VM 树，并原位回填 C7 六行
bash scripts/b31/sync-vm.sh sync <ref>

# 校验「本地 archive 解包结果」与「VM 树」内容指纹是否一致
bash scripts/b31/sync-vm.sh verify <ref>

# 只在 VM 上幂等回填 C7 六行（不动其它文件）
bash scripts/b31/sync-vm.sh c7
```

环境变量均可覆盖默认值：

| 变量       | 默认值                                | 说明                          |
| ---------- | ------------------------------------- | ----------------------------- |
| `VM_HOST`  | `192.168.66.10`                       | 测试 VM 地址                  |
| `VM_USER`  | `raticat`                             | SSH 用户                      |
| `VM_KEY`   | `C:/Users/MR/.dsh-secrets/id_ed25519_dsh` | SSH 私钥路径          |
| `TREE_DIR` | `/home/raticat/dsh-b30`              | VM 上的源码树目录（无 `.git`）|

### 输出契约

- `sync` 成功末行：`SYNC_OK ref=<ref> sha=<sha> files=<n> c7=6`；
  解包后脚本自带 CRLF 防线检查，通过打印 `CRLF_CLEAN`，发现 `.sh` 含 CR 则 `CRLF_DIRTY` 并非零退出。
- `verify` 一致：`VERIFY_OK drift=0`，退出码 0；
  不一致：`DRIFT files=<n>: <path…>`，退出码非 0。
- `c7` 已存在：`C7_PRESENT`；新回填：`C7_OK lines=6 src=<secrets-env|tree-env>`。

### C7 块位置与六行清单

C7 块是 **VM 本地补丁**，仓库内 `deploy/compose/docker-compose.yml` 不含这六行
（也不应提交）。`c7` / `sync` 把下列六行插入到
`DSH__ENGINE__ADAPTER: "dsh-bridge"` 行**之前**（仓库内该行在
`deploy/compose/docker-compose.yml:286`）：

```yaml
      # C7 只读 AG-UI 出口（#30 断线对账）
      DSH__C7__ENABLED: "true"
      DSH__C7__INTERNALTOKEN: ${C7_INTERNAL_TOKEN:?missing}
      DSH__C7__ORGID: "corp"
      DSH__C7__NATS__URL: "nats://nats:4222"
      DSH__C7__NATS__STREAM: "DSH_SESSIONS"
      DSH__C7__NATS__SUBJECTPREFIX: "dsh.session"
```

- 凭据取值顺序：先查 `~/.dsh-secrets/creds.env`，再查树内
  `deploy/compose/.env`；脚本只校验键是否存在，**绝不回显明文、绝不写入仓库**。
- 回填是幂等的：已存在 `DSH__C7__ENABLED` 时直接跳过，不重复插入。

### `$TREE_DIR` 语义

- VM 上的纯源码树快照，**不带 `.git`**；所有同步以 `git archive` 产物为准，
  不依赖 VM 宿主 git 历史。
- `sync` 解包覆盖同名文件；**不会删除**树内不在 tar 里的文件，
  这类文件仅以 `EXTRA` 提示列出来供人工判断。
- 本脚本不改动该目录之外的任何 VM 状态。

### 指纹排除口径

`verify` 对两侧分别按「相对路径排序 + 逐文件 sha256」算指纹，比对时排除：

- `deploy/compose/docker-compose.yml` 内的 C7 变量行与其注释行；
- 任意层级的 `.env`；
- `.credentials*`；
- `node_modules/`、`.git/`；
- `__pycache__/`、`*.bak*`、`*~`（运行残留与手工备份，非源码）。

### 与 B30 老脚本的关系

B30 批次在调试期用过一批一次性手搓脚本（位于开发机 `D:\DoubaoRepo\.b30\`，
例如 `r17-sync.sh`、`r17-sync2.sh`、`i37-verify.sh`、`recon-diff.py`）。
这些脚本：

- **已被本命令取代（superseded）**：新流程一律走 `scripts/b31/sync-vm.sh`；
- **仍然可用**：老脚本未删除，留作现场排障参考；其手工步骤与本命令一一对应，
  行为口径以本 README 为准。

### 边界（本命令不做的事）

- 不重启、不删除任何在跑容器，不执行 `compose down`；
- 不修改 `docs/issues/B31.md` / `B31.json` 等批次台账（台账由批负责人统一回填）；
- 不拉取镜像、不占用根盘空间；同步前如需确认磁盘余量，另行 `df -h /`；
- 不处理 IM（im-bridge / agentd）相关部署。

## gitea-seed.mjs：B31 业务用户 / 仓库种子（幂等）

把 B31 依赖的两个仓库形状在测试机 Gitea 上种出来：`<uid>/dsh-config`（配置仓三文件）
与 `<uid>/proj-demo`（项目仓，`outputs/` 平铺占位 + `.gitattributes` LFS 规则）。
脚本零三方依赖，只用 node 内置 `fetch` 与 `child_process` 调 git；种子本体放在
`scripts/b31/seeds/`，脚本启动前预检齐全，缺一则不发任何请求。

### 前置条件

- 在测试 VM 上执行（管理员凭据文件 `~/.dsh-secrets/gitea.env` 在本机可读）；
- Gitea 栈已起（见 `deploy/gitea/README.md`），HTTP 端点默认 `http://127.0.0.1:3300`；
- node ≥ 18（内置 `fetch`）；本机 git 可用。

### 用法

```bash
# 默认 uid=dsh-user-1，端点 127.0.0.1:3300
node scripts/b31/gitea-seed.mjs

# 覆盖 uid / 端点
node scripts/b31/gitea-seed.mjs --uid dsh-user-1 --gitea-url http://192.168.66.10:3300
```

环境变量均可覆盖默认值：`SEED_UID`、`GITEA_URL`、`GITEA_ENV_FILE`。

### 输出契约

- `SEED_CREATE <item>` / `SEED_SKIP <item>`：每步一条（用户、仓库、仓内文件）；
- `SEED_FAIL <step> <reason>`：失败并以退出码 1 退出；
- 成功收尾：`SEED_OK repos=2 files=4`。`files` 口径＝从 `seeds/` 落库的实质种子文件数；
  `outputs/.gitkeep` 与 `README.md` 是脚本内生成的脚手架，不计入 `files`。

### 幂等与不覆盖口径

- 用户 / 仓库已存在 → 跳过，不重建；
- 仓内目标文件已存在且内容与种子一致 → 跳过；
- 已存在但内容不一致 → **保留现状、不覆盖**（`SEED_SKIP ... preserved-content-differs`）；
- 二次运行对仓库 `ls-remote` 的 sha 应与首次完全一致（零改动）。

### 凭据纪律

- 管理员账号 / 口令只从 `gitea.env` 读，脚本与日志一律不回显明文；
- 业务用户口令随机生成、不落盘、不打印；本条不建 deploy key（凭据形态归 I06/I07）。

### 边界（本脚本不做的事）

- 不建 deploy key、不配置仓库级分支保护规则；
- 不改动 `dsh-b30` 及其他在跑容器；不做 `compose down` / `down -v`；
- 不改批次台账 `docs/issues/B31.*`；不处理 IM（im-bridge / agentd）。
