# 05 新手 Git 实操手册

给完全没用过 Git 的人。照着做一遍，就能走完"接任务 → 提交 → 上评审 → 合并"的全流程。

> 命令都在 PowerShell 里执行。尖括号 `<>` 里的内容换成你自己的。

---

## 第 0 步：装好、配好（只做一次）

检查是否已安装：

```powershell
git --version
```

没有就去 https://git-scm.com/download/win 下载安装，一路默认即可。

配身份（提交记录里会显示，必须配）：

```powershell
git config --global user.name "张三"
git config --global user.email "zhangsan@company.com"
```

Windows 必配的几条（不然中文文件名显示乱码、脚本换行符出错）：

```powershell
git config --global core.quotepath false
git config --global core.autocrlf false
git config --global i18n.commitEncoding utf-8
```

配置凭据（Gitee / Gitea 用账号密码拉代码时会被拒，要改用私人令牌）：

```powershell
git config --global credential.helper manager
```

第一次 push 弹窗时，用户名填账号，密码填**私人令牌（token）**，不是登录密码。令牌在 Gitee「设置 → 私人令牌」里生成，勾选 `projects` 权限。

---

## 第 1 步：克隆仓库（只做一次）

```powershell
cd D:\DoubaoRepo
git clone https://gitee.com/<组织>/<仓库>.git
cd <仓库目录>
```

克隆完先看一眼：

```powershell
git status      # 应该显示 On branch main, nothing to commit
git log --oneline -5
```

---

## 第 2 步：领任务、拉分支

假设 Issue #12 分给你了：

```powershell
git switch main
git pull                              # 一定要先拉，否则基于旧代码开分支
git switch -c feature/12-mcp-k8s-tools
```

确认在正确的分支上：

```powershell
git branch          # 前面带 * 的就是当前分支
```

---

## 第 3 步：写代码，随时看状态

三个命令养成习惯：

```powershell
git status          # 哪些文件被改了、有没有未跟踪的新文件
git diff            # 具体改了哪几行（红色是删，绿色是加）
git diff --stat     # 只看改了哪些文件、各改多少行
```

`status` 里出现你没打算提交的文件（日志、临时文件、本地配置），先别 add，把它加进 `.gitignore`。

---

## 第 4 步：提交

**只加你要提交的文件，别用 `git add .`**（新手用点号，十次有三次会把不该提交的东西带上去）：

```powershell
git add src/mcp/tools.py
git add README.md
git status                     # 再确认一次暂存区里只有该提交的
git commit -m "feat(mcp): 新增 Pod 日志查询工具 (#12)"
```

提交信息格式见 `03-Git分支与提交规范.md`。

---

## 第 5 步：推送

第一次推这条分支：

```powershell
git push -u origin feature/12-mcp-k8s-tools
```

以后同一个分支再推，直接：

```powershell
git push
```

---

## 第 6 步：在网页上提 PR

1. 打开仓库网页，一般会看到顶部黄条提示"刚推送了分支，是否创建 PR"——点它；
2. 源分支选 `feature/12-mcp-k8s-tools`，目标分支选 `main`；
3. 标题写清楚：`feat(mcp): 新增 Pod 日志查询工具`；
4. 描述按模板填：关联 Issue（写 `#12` 会自动变成链接）、做了什么、怎么验证、影响范围；
5. 指定评审人；
6. 提交。

**验证部分一定要写具体**，比如"在测试 VM 上 apply 了 deployment.yaml，调用三个工具均返回 200，日志见附件"，而不是"已自测通过"。

---

## 第 7 步：收到评审意见怎么改

**不要新开 PR。** 在同一个分支上继续改：

```powershell
# 改完文件后
git add <改动的文件>
git commit -m "fix(mcp): 按评审意见补充超时处理 (#12)"
git push
```

PR 会自动带上新提交，评审人页面刷新就能看到。评论里回复一句"已改，见最新提交"，比闷头改完不说强。

---

## 第 8 步：合并之后收尾

合并一般由评审人点。合并后你要做三件事：

```powershell
git switch main
git pull                                  # 拿到合并后的最新代码
git branch -d feature/12-mcp-k8s-tools    # 删本地分支
```

远程分支在网页合并时勾选"删除源分支"即可。然后去 Issue 里补一句部署结果，把状态改成"待验收"。

---

## 每天开工 / 收工的标准动作

**开工（2 分钟）**

```powershell
git switch main
git pull
git switch feature/12-xxx
git merge main        # 分支活了超过两天，每天同步一次，避免最后一次性解决大冲突
```

**收工（1 分钟）**

```powershell
git status
git add <今天的改动>
git commit -m "..."
git push              # 没写完也推，防丢
```

然后去 Issue 写一句：今天做到哪、明天做什么、有没有卡点。

---

## 报错急救表

| 报错 / 现象 | 原因 | 怎么办 |
|---|---|---|
| `! [rejected] ... non-fast-forward` | 远程有你本地没有的提交 | `git pull` 后再 `git push` |
| `CONFLICT (content): Merge conflict in xxx` | 两人改了同一处 | 打开文件，找 `<<<<<<<` `=======` `>>>>>>>`，保留正确内容并删掉标记，然后 `git add` → `git commit` |
| `fatal: not a git repository` | 不在仓库目录里 | `cd` 到仓库根目录 |
| `Authentication failed` | 用了登录密码，或令牌过期 | 用私人令牌；Windows 里「凭据管理器 → Windows 凭据」删掉旧记录再试 |
| `detached HEAD` | 检出到了某个提交而不是分支 | `git switch main` 回到分支 |
| 改到一半发现忘了切分支 | 改动还在工作区 | `git switch -c feature/12-xxx` 会把未提交改动一起带过去，然后回 main 恢复：`git switch main`（若有提交则先 `git log` 确认） |
| 提交错分支了（还没 push） | — | `git switch -c feature/12-xxx`（提交跟过去）；再 `git switch main && git reset --hard origin/main` ⚠️ 会丢弃未提交改动，执行前先问负责人 |
| `remote: error: File xxx is 100.00 MB` | 推了大文件 | `git rm --cached 大文件`，加进 `.gitignore`，再 `git commit --amend` |
| 中文文件名显示成 `\346\265\213...` | 编码设置没配 | `git config --global core.quotepath false` |
| `bad interpreter: /bin/sh^M` | `.sh` 脚本被转成了 CRLF | 仓库加 `.gitattributes`（见 03），并 `git config --global core.autocrlf false` |

**通用兜底**：把完整报错原文复制去搜索，或贴到 Issue 里问。不要凭感觉试破坏性命令。

---

## 三条安全习惯

1. **执行任何命令前先 `git status`**，确认自己在哪个分支、改了什么；
2. **`git reset --hard`、`git clean -fd`、`git push --force` 三条命令，执行前必须问负责人**——它们会真的删东西；
3. **每天 push 一次**。本地硬盘坏了、电脑丢了，代码还在远程，这是 Git 最朴素的保险。

---

## 第一次演练（建议全队都做一遍）

正式干活前，花 20 分钟走一遍：

1. 找仓库里一个 README，改一个错别字；
2. 拉分支 `docs/0-typo-test`；
3. 提交、push、提 PR，标题写 `docs: 修正错别字（演练）`；
4. 让负责人评审合并；
5. 删分支。

这一步的价值：所有人第一次踩坑都发生在无关紧要的改动上，而不是在交付前一天。
