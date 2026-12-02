# 取证 B：`cordis.patch.yml` 加载机制 + profile 闭包形态

- 基线：SRC = `D:\DoubaoRepo\DSHAgent\_probe\dsh-src-0.2.3-alpha.2\`；只读静态核对，未运行测试、未修改任何文件。
- 判定四档：成立 / 部分成立 / 不成立 / 未证实。路径均相对 SRC；行号为当前文件真实行号。
- 取证范围：`packages/boot`、`packages/core`（无独立 patch 加载代码，加载集中在 `packages/boot/app-boot`）、`apps/cli`、`vendor/include`、`packages/util/official-bundles`、`packages/preset`、`packages/bundle`。

---

## 1. 结论表

| # | 断言 | 判定 | 证据（文件:行号 + 逐字摘录 ≤1 行） | 一句话结论 |
|---|---|---|---|---|
| 1 | patch 是单文件还是多层；谁覆盖谁；合并规则 | 成立（多层叠加） | `packages/boot/app-boot/src/profile-context.ts:76-81`：`...readBundlePatches(...), ...(initialProfile?.patches ?? ...), ...(loadOptionalPatches(...home...)), ...context.overlayPaths.flatMap(...)`；`vendor/include/src/patch.ts:167-170`：`for (const [key, value] of Object.entries(overrides)) { target[key] = value }` | 五层叠加：bundle → profile → home → CLI overlay → telemetry；同 id 后写覆盖整 key，非深合并；insert 追加不去重。 |
| 2 | 原生"用户级 patch"是否存在；路径/优先级/合并规则 | 部分成立 | `apps/cli/src/profile-boot.ts:71-72`：`return join(resolveDshHome(), PROFILE_PATCH_FILENAME)`；`profile-context.ts:79`：`...(loadOptionalPatches(binName, join(context.home, PROFILE_PATCH_FILENAME)) ?? [])`；`apps/cli/tests/built-bin.e2e.ts:851-852`：`The home-level user layer ($DSH_HOME/cordis.patch.yml) is live too` / `and outranks the per-profile layer.` | home 级 patch 真实存在，但与 profile 层同名 `cordis.patch.yml`（`$DSH_HOME/cordis.patch.yml`），排在 profile 层之后、优先级高于 per-profile；无独立命名的 user 文件。 |
| 3 | `--patch` 支持几次、可否叠加多份、覆盖顺序 | 成立 | `apps/cli/src/args.ts:76`：`const collect = (value: string, previous: string[] = []): string[] => [...previous, value]`；`args.ts:170`：`.option('--patch <path>', 'extra patch-list overlay applied after the profile layer (repeatable)', collect)`；`packages/boot/hmr/tests/profile.spec.ts:228`：`applies edited --patch overlays above profile and home patches in argv order` | 可重复、多份叠加，argv 顺序；位于 profile 与 home 层之上；overlay 所指文件缺失直接抛错。 |
| 4 | profile 闭包构成；每人一份还是每 profile 一份；有无共享默认 profile | 部分成立 | `packages/boot/app-boot/src/profile.ts:5-8`：`A profile is a directory under `$DSH_HOME/profiles/<name>` holding a `package.json` ... and a `cordis.patch.yml``；`profile.ts:198-217`：initProfile 写 package.json / cordis.patch.yml / pnpm-workspace.yaml；`packages/boot/plugin-manager/src/index.ts:100`：`const RESTORED_FILES = ['package.json', 'pnpm-lock.yaml'] as const` | 每 profile 一份目录；闭包 = 清单+依赖+patch 层+lock+node_modules；发行物只带 bundle 代码与模板 bundle 列表，没有一份所有人挂载的已合成共享闭包。 |
| 5 | "大部分人的插件闭包一样（默认 profile 决定插件集）" | 部分成立（强结论未证实） | `packages/util/official-bundles/src/bundles.ts:14-19`：`web: bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']` / `headless: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless']`；`bundles.ts:58-76`：`OPTIONAL_BUNDLES` 按 profile 开关 | base 核心 roster 在 base-backed 模板间共享属实；但模式 bundle 不同、可选 bundle 按 profile 安装、用户层 patch 可变；源码无"一份默认闭包全员复用"机制，"实际只需几份"未证实。 |
| 6 | bundle 机制；"空根 + bundle patch 叠加 + profile patch"说法准不准 | 部分成立 | `packages/bundle/base/src/index.ts:2-4`：`The package's substance is `cordis.patch.yml`, declared by the `dsh.bundle.patch` manifest field`；`apps/cli/src/profile-boot.ts:79-82`：`The empty entry list every profile tree patches over.` / `[]`；`profile.ts:54-60`：`patch` 可为字符串或有序文件列表 | 空根 + 各 bundle patch（bundles 顺序）+ profile patch 之外，还有 home patch 与 CLI overlay；该说法漏两层，且 config 整值替换而非深合并。 |
| 7 | `cordis.user.yml` 是否既有约定名 | 不成立（零命中） | 全源码检索 `cordis.user` / `cordis.user.yml` / `user.yml` / `.user.`：无 loader 引用；唯一 `user.yml` 命中在 `packages/boot/app-boot/tests/config-dump.spec.ts:61`：`const user = join(dir, 'user.yml')`（测试夹具，显式传入） | 无此文件约定，属设计稿自造；其余 `.user.` 命中均为 `conversation.chat.user.*` 槽位名或 GitHub `pull_request.user.login`。 |
| 8 | "用户覆盖"落地最接近的现成能力 | 成立（有可执行依据） | home 层：`profile-context.ts:79`；per-profile 层：`profile.ts:708-711`；CLI 叠加：`args.ts:170`；bundle 有序 patch 列表：`profile.ts:54-60` | 最接近的是 home 级 `$DSH_HOME/cordis.patch.yml`（机器本地、覆盖全部 profile、高于 per-profile）；备选 per-profile patch 与可重复 `--patch`。 |

---

## 2. 逐项证据明细

### 2.1 加载顺序与合并规则（对应 #1 #6）

- Boot 入口：`apps/cli/src/profile-boot.ts:333` — `const ctx = await boot(NAME, rootConfig, readProfilePatches(NAME, profileContext, composed.profile), ...)`
- 合成函数：`packages/boot/app-boot/src/profile-context.ts:75-86`
  - :77 bundle patches（`readBundlePatches`，按 `dsh.profile.bundles` 顺序，见 `profile.ts:689-707`）
  - :78 profile 自有层（`context.patchPath`）
  - :79 home 层（`join(context.home, PROFILE_PATCH_FILENAME)`）
  - :80 CLI overlay（`context.overlayPaths`）
  - :82-84 telemetry 开关补丁最后 push
- 空根：`apps/cli/src/profile-boot.ts:79-83` — `PROFILE_ROOT_CONFIG` 为 `[]`；`packages/boot/app-boot/src/profile.ts:755-762` `composeEntries` 以 `applyEntryPatches([], ...)` 起手。
- 合并算法：`vendor/include/src/patch.ts`
  - :136 逐补丁按序遍历；:138 `const target = id ? entries.get(id) : undefined`（按 id 定位）
  - :140-151 `insert`：目标 group `target.config.push(...clone)`，否则 `data.push(...clone)`（追加，不去重）
  - :161-163 group 的 `config` 被替换时旧子项先 unmount
  - :167-170 覆盖为 `target[key] = value`（key 级整值写替换，不做嵌套对象深合并）
- 文档口径：`apps/cli/reference/README.md:13` — `Later layers win per row; a patch replaces the targeted row's complete `config` value rather than deep-merging keys, and may insert new rows.`

### 2.2 home 级用户 patch（对应 #2 #8）

- 路径解析：`apps/cli/src/profile-boot.ts:66-73`，`homePatchPath()` 返回 `join(resolveDshHome(), 'cordis.patch.yml')`；home 根解析 `packages/util/home-paths/src/index.ts:135-137`（显式路径 → `$DSH_HOME` → `~/.dsh`）。
- 加载位置：`profile-context.ts:79`，`loadOptionalPatches`：文件不存在视为无层（`packages/boot/app-boot/src/index.ts:533-542` ENOENT → undefined）；存在但不可读 / 不可解析 / 非数组则启动 fail-loud。
- 优先级实证：`apps/cli/tests/built-bin.e2e.ts:836-861`：profile patch 写 `generation: 2`，随后 home patch 写 `generation: home`，最终读盘值为 `home`。
- HMR 同看：`packages/boot/hmr/tests/profile.spec.ts:265-273`。
- 历史沿革：`.agents/notes/archived/feature/2026-07-20-dsh-cli-personal-config.md:14` — 旧 `$DSH_HOME/config.yaml` 个人层已被重定向为 per-profile 与 home 两级 `cordis.patch.yml`。

### 2.3 `--patch` CLI（对应 #3）

- 收集器：`apps/cli/src/args.ts:76`；选项声明：`:170`；空路径报错：`:112-113`。
- 定位：`profile-context.ts:26-27` — `Absolute command-line overlay files in argv order, read on every composition and applied above profile and home patches.`
- 叠加顺序实证：`packages/boot/hmr/tests/profile.spec.ts:228-245`。
- overlay 为必选文件：`packages/boot/app-boot/src/index.ts:553-561`（`loadOverlayPatches` 缺文件抛错，区别于 optional 层）。

### 2.4 profile 闭包形态（对应 #4 #5）

构成（`packages/boot/app-boot/src/profile.ts`）：
- :5-14 目录说明：`$DSH_HOME/profiles/<name>`，`package.json`（出树依赖 + `dsh.profile` 有序 bundles 清单）+ `cordis.patch.yml`。
- :198-217 `initProfile`：写 `package.json`、空 patch 模板、`pnpm-workspace.yaml`。
- :708-711 profile patch 读取。
- 兼容豁免：`packages/boot/app-boot/src/profile-compatibility.ts:10` `compatibility.json`。
- 锁文件：`packages/boot/plugin-manager/src/index.ts:100`、`:970`（`pnpm-lock.yaml` 随插件事务恢复）。
- 目录解析：`profile.ts:165-172` `resolveProfileDir = join(home, 'profiles', name)`。
- 首用模板自举：`profile.ts:733-741`；模板清单 `packages/util/official-bundles/src/bundles.ts:10-26`（acp/web/headless/sdk/sdk-minimal）。
- 应用自有 profile（Desktop 保留档）在共享树之外：`profile.ts:665-671`；`apps/cli/src/profile-boot.ts:236-241` `ResolvedProfileRuntime`。
- 镜像 / 发行物不预合成闭包：`packages/experimental/webworker-packer/src/pack.ts:9-11` — `No composed configuration is packed: the worker host composes the profile's bundle layers from the packages the roster materializes`。

### 2.5 profile / preset / bundle 三分（对应 #5 #6）

- **bundle**：npm 包，manifest 声明 `dsh.bundle.patch`（`profile.ts:8-11`；`packages/bundle/base/src/index.ts:2-5`）；一个 bundle 的 patch 可为单文件或有序文件列表（`profile.ts:54-60`）。
- **profile**：`$DSH_HOME/profiles/<name>`，持 bundle 有序清单 + 自有 patch 层；模板只给 bundle 列表（`bundles.ts:4-7` `ProfileTemplate { bundles }`）。
- **preset**：会话级 agent 子插件预设；`packages/preset/agent-preset/README.md:12` — `Define an Agent's child plugins in ordinary Cordis YAML. Declare several presets and let sessions select one.`；会话选择落盘：`packages/preset/agent-preset-registry/src/session.ts:1-13, 30`（`agent-preset/selected` 事件）；内置预设行示例 `packages/bundle/web-app/presets/standard.patch.yml`（`config.plugins` 列表）。preset 不决定 profile 的 bundle 闭包，只在其上层挂子插件。

### 2.6 `cordis.user.yml` 检索记录（对应 #7）

- 检索式：`cordis\.user`、`cordis\.user\.yml`、`user\.yml`、`\.user\.`；范围 `packages/ apps/ vendor/ scripts/ docs/ .agents/`，排除 node_modules / .git / snapshots / vendor。
- 无任何 loader、配置 schema、README 把 `cordis.user.yml` 作为约定文件名。
- 唯一 `user.yml`：`packages/boot/app-boot/tests/config-dump.spec.ts:61,71,98`，测试夹具显式拼路径并作为 dump 层标签传入，代码不识别该名字。

---

## 3. 被推翻的断言候选

| 设计稿原文说法 | 实际 | 出处 |
|---|---|---|
| S4：用户覆盖走 `<uid>/dsh-config/cordis.user.yml`，叠加在平台默认之上 | DSH 无 `cordis.user.yml` 约定名；现成机器级用户层是 `$DSH_HOME/cordis.patch.yml`（与 profile 层同名），不存在第二个用户文件名 | `profile-boot.ts:71-72`；`profile-context.ts:79`；检索记录 §2.6 |
| S4：叠加顺序"平台默认 → 用户覆盖 → 凭据注入" | 代码实际顺序：bundle 层 → profile patch → home patch → `--patch` overlay → telemetry 开关；凭据解析不在 patch 叠加链路内（B 路未覆盖） | `profile-context.ts:76-84`；`profile-boot.ts:210-215` |
| S4：平台默认 = 镜像内一份 `cordis.patch.yml`，随引擎版本走 | 平台默认由发行物内置各 bundle（base + 模式 bundle）自己的 `cordis.patch.yml` 分层贡献；根配置是空 `[]`，不存在镜像内单独一份平台默认根 patch | `profile-boot.ts:79-83`；`packages/bundle/base/package.json` 的 `dsh.bundle.patch`；`bundles.ts:10-26` |
| S3：大部分人的插件闭包一样（默认 profile），实际只需几份缓存 | base 核心 roster 在 base-backed 模板间共享属实；但闭包 = 模式 bundle + 可选 bundle（按 profile 装）+ profile/home patch，源码无共享默认闭包物化目录；"只需几份"是推断，未证实 | `bundles.ts:14-19,58-76`；`pack.ts:9-11`；`profile.ts:165-172` |
| 闭包"一人一份" | 粒度是每 profile 一份目录；home 根 per 用户；安装作用域包由安装体共享，profile 作用域包在 profile `node_modules` | `profile.ts:165-172`；`profile.ts:317-369`（installation / profile 两 scope） |
| "空根 + bundle patch 叠加 + profile patch" 即全部组合 | 还漏 home 层与 CLI overlay 层；且后层对行 config 是整值替换，不深合并 | `profile-context.ts:79-80`；`patch.ts:167-170`；`apps/cli/reference/README.md:13` |

---

## 4. 未证实 / 卡点

- "按 `(DSH 版本, profile 闭包 hash)` 固化只读层、命中即零成本"：源码无闭包 hash 概念，本路未检索到缓存键 / 物化目录机制；属设计侧新增，不在既有能力内。
- 凭据注入时机与落盘行为（`${credential:REF}`）不在本路 patch / profile 范围，结论留待凭据 / LLM 路取证。
