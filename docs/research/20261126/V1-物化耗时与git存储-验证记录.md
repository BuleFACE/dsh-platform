# V1 · 物化耗时与 git 存储（第 1、3、4 项）· 验证记录

> 实验编号：V1（物化耗时与 git 存储）
> 本记录只覆盖 **第 1、3、4 项**；**V1 第 2 项见同目录 `V1-item2-profile包json格式-验证记录.md`（并行实测）**，本记录不复述其结论。
> 范围边界：未做第 2 项；未碰 E 系列其他实验、Q 系列问题、四之二/四之三开发项、P2/P3 内网项；未连生产内网；未修改 `工作清单.md`。
> 实测时间：2026-11-27（Asia/Shanghai, UTC+8）。

---

## ① 回执摘要

### 三项判定表

| 项 | 验证目标 | 判定 | 关键数字（实测） |
|---|---|---|---|
| 1 | 15 插件声明目录 `git clone + pnpm install --frozen-lockfile` 冷/热耗时 | **可行，耗时可接受；瓶颈在 install 链接/解析，不在 clone** | 冷：clone 0.368s + install 23.324s = **23.692s**；热：clone 0.351s + install 16.790s = **17.140s**（各一轮） |
| 3 | Gitea（SQLite）跑通 clone→改→push→非快进被拒→服务端重放→新克隆校验闭环 | **闭环跑通；非快进 push 被服务端拒绝，重放后内容一致** | 2 次成功 push（`271e064`、`8a52ba3`）；分叉 push 被拒 `exit=1`；重放后 push `75c3071` 成功；新克隆两条改动均在 |
| 4 | 三 profile 共享 store vs 独立副本磁盘占用；硬链是否穿透 | **共享 store 省一份包实体（约 67.16 MiB / 3.00×）；硬链穿透实测成立（C3 冲突确认）** | 共享 store 33.61 MiB；独立 store 合计 100.76 MiB；同文件三 profile **同 inode**，改 p1 后 p2/p3 可见改动；独立组 inode 不同、不穿透 |

### 关键数字一览

- **冷物化（空 store + 空 cache，全新 clone）**：总 **23.692s**（clone 0.368s / install 23.324s），下载 41 包、added 42；`node_modules` 34,083,382 B（32.50 MiB）/ 4194 文件。
- **热物化（store 已有全部包，全新 clone）**：总 **17.140s**（clone 0.351s / install 16.790s），reused 41、downloaded 0；`node_modules` 34,083,381 B / 4194 文件。
- **磁盘（表观大小 `du -sb`）**：共享组 store 35,237,516 B + 三 profile `node_modules` 合计 102,250,152 B；独立组 store 合计 105,654,703 B + `node_modules` 合计 102,250,155 B。
- **硬链穿透**：目标 `node_modules/@deepseek-ai/dsh-goal/package.json`，共享组 p1/p2/p3 inode 均为 `27584547722109550`（nlink=4）；向 p1 追加探针行后，p2/p3 末行同步出现该探针行 → **穿透 YES**。

> 说明：本次实测环境与原定测试 VM 不同（见 ⑦ 变通之处）。所有数字均在下文指定机器上实测，测量命令已注明；冷/热各取一轮。

---

## ② 被测环境

### 2.1 原定测试 VM 与可达性结论

- 原定测试 VM：`192.168.66.10`（Debian 13 x86，用户 `raticat`），本次**不可达**，证据见 ⑦.1。
- 本机（Windows 11, pwsh 7）：Python 3.13.18 + paramiko 5.1.0；`192.168.66.12`，与 `.10` 同虚拟交换机网段。

### 2.2 实际执行环境（云主机 Linux 沙箱，等价 Linux 探针）

| 项 | 实测值 | 测量命令 |
|---|---|---|
| 主机名 | `vefaas-l148mv98-...-sandbox` | `uname -a` |
| 内核 | `6.6.95.bck.4-rc5-amd64` x86_64 | `uname -a` |
| 发行版 | Ubuntu 22.04.5 LTS（Jammy），ID_LIKE=debian | `cat /etc/os-release` |
| CPU | 4 vCPU，Intel Xeon Gold 6467C | `nproc` / `/proc/cpuinfo` |
| 内存 | 7.9 GiB，Swap 0 | `free -h` |
| 磁盘 | `/home/user` overlay，10T 总量、7.7G 已用 | `df -h` |
| git | `git version 2.34.1` | `git --version` |
| node | `v22.23.4`（`/opt/nodejs/22/bin/node`） | `node --version` |
| npm | `10.9.9` | `npm --version` |
| pnpm | `11.7.0`（`/opt/vm/preinstall/npm-global/bin/pnpm`） | `pnpm --version` |
| corepack | `0.36.0` | `corepack --version` |
| docker / dockerd | **未安装**：`docker: command not found`，`/var/run/docker.sock` 不存在 | `docker --version` / `ls` |
| 能力位 | `CapEff=0000000000000000`（无 CAP_SYS_ADMIN / NET_ADMIN） | `grep CapEff /proc/self/status` |
| Gitea | `1.22.6`，内置 `sqlite` / `sqlite_unlock_notify`，go1.22.10 | `./gitea --version` |
| registry | `https://registry.npmmirror.com`（ping `{"pong":true}`） | `curl .../-/ping` |

环境基线原文：`_probe\v1-git-store-20261127\out\00-env-baseline.txt`。

### 2.3 profile 声明内容（复用第 2 项样例）

声明目录起点复用并行单元产出的 15 插件样例（`D:\DoubaoRepo\DSHAgent\_probe\v1-item2-pkgjson-20261127\sample-profile-15\`），15 个直接依赖均钉版本 `0.2.1-rc.3`，bundles 含 base 共 16 项：

直接依赖（15）：`dsh-goal`、`dsh-plan-mode`、`dsh-tool-todo`、`dsh-tool-web`、`dsh-tool-fs`、`dsh-skill`、`dsh-terminal`、`dsh-mcp-client`、`dsh-persona`、`dsh-schedule`、`dsh-token-meter`、`dsh-compaction-basic`、`dsh-llm-retry`、`dsh-message-feedback`、`dsh-permission-presets`。

`pnpm-workspace.yaml`（与样例一致）：`packages: [.]`，`nodeLinker: hoisted`，`autoInstallPeers: false`。
lockfile：`lockfileVersion: '9.0'`，pnpm 实际 added **42** 个包；supply-chain 策略校验 41 entries。

> pnpm 版本口径：本次实测使用 **pnpm 11.7.0**；**未传** `--ignore-workspace-root-check`，未触发第 2 项备注的 `ERR_PNPM_ADDING_TO_ROOT`（该拦截为 pnpm 9 的 workspace-root 检查现象）。

---

## ③ 逐项实测：命令 / 原始输出片段 / 结论

### 3.1 第 1 项：15 插件声明目录冷/热 clone + install 耗时

#### 测量方法

- 声明目录先在脚手架阶段做一次 warm-up install 生成 `pnpm-lock.yaml` 并提交入 bare 仓；**该 warm-up 不计入冷/热耗时**（原文 `out\item1-scaffold.log`，`Done in 23.5s`）。
- **冷**：专用空 store + 空 cache 目录；全新 `git clone` 后 `pnpm install --frozen-lockfile`。
- **热**：store/main 已被 warm-up 填满；另一个全新 clone，同一 lockfile，`pnpm install --frozen-lockfile`。
- 分段计时：clone 与 install 分别用 `date +%s.%N` 前后打点；脚本 `scripts\item1-time.sh`。
- clone 来源为本机 bare 仓（`file://`），**未走 HTTP 网络**；声明仓工作树仅 ~26 KB（25,928 / 25,761 B），bare 仓 `du -sb` 99,681 B（loose 对象 7 个）。
- 注册表：`--registry https://registry.npmmirror.com`；冷/热各一轮。

#### 脚手架命令（warm-up，不计时）

```bash
cd "$TPL"
pnpm install --store-dir "$MAIN_STORE" --registry "$V1_REGISTRY"
git init -b main
git add package.json pnpm-lock.yaml cordis.patch.yml pnpm-workspace.yaml .gitattributes
git commit -m "v1 probe: 15-plugin profile declaration (item2 sample)"
git init --bare -b main "$BARE"
git remote add origin "$BARE" && git push -u origin main
```

#### 冷轮命令

```bash
rm -rf "$WORK/cold" "$COLD_STORE"; mkdir -p "$COLD_STORE"
t0=$(date +%s.%N)
git clone --quiet "$BARE" "$WORK/cold"
t1=$(date +%s.%N)
( cd "$WORK/cold" && pnpm install --frozen-lockfile \
    --store-dir "$COLD_STORE" --cache-dir "$COLD_STORE/cache" --registry "$V1_REGISTRY" )
t2=$(date +%s.%N)
```

冷轮原始输出片段（`out\item1-timing.txt` / `out\item1-cold-install.log`）：

```
### COLD ###
clone_sec=0.368
install_sec=23.324
total_sec=23.692
decl_only_bytes=25928
node_modules_bytes=34083382
node_modules_files=4194
cold_store_bytes_after=38529841
--- cold install.log tail ---
Progress: resolved 0, reused 0, downloaded 41, added 38
...
Progress: resolved 0, reused 0, downloaded 41, added 42, done
Done in 23.2s using pnpm v11.7.0
```

#### 热轮命令

```bash
rm -rf "$WORK/hot"
t3=$(date +%s.%N)
git clone --quiet "$BARE" "$WORK/hot"
t4=$(date +%s.%N)
( cd "$WORK/hot" && pnpm install --frozen-lockfile \
    --store-dir "$HOT_STORE" --cache-dir "$HOT_STORE/cache" --registry "$V1_REGISTRY" )
t5=$(date +%s.%N)
```

热轮原始输出片段：

```
### HOT ###
clone_sec=0.351
install_sec=16.790
total_sec=17.140
decl_only_bytes=25761
node_modules_bytes=34083381
node_modules_files=4194
hot_store_bytes=38031281
--- hot install.log tail ---
Progress: resolved 0, reused 40, downloaded 0, added 38
...
Progress: resolved 0, reused 41, downloaded 0, added 42, done
Done in 16.7s using pnpm v11.7.0
```

#### 结论

- 声明层 clone 是亚秒级（0.35s 量级，本地 file://）；**物化耗时主要在 `pnpm install`**。
- 冷 23.3s 含 41 包下载；热 0 下载（reused 41）仍需 **16.8s**，说明即便 store 全热，链接/hoist/校验环节仍占大头，不能把热物化当成“零成本”。
- 单次物化 `node_modules` 约 32.50 MiB / 4194 文件；声明文件本体仅约 26 KB，印证“git 只存声明层、`node_modules` 不入库”的判断。

---

### 3.2 第 3 项：Gitea 闭环（clone→改→push→非快进拒绝→重放→校验）

#### 部署事实

- 因沙箱无 docker 能力（见 ⑦.2），Gitea 以**独立二进制**运行（等价路径）：`gitea-1.22.6-linux-amd64`，SQLite。
- 监听 `127.0.0.1:30817`，关闭 SSH；账号 `v1admin`（admin），私有仓 `v1admin/probe`；访问走 HTTP + 40 字符 token（密码含 `@`，URL userinfo 易冲突，故改用 token）。
- 启动/建仓命令：

```bash
# 二进制
./gitea --version
# 后台启动（配置 $G/app.ini）
setsid ./gitea web -c "$G/app.ini" >> "$G/gitea.log" 2>&1 < /dev/null &
# 建管理员
./gitea admin user create -c "$G/app.ini" --username v1admin \
  --password 'V1probe@2026' --email v1admin@local --admin --must-change-password=false
# API 建仓
curl -u v1admin:'V1probe@2026' -X POST .../api/v1/user/repos \
  -H 'Content-Type: application/json' \
  -d '{"name":"probe","private":true,"default_branch":"main"}'
```

#### 闭环步骤与原始输出（`out\item3-loop.txt`）

**步骤 1 — clone 工作区 A（空仓）**

```
Cloning into '.../item3/loop/workA'...
warning: You appear to have cloned an empty repository.
fatal: your current branch 'main' does not have any commits yet
(empty repo, no commits yet)
```

**步骤 2 — A 提交初始声明文件并 push（成功）**

```
[main (root-commit) 271e064] A-1: initial profile declaration
 1 file changed, 2 insertions(+)
 create mode 100644 profile.txt
remote: . Processing 1 references
remote: Processed 1 references in total
To http://127.0.0.1:30817/v1admin/probe.git
 * [new branch]      main -> main
push A-1 exit=0
```

**步骤 3 — clone 工作区 B（基于 A-1）**

```
Cloning into '.../workB'...
271e064 A-1: initial profile declaration
```

**步骤 4 — A 再提交 v2 并 push（成功）**

```
[main 8a52ba3] A-2: tune goal plugin
 1 file changed, 2 insertions(+)
To http://127.0.0.1:30817/v1admin/probe.git
   271e064..8a52ba3  main -> main
push A-2 exit=0
```

**步骤 5 — B 基于旧基线 push（被非快进拒绝，预期）**

```
[main 899c67e] B-1: enable schedule plugin
 1 file changed, 2 insertions(+)
To http://127.0.0.1:30817/v1admin/probe.git
 ! [rejected]        main -> main (fetch first)
error: failed to push some refs to 'http://127.0.0.1:30817/v1admin/probe.git'
hint: Updates were rejected because the remote contains work that you do
hint: not have locally. ...
push B-1 exit=1  (非 0 即被拒绝)
```

**步骤 6 — 重放：fetch + rebase，文本冲突按语义合并（双方改动都保留）后 continue，再 push（成功）**

```
From http://127.0.0.1:30817/v1admin/probe
   271e064..8a52ba3  main       -> origin/main
Rebasing (1/1)Auto-merging profile.txt
CONFLICT (content): Merge conflict in profile.txt
error: could not apply 899c67e... B-1: enable schedule plugin
rebase exit=1
--- 检测到冲突，重放时按语义合并：保留 A-v2 与 B-v3 两行 ---
[detached HEAD 75c3071] B-1: enable schedule plugin
 1 file changed, 2 insertions(+)
Successfully rebased and updated refs/heads/main.
To http://127.0.0.1:30817/v1admin/probe.git
   8a52ba3..75c3071  main -> main
push B-1(replayed) exit=0
```

**步骤 7 — 服务端侧新克隆 C，校验内容与期望一致**

```
--- workC profile.txt ---
# v1 probe profile declaration
plugins: [goal, plan-mode]

A-v2: plugin goal tuned by clone A

B-v3: plugin schedule enabled by clone B
--- workC log ---
75c3071 B-1: enable schedule plugin
8a52ba3 A-2: tune goal plugin
271e064 A-1: initial profile declaration
OK: A-v2 行存在
OK: B-v3 行存在
```

#### 结论

- Gitea HTTP 下 git 闭环可用：空仓初始化、快进 push、**非快进 push 被服务端拒绝（exit=1）**、重放后 push 成功、新克隆与期望一致。
- 冲突为同一文本文件双端追加，rebase 出现 content conflict；本次由人工按“双方改动都保留”解决。**产品侧不应依赖文本 merge**，应由 platform-core 按插件名/版本做语义合并后生成新 commit（与评估文档坑位 4/5 一致）。

---

### 3.3 第 4 项：三 profile 共享 store vs 独立副本 + 硬链穿透

#### 测量方法

- 共享组 `p1/p2/p3`：同一 `stores/shared`；独立组 `i1/i2/i3`：各自独立 store（`stores/indep-i1..i3`）。每组三个 profile 声明文件相同（复制自第 1 项模板），均 `pnpm install --frozen-lockfile`。
- 占用：`du -sb`（表观字节）与 `du -sk`（1K 块）；文件数 `find ... -type f | wc -l`。
- 硬链：目标 `node_modules/@deepseek-ai/dsh-goal/package.json`，`stat -c '%i %h %s'` + `md5sum`；向 p1 文件末尾追加探针行，观察 p2/p3 是否可见。
- 脚本：`scripts\item4-disk-hardlink.sh`，原文 `out\item4-disk-hardlink.txt`。

#### 命令（节选）

```bash
# 共享组
for p in p1 p2 p3; do
  cp "$SRC/package.json" "$SRC/pnpm-lock.yaml" "$SRC/pnpm-workspace.yaml" "$SRC/cordis.patch.yml" "$ROOT/shared/$p/"
  ( cd "$ROOT/shared/$p" && pnpm install --frozen-lockfile \
      --store-dir "$V1_BASE/stores/shared" --registry "$V1_REGISTRY" )
done
# 独立组：store-dir 各自独立，其余同上
# inode / 穿透
stat -c "inode=%i nlink=%h size=%s path=%n" "$ROOT/shared/p1/$REL"
echo "$MARK" >> "$ROOT/shared/p1/$REL"
grep -q 'V1-HARDLINK-PROBE' "$ROOT/shared/p2/$REL" && echo "穿透=YES"
```

#### 结论

见 ④ 磁盘对比表与 ⑤ 硬链证据。

---

## ④ 磁盘占用对比表

### 4.1 表观大小（`du -sb`，字节；硬链在跨目录分别统计时会重复计入，见 4.3 说明）

| 分组 | store 占用（B） | 各 profile `node_modules`（B） | `node_modules` 合计（B） | 表观总合计（B） |
|---|---:|---:|---:|---:|
| 共享 store · p1 | 35,237,516（三 profile 共用一份） | 34,083,384（4194 文件） | 102,250,152（×3） | **137,487,668**（131.12 MiB） |
| 共享 store · p2 | 同上 | 34,083,384（4194 文件） | — | — |
| 共享 store · p3 | 同上 | 34,083,384（4194 文件） | — | — |
| 独立 store · i1 | 35,225,101 | 34,083,385（4194 文件） | 102,250,155（×3） | **207,904,858**（198.27 MiB） |
| 独立 store · i2 | 35,216,861 | 34,083,385（4194 文件） | — | — |
| 独立 store · i3 | 35,212,741 | 34,083,385（4194 文件） | — | — |

### 4.2 包实体（store）口径对比

| 口径 | 共享 store | 独立 store 合计 | 比值（独立/共享） | 节省 |
|---|---:|---:|---:|---:|
| store 表观字节 | 35,237,516 B（33.61 MiB） | 105,654,703 B（100.76 MiB） | **2.998×** | **70,417,187 B（67.16 MiB）** |
| store 块占用（`du -sk`, KiB） | 39,864 | 39,844 + 39,836 + 39,832 = 119,512 | 2.998× | ~79,648 KiB |

### 4.3 重复计数与口径说明

- pnpm store 为内容寻址，`node_modules` 内文件默认以**硬链**指向 store；同一份包实体在 store 与 `node_modules` 两处 `du` 会被分别计数。
- 单次 `du` 调用内部会对同一次扫描到的硬链去重；但 store 与各 `node_modules` 是**分开多次** `du` 的，因此 4.1 的“表观总合计”**高估了物理占用**，不能直接当磁盘账单。
- 物理占用的主项是 **store 里唯一一份包实体**：共享模式下 N 个 profile 只存一份；独立模式下每个 profile 各存一份。`node_modules` 在共享模式下主要是目录项 + 硬链，数据块不重复占用。
- 共享组 p1 的 `node_modules` 中，除 3 个 pnpm 状态文件（`.modules.yaml`、`.pnpm-workspace-state-v1.json`、`.pnpm/lock.yaml`，nlink=1）外，其余安装包文件均 nlink>1（硬链）。
- 独立基线方法：每 profile 一个独立 `store-dir`（完全隔离的 store）；未另跑 `package-import-method=copy` 基线（见 ⑨ 未覆盖事项）。

---

## ⑤ 硬链穿透证据（C3 冲突直接实测）

### 5.1 共享组：三 profile 同 inode

目标文件：`node_modules/@deepseek-ai/dsh-goal/package.json`

```
inode=27584547722109550 nlink=4 size=2635 path=.../shared/p1/.../package.json
  md5=12ebb5e12609f72fe4dfcd73f0de4f10
inode=27584547722109550 nlink=4 size=2635 path=.../shared/p2/.../package.json
  md5=12ebb5e12609f72fe4dfcd73f0de4f10
inode=27584547722109550 nlink=4 size=2635 path=.../shared/p3/.../package.json
  md5=12ebb5e12609f72fe4dfcd73f0de4f10
inode equal across p1/p2/p3: YES
```

### 5.2 穿透实验：改 p1，观察 p2/p3

```
--- 穿透实验：向 p1 文件末尾追加探针行，观察 p2/p3 ---
p1 追加后 inode=27584547722109550
[p2] inode=27584547722109550 末行=}V1-HARDLINK-PROBE marker @ 2026-11-27T07:32:10+08:00
[p2] 穿透=YES（看到 p1 的追加）
[p3] inode=27584547722109550 末行=}V1-HARDLINK-PROBE marker @ 2026-11-27T07:32:10+08:00
[p3] 穿透=YES（看到 p1 的追加）
```

### 5.3 独立组对照：inode 不同、不穿透

```
i1 inode=27584547722113642 nlink=2 .../indep/i1/.../package.json
i2 inode=27584547722116747 nlink=2 .../indep/i2/.../package.json
i2 穿透=NO（符合独立隔离预期）
```

### 5.4 判定

- **共享 store 下，`node_modules` 文件与其他 profile 共享 inode；原地写改（append/覆写）会穿透到全部 profile**，隔离失效——与约束 **C3** 的预判一致，本次为直接 inode 证据。
- 独立 store 下 inode 互不相同，改 i1 不影响 i2，隔离成立，但包实体按份数翻倍（4.2）。
- 注：探针是向 disposable 目录内的 `package.json` 追加一行，未做运行时 hmr 替换；真实 hmr 若原地换文件，穿透机理相同（同 inode）。

---

## ⑥ 对「git 声明仓 + PVC vs 每次重装」选择的含义

1. **git 仓只存声明层的判断被实测支持**：声明工作树仅 ~26 KB，clone 亚秒级；`node_modules`（32.50 MiB / 4194 文件）不应入 git。
2. **物化耗时是主要成本，且热态仍不便宜**：冷 23.7s、热 17.1s（0 下载）。集群侧“每次重装”若都走冷物化，单 profile 约 23s 量级；靠共享 store / 基础层预置把多数 profile 推到热态（~17s），但链接/hoist 开销省不掉。
3. **PVC 持久化 pnpm store 有明确收益**：三 profile 共享一份包实体，省约 67.16 MiB（3.00×）；store 适合进 PVC 跨 profile/跨会话复用。
4. **但共享 store 与 per-profile 隔离 / hmr 互斥（C3 实测成立）**：
   - 若 profile 间要求文件级隔离，或桌面版要做原地 hmr 热替换，则不能共用一份硬链 store——需每 profile 独立 store，或对“会被 hmr 替换的插件”走独立副本（对应 C3 三选一中的后两项）。
   - 集群侧（发布窗口、无 hmr）可接受共享 store 换磁盘收益；桌面版（启 hmr）需独立副本或放弃该组合。
5. **非快进 push 是现成乐观锁**：Gitea 实测拒绝分叉 push；上层按插件名语义重放后再提交，无需自研锁协议。声明层用 git/Gitea 存清单，物化层用 pnpm store + 重装/复用，分层清晰。
6. **MongoDB + revision 仍是退路**：本次三项均未出现“git 方案不可行”的硬阻断；若后续隔离/并发要求超出 git 语义，上层 API 不动、仅换存储后端即可。

---

## ⑦ 变通之处（原路径 / 失败证据 / 换路理由 / 新路径结果）

### 7.1 测试 VM `192.168.66.10` 不可达 → 改在云主机 Linux 沙箱实测

- **原路径**：按既定环境事实，所有 git / pnpm / Gitea 工作应在测试 VM `192.168.66.10`（raticat/pp521）上做，本机 paramiko SSH 驱动。
- **失败证据**：
  - 本机（Windows, `192.168.66.12`）：`Test-NetConnection 192.168.66.10 -Port 22` → `False`；`ping` 回包 `Reply from 192.168.66.12: Destination host unreachable`；ARP 表无 `.10` 条目；邻居 `.4/.6/.1` 的 22/4873 端口均不通。
  - 云主机：`/dev/tcp/192.168.66.10/22` 连接失败；`ping` 100% 丢包。
  - 本机无 WSL（`wsl -l -v` 提示未安装）、无 docker CLI、无 VBoxManage；Hyper-V 服务 `vmms/vmcompute` 在跑，但 CIM `Msvm_ComputerSystem` 仅见本机宿主、无客户机；未见可启动的 `.10` 客户机。
- **换路理由**：任务要求“遇到阻碍先换等价路径拿结论”，云主机为在线 x86_64 Linux、可联网、已有 git/node/pnpm，可等价完成计时、磁盘与硬链、git 闭环三项测量。
- **新路径结果**：三项均在云主机 Ubuntu 22.04.5 沙箱完成，数字与命令见上；**VM 恢复后应在原 Debian 13 VM 上复测一遍**（ARM64 生产差异另算），见 ⑨。
- **连带影响**：VM 上的 Verdaccio（4873）随 VM 不可达，未能探测其对 `@deepseek-ai/dsh-*` 的解析；本次 registry 用 `npmmirror`。

### 7.2 docker 不可用 → Gitea 改独立二进制（SQLite）

- **原路径**：在 VM 上用 docker 起 Gitea（SQLite）。
- **失败证据**：沙箱内 `docker` / `dockerd` 命令不存在、无 `/var/run/docker.sock`；`CapEff=0000000000000000`（无 CAP_SYS_ADMIN / NET_ADMIN），`iptables` 初始化权限拒绝；Kata/overlay 容器内无法拉起 dockerd（需特权与网络栈）。
- **换路理由**：闭环验证的对象是 **git 服务端语义**（接受/拒绝 push、重放、可重克隆），Gitea 独立二进制 + SQLite 提供同一套 HTTP git 服务与 REST API，属等价路径。
- **新路径结果**：`gitea 1.22.6` 二进制在 `127.0.0.1:30817` 跑通完整闭环（3.2）；容器名/端口/数据目录见附录。

### 7.3 旧 rc 版本闭包缺包 → 改用 0.2.1-rc.3 样例线

- **原路径**：最初按本地源码目录清单自选旧 rc 版本（如 `0.1.0-rc.6`）拼 15 个直接依赖。
- **失败证据**：`pnpm install` 报 `ERR_PNPM_FETCH_404 GET .../@deepseek-ai%2Fdsh-user-interaction: Not Found`；BFS 核验另有 `dsh-type-meta`、`dsh-bash`、`dsh-tasks`、`dsh-paths`、`dsh-bash-env`、`dsh-environment` 等传递依赖在 npmmirror 404。
- **换路理由**：复用第 2 项 DSH 写盘样例的 `0.2.1-rc.3` 线；按该线 BFS 核验 **91 个 `@deepseek-ai/*` 包全部可解析、零缺失**（脚本 `scripts\closure-check.py`，原文 `out\closure-check.txt`）。
- **新路径结果**：脚手架 install 成功，added 42 包，lockfile 生成。

### 7.4 rebase 文本冲突 → 语义合并保留双方行

- **原路径**：期望分叉后 rebase 干净落地。
- **失败证据**：双端都向同一 `profile.txt` 追加，`CONFLICT (content): Merge conflict in profile.txt`，`rebase exit=1`。
- **换路理由**：探针层面按“双方改动都保留”人工解决后 `rebase --continue`；产品侧应做插件名语义合并，不走文本 merge。
- **新路径结果**：重放 commit `75c3071` push 成功，新克隆校验两行均在。

### 7.5 Gitea 仓库根目录配置未生效（观察项，非阻断）

- 现象：`app.ini` 的 `[server] APP_DATA_DIR / REPO_ROOT` 未按预期落盘；实际裸仓落在工作路径 `bin/data/gitea-repositories/v1admin/probe.git`，SQLite 在 `item3/gitea/data/gitea.db`。
- 处理：记录真实路径，附录清理命令按真实路径给；后续若正式部署，仓库根应使用 `[repository] ROOT` 等正确配置键复核。

---

## ⑧ 新暴露的问题

1. **公共源闭包不完整**：`0.2.1-rc.3` 线本 profile 闭包完整，但旧 rc 线及部分插件依赖（`dsh-type-meta`、`dsh-bash`、`dsh-tasks`、`dsh-paths`、`dsh-user-interaction`、`dsh-bash-env`、`dsh-environment` 等）在 npmmirror 404。内网 Verdaccio 必须补齐这些包，否则对应插件无法物化。
2. **热物化仍需 ~17s**：0 下载情况下 install 仍 16.79s，链接/hoist/校验成本不可忽略；“store 预热”不能把物化降到秒级，产品上需异步任务 + 进度提示。
3. **C3 实测确认**：共享 store 硬链在原地写改时穿透全部 profile；hmr 与共享 store 不能直接叠加，需按 C3 三选一落地。
4. **Gitea 配置键**：独立二进制部署时仓库/数据目录配置需用正确段名复核，避免数据落到工作路径下。
5. **supply-chain 校验耗时**：冷/热 install 日志均有 `Verifying lockfile against supply-chain policies (41 entries)`（432ms / 578ms），计入 install 时长；规模化时关注该校验开销。

## ⑨ 未覆盖事项

- **未在原定测试 VM（Debian 13 x86）与鲲鹏 ARM64 / 麒麟 V10 上复测**；本次数字来自云主机 Ubuntu 22.04 x86，ARM64 硬链、原生二进制包、文件系统行为未覆盖。
- **未测 HTTP 远程 clone 网络耗时**：第 1 项 clone 为本地 `file://` bare 仓；Gitea HTTP 闭环在 `127.0.0.1` 回环，未测跨网带宽/延迟。
- **冷/热各一轮**：未做多轮取均值；冷耗时含网络波动，热耗时受当时内存页缓存影响。
- **未跑 `package-import-method=copy` 基线**：独立基线用“独立 store”实现，未对比 copy 模式的占用与隔离细节。
- **未做真实 hmr 原地替换**：硬链穿透为静态文件 append 证据；运行时插件热替换的具体换文件方式（写临时文件 rename vs 原地覆写）对穿透的影响未测。
- **node 版本为 v22.23.4**，非 DSH 要求的 `node >=24 <25`；本实验只测安装/物化与 git 语义，未做引擎 boot / 运行时验证。
- **未测并发 push、50 人规模、Gitea API 鉴权/审计**；非快进冲突只演示了单一对分叉。
- 第 2 项（package.json pretty-print / pre-commit 格式化）不在本记录范围，见并行记录。

## ⑩ 附录

### 10.1 云主机探针产物路径（执行环境：云主机 Ubuntu 22.04 沙箱）

探针根目录：`/home/user/Doubao/chats/38456479858722050/v1-git-store-20261127/`

| 类别 | 路径 |
|---|---|
| 脚本 | `scripts/item1-env.sh`、`item1-scaffold.sh`、`item1-time.sh`、`item3-loop.sh`、`item4-disk-hardlink.sh`、`closure-check.py` |
| 原始日志 | `logs/00-env-baseline.txt`、`item1-scaffold.log`、`item1-timing.txt`、`item3-loop.txt`、`item4-disk-hardlink.txt`、`closure-check.txt` |
| 第 1 项产物 | `item1/template/`（声明目录 + lockfile）、`item1/bare/v1-profile.git`、`item1/runs/cold/`、`item1/runs/hot/` |
| 第 3 项产物 | `item3/gitea/app.ini`、`item3/gitea/data/gitea.db`、`item3/gitea/creds.env`（token，脱敏不入正文）、`item3/loop/workA|workB|workC/` |
| Gitea 二进制 | `bin/gitea`（143,338,448 B） |
| Gitea 实际裸仓/运行数据 | `bin/data/gitea-repositories/v1admin/probe.git`、`bin/data/`（indexers/queues/avatars 等） |
| pnpm store | `stores/main`（热）、`stores/cold`（冷后）、`stores/shared`、`stores/indep-i1|i2|i3` |

### 10.2 Gitea 运行与清理信息

- 形态：独立二进制（非 docker 容器；沙箱无 docker 能力）。进程标识沿用 v1 前缀：探针名 `v1-gitea-probe`，实际监听进程 PID 记录于 `item3/gitea/gitea.pid`（监听 PID 6011）。
- 监听：`127.0.0.1:30817`（仅回环），SSH 已关闭。
- 数据库：SQLite，`item3/gitea/data/gitea.db`。
- 账号：`v1admin`（admin），仓 `v1admin/probe`（私有）。
- **结束状态：进程已停止（端口 30817 已关闭，无 `gitea web` 进程）；二进制与数据保留未删。**

清理命令（在云主机探针根目录下执行）：

```bash
# 1) 确认进程已停（本次已停）；如残留，按监听端口找 PID 后终止
ss -tlnp | grep 30817
# kill <PID>

# 2) 删除探针全部产物（二进制、数据、store、clone、日志）
rm -rf /home/user/Doubao/chats/38456479858722050/v1-git-store-20261127

# 说明：本次未在 VM 上创建任何 docker 容器；未触碰 Verdaccio、k3s 及他人在用的容器/目录。
```

### 10.3 本机脚本与原始输出路径（Windows）

根目录：`D:\DoubaoRepo\DSHAgent\_probe\v1-git-store-20261127\`

| 类别 | 路径 |
|---|---|
| 驱动/脚本 | `scripts\v1ssh.py`（paramiko 连接模块，原定 VM 路径）、`scripts\item1-env.sh`、`item1-scaffold.sh`、`item1-time.sh`、`item3-loop.sh`、`item4-disk-hardlink.sh`、`closure-check.py` |
| 原始输出 | `out\00-env-baseline.txt`、`out\item1-scaffold.log`、`out\item1-timing.txt`、`out\item1-cold-install.log`、`out\item1-hot-install.log`、`out\item3-loop.txt`、`out\item4-disk-hardlink.txt`、`out\closure-check.txt` |

> 本机 `v1ssh.py` 内 host 仍为原定 `192.168.66.10`；VM 恢复后可直接复用该模块重跑 `scripts/` 下 shell 脚本（脚本内路径为云主机绝对路径，迁回 VM 时需改 `item1-env.sh` 中的 `V1_BASE`）。
