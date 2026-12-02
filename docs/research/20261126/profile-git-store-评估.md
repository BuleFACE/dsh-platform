# 用轻量 git 仓库存用户 profile · 可行性评估

> 2026-11-26 · 对应工作清单 Q9 的"profile 存储"分支
> 结论先行：**可行，但 git 只能存"声明层"，不能存 `node_modules`。**
> 它不是替代物化器，而是替代"清单存在哪"。

---

## 一、结论拆成三句

1. **git 存声明，pnpm 产物化**。git 里只有 `package.json`、`pnpm-lock.yaml`、patch 文件、脱敏后的插件配置；`node_modules` 由物化器按 lockfile 装出来。
2. **声明目录与物化目录必须分开**。不能让 DSH 直接跑在 git 工作区里，否则运行时文件与 `node_modules` 会污染仓库。
3. **合并逻辑自己做，不要用 `git merge`**。JSON 的文本合并会产生无意义冲突，按"插件名 + 版本"做语义合并更可靠。

这三点成立的话，git 方案与本项目已定的"声明式物化"是同一套东西，只是把存储从 MongoDB 换成 git，上层 API 不用改。

---

## 二、能存什么，不能存什么

| 内容 | 入 git | 说明 |
|---|---|---|
| `package.json`（含 `dsh.profile.bundles`） | ✅ | 插件清单与顺序的唯一载体 |
| `pnpm-lock.yaml` | ✅ | 锁版本，保证物化可复现 |
| profile 层 patch 文件 | ✅ | 插件 `config:` 行写在这 |
| 插件配置（非敏感字段） | ✅ | 可读可 diff |
| 插件配置里的 token / 密钥 | ❌ | 单独加密存储，git 里只留 `tokenRef` 占位 |
| `node_modules/` | ❌ | 见第三节 |
| 会话数据、日志、运行时 state | ❌ | 不属于声明，且随会话变化 |
| 工作区文件 | ❌ | 走工作区存储，与 profile 无关 |

一句话：**git 仓库是"用户想让引擎长什么样"，不是"引擎现在是什么样"。**

---

## 三、为什么 `node_modules` 绝对不能进 git

| 问题 | 量级 |
|---|---|
| 文件数 | 单 profile 数万文件（本地引擎运行时实测 62,899 文件 / 664 MB） |
| 克隆成本 | 新用户 clone 一次几百 MB，模板复用失效 |
| 对象库膨胀 | 每次插件升级整包新增对象，pack 文件只增不减 |
| diff 无意义 | 生成物、二进制、可选依赖，行级 diff 看不出人要看的东西 |
| GC 压力 | 大 repo 的 `git gc` 会周期性卡住服务 |

正确的加速手段是 **pnpm store 的内容寻址 + 硬链**：所有 profile 共享一份 store，同一版本的包在磁盘上只有一份实体。这比"git 存 node_modules"高效一个数量级，且是 pnpm 原生行为。

---

## 四、目录布局：声明与物化分离

```
repos/                          # git 服务端（bare repo，每用户一个）
  u-<uid>.git/
src/                            # 声明目录（git 工作区，检出后只含声明文件）
  u-<uid>/
    package.json                # dsh.profile.bundles
    pnpm-lock.yaml
    cordis.patch.yml            # 插件 config 行
    plugins.json                # 脱敏配置 + tokenRef
    .gitattributes
    .gitignore
home/                           # 物化目录（DSH 真正读的 $DSH_HOME/profiles/<p>）
  u-<uid>/
    package.json                # 由物化器从 src 拷入
    pnpm-lock.yaml
    node_modules/               # pnpm install 产物
```

物化流程：

```
src/u-<uid> --(拷贝声明文件)--> home/u-<uid> --(pnpm install --frozen-lockfile)--> 可运行 profile
                    ↑                                      ↓
               git commit / push                    快照 + 校验 + 失败回滚
```

要点：
- `home/` 不纳入版本控制，随时可删可重建；
- `src/` 只允许平台写入（用户不直接改 git），保证格式统一；
- 两边一致性由物化器保证，不靠人肉同步。

---

## 五、仓库选型（三档，按成本排）

| 档 | 方案 | 优点 | 缺点 | 适用 |
|---|---|---|---|---|
| A | `git daemon` / `git-http-backend` + nginx + htpasswd | 极轻，无额外进程 | 无 Web UI、无 API、无 PR、无权限模型 | 只想存文件 |
| B | **Gitea（SQLite 单文件模式）** | 单二进制、有完整 REST API、SSH/HTTP、权限与审计、Web 可查 diff | 多一个进程（内存 ~100 MB 级） | ✅ 推荐 |
| C | 自研（libgit2 / git CLI + 自建 API） | 完全可控，无外部依赖 | 要自己做鉴权、钩子、GC、并发 | 不值得 |

推荐 B，但**前端永远不直接接触 git**：用户看到的是"我的插件清单"，platform-core 在后面用 Gitea API 或裸仓库读写。git 是实现细节，不是产品概念。

50 人规模下 50 个 repo，每个 repo 每天几条 commit、每条约几 KB 文本，一年对象库也就几十 MB，完全无压力。

---

## 六、六个必须处理的坑

1. **CRLF 会把 diff 打成全文件变更**。Windows 端提交必须 `.gitattributes` 固定 `* text=auto eol=lf`，仓库侧 `core.autocrlf=false`。
2. **DSH 写 `package.json` 可能是紧凑 JSON**。若 `writeProfileBundles` 用无缩进 `JSON.stringify`，行级 diff 就退化成整行变化。解法：提交前用 pre-commit 钩子做 pretty-print（2 空格、数组每项一行），语义不变、diff 可读。**这一条需要实测确认 DSH 的写法。**
3. **不要 `git add -A`**。用白名单 stage：只加 `package.json`、`pnpm-lock.yaml`、patch 文件、`plugins.json`。`.gitignore` 用 `*` + `!` 反选兜底。
4. **非快进 push 就是天然的乐观锁**，但不要把它暴露成"合并冲突"。做法：拒绝 push → 服务端重放用户意图（按插件名 diff）→ 生成新 commit，用户侧只看到"已同步"。
5. **模板升级不要 `git merge`**。模板只用于新用户初始 clone；后续模板迭代由 platform-core 算"新增/移除/升版"三类语义变更，按策略下发，冲突交用户确认。
6. **凭据不入库**。插件配置里的 token 一律替换成 `tokenRef`，真值存加密存储，物化时注入。

---

## 七、这个方案额外带来的好处

| 能力 | 怎么来 |
|---|---|
| 变更检测 | `git diff <last>..HEAD`，或直接比对 blob hash，比轮询数据库可靠 |
| 版本历史与审计 | commit log 天然带"谁、何时、改了什么"，不用另建审计表 |
| 回滚 | `git revert` / 切到旧 commit 再物化，秒级 |
| 新用户初始化 | `git clone --depth 1` 模板 repo，然后物化 |
| 多端同步 | push / pull 语义现成，比自研 revision 协议省事 |
| 离线导入 | 本地先物化 + 生成一个"待同步 commit"，联网后 push（见第八节） |

---

## 八、与"离线装插件"的衔接（对应第 2 点需求）

```
离线：用户拿 .tgz 离线包 → 本地 pnpm add ./pkg.tgz → 改 src/package.json
     → 本地 commit（不 push）→ 物化 → 可用
联网：push 到服务端 → 服务端校验包是否在白名单 → 通过则接受，不通过则拒绝并提示
```

关键约束：**离线装的东西在联网后要被白名单复核**。不在白名单的包，服务端拒绝该 commit，用户侧保留本地可用但标记"未同步/不合规"。这样既不阻断离线工作，也不让白名单形同虚设。

---

## 九、成本与风险

| 项 | 评估 |
|---|---|
| 实现量 | Gitea 部署 + platform-core 的 git 适配层（clone/commit/push/diff 四个动作）+ 物化器改造 |
| 冷启动 | clone 声明文件是毫秒级；真正耗时在 `pnpm install`，靠 store 硬链 + 基础层预置摊薄 |
| 并发 | 单用户多端同时 push → 非快进拒绝 + 服务端重放，无锁竞争 |
| 故障域 | git 服务挂了不影响已在运行的引擎，只影响"改清单"这个动作 |
| 迁移 | 已有 MongoDB 清单可一次性导出为初始 commit，双向可逆 |

**最大风险不是 git，是物化耗时。** 用户装 20 个插件后，首次物化可能要几十秒；这要靠基础层预置 + store 缓存 + 异步任务 + 前端进度来消化，跟 git 选型无关。

---

## 十、建议的验证动作（P1 级，不开工也能先测）

1. 手工造一个含 15 个插件的 `src` 声明目录，`git clone` + `pnpm install --frozen-lockfile` 计时，得到冷/热物化基线。
2. 确认 DSH `writeProfileBundles` 输出的 `package.json` 是否 pretty-print；若不是，验证 pre-commit 格式化的可行性。
3. 在测试 VM（192.168.66.10）起一个 Gitea SQLite 实例，跑通 clone → 改 → push → 非快进拒绝 → 重放 的闭环。
4. 验证 pnpm store 硬链在 3 个 profile 间的实际磁盘占用（对比不共享的基线）。

四项都过，再决定是否把 `user_plugin_lists` 的存储后端切到 git；任何一项不过，退回 MongoDB + revision 方案，上层设计不受影响。
