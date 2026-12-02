# 03 Git 分支与提交规范

## 一、只用一种模型：main + 功能分支

不要一上来就 Git Flow 那一套（develop / release / hotfix / feature 一堆）。人少、发布不频繁的时候，分支越多越乱，最后没人搞得清哪个是最新的。

```
main   ●────●───────────●───────────●
        \             /           /
         ●──●──●     ●           /        ← feature/12-mcp
          feature/12-mcp         /
                                ●──●       ← feature/15-portal
                                   feature/15-portal
```

规则只有四条：

1. `main` 永远可运行、可部署，受保护，不许直接 push；
2. 所有活都从最新 `main` 拉分支；
3. 做完提 PR，评审通过才合并回 `main`；
4. 合并后删掉源分支。

什么时候升级到更复杂的模型？等到你们真的需要"同时维护两个版本给两批客户"，现在不需要。

## 二、分支命名

格式：`类型/Issue号-简短描述`，全小写，用连字符。

| 类型 | 用在 | 示例 |
|---|---|---|
| `feature/` | 新功能、新模块 | `feature/12-mcp-k8s-tools` |
| `bugfix/` | 修 bug | `bugfix/15-mcp-auth-401` |
| `docs/` | 只改文档 | `docs/18-deploy-readme` |
| `chore/` | 脚本、构建、依赖、工程配置 | `chore/20-offline-pack` |
| `hotfix/` | 生产紧急修复 | `hotfix/21-prod-crash` |

三条硬要求：

- **必须带 Issue 号**，以后能倒查"这行代码为什么改成这样"；
- **不要用中文分支名**，Windows、Linux、CI 之间会出现编码不一致，克隆下来是乱码；
- **一条分支活不过一周**。活过一周，说明任务太大，回去拆。

## 三、提交信息

格式：

```
类型(模块): 做了什么 (#Issue号)
```

| 类型 | 含义 |
|---|---|
| `feat` | 新增功能 |
| `fix` | 修复问题 |
| `docs` | 只改文档 |
| `refactor` | 重构，行为不变 |
| `chore` | 构建、脚本、依赖、配置 |
| `test` | 补测试 |
| `perf` | 性能优化 |

模块名用你们自己的域：`engine` / `portal` / `mcp` / `deploy` / `desktop` / `market` / `docs`。

对比一下：

| 别这么写 | 这么写 |
|---|---|
| `更新` | `feat(mcp): 新增 Pod 日志查询工具 (#12)` |
| `改了点东西` | `fix(portal): 修复登录后跳转白屏 (#15)` |
| `修复bug` | `fix(engine): 预设加载时忽略未知字段 (#17)` |
| `提交` | `docs(deploy): 补充离线镜像导入步骤 (#18)` |

为什么较真这件事？半年后你排查一个线上问题，`git log` 里全是"更新"，等于没有历史。写清楚成本 10 秒，省的是几个小时。

另外两个习惯：

- **一次提交只做一件事**。改了三个不相关的地方，拆成三次提交；
- **提交信息说"做了什么"，不说"改了哪个文件"**。文件列表 Git 自己会记。

## 四、每天的节奏

**开工：**

```powershell
git switch main
git pull
git switch feature/12-mcp-k8s-tools
git merge main          # 分支活了超过两天，每天早上同步一次 main，避免最后集中冲突
```

**收工：**

```powershell
git status              # 看一眼有没有忘加的文件
git add <具体文件>
git commit -m "feat(mcp): ... (#12)"
git push                # 哪怕没写完也推，防止本地硬盘挂掉丢两天工
```

再在 Issue 里补一句"今天做到哪、明天做什么"。这句话比任何进度表都准。

## 五、什么绝对不能进仓库

| 不能进 | 原因 |
|---|---|
| 镜像 tar、交付包 tar.gz / 7z | 动辄几百 MB，一旦进了历史就永久留着，仓库直接废掉 |
| `node_modules`、`dist`、构建产物 | 体积大且可重建 |
| 日志、临时文件、IDE 配置 | 噪音 |
| 真实密钥、密码、token | 泄露即事故，而且删了也在历史里 |
| 内网 IP、拓扑、账号清单 | 密级问题 |
| 生产/客户数据 | 合规问题 |

对应的 `.gitignore` 至少要盖住：

```gitignore
node_modules/
dist/
build/
out/
*.log
*.tar
*.tar.gz
*.tgz
*.7z
*.zip
.env
.env.*
!.env.example
*.pem
*.key
.DS_Store
Thumbs.db
.idea/
.vscode/
```

已经提交进去的大文件怎么办？**不要自己 `git rm` 了事**（历史里还在，仓库依旧是大的）。找负责人一起用 `git filter-repo` 清历史，或者干脆重建仓库。这是必须由一个人统一操作的事。

**补充一条 Windows 专用坑**：仓库里如果有 `.sh` 脚本，Windows 提交时被转成 CRLF，进容器会报 `bad interpreter`。在仓库根加 `.gitattributes`：

```
* text=auto eol=lf
*.sh text eol=lf
*.bat text eol=crlf
*.ps1 text eol=crlf
```

并让所有人执行 `git config --global core.autocrlf false`。

## 六、冲突怎么处理

小白只需要记一种流程，不要碰 `rebase`：

```powershell
git add <冲突文件>          # 手动改完冲突后再 add
git commit -m "chore: 解决与 main 的冲突 (#12)"
git pull                    # 先拉
# 若有冲突：打开文件，搜索 <<<<<<<，保留正确内容，删掉标记行
git add <冲突文件>
git commit
git push
```

判断标准：冲突文件超过 3 个、或者你看不懂别人那段代码的意图，**别硬合**，把两个人叫到一起看。硬合出来的代码通常是对的，但逻辑是坏的。

## 七、版本与 Tag

内网离线交付必须有唯一版本号，否则"你装的是哪个版本"永远说不清。

- 日常开发：不打 tag；
- 每次交付/发布：打一个 tag，`v0.2.0` 或 `v0.2.0-20261128`（带日期便于区分补丁）。

```powershell
git switch main
git pull
git tag -a v0.2.0 -m "DSH 0.2.0 内网交付版"
git push origin v0.2.0
```

交付单、验收单、部署记录里统一写 **tag + commit 短号**（`v0.2.0 / a1b2c3d`）。生产出问题时，这是唯一能精确回到现场的坐标。

## 八、一张速查表

| 我想…… | 命令 |
|---|---|
| 看当前状态 | `git status` |
| 看改了哪些内容 | `git diff` |
| 看提交历史 | `git log --oneline -20` |
| 建并切分支 | `git switch -c feature/12-xxx` |
| 切回 main | `git switch main` |
| 拉最新 | `git pull` |
| 加文件 | `git add 文件名` |
| 提交 | `git commit -m "..."` |
| 推送 | `git push` |
| 首次推新分支 | `git push -u origin feature/12-xxx` |
| 丢弃某个文件的本地改动 | `git restore 文件名` |
| 撤回上一次提交、保留改动 | `git reset --soft HEAD~1` |

⚠️ 这三条是破坏性的，执行前一定问负责人：`git reset --hard`、`git clean -fd`、`git push --force`。
