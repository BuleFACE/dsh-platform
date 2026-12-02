# 取证 C：插件加载器 + pnpm 布局 + native 依赖

> 取证范围：DSH 0.2.3-alpha.2 源码与 `研究记录-20261126\` 既有文档；只读，未修改任何文件。
> 路径缩写：`SRC` = `D:\DoubaoRepo\DSHAgent\_probe\dsh-src-0.2.3-alpha.2\`；`REC` = `D:\DoubaoRepo\DSHAgent\研究记录-20261126\`。
> 判定四档：成立 / 部分成立 / 不成立 / 未证实。

## 1. 插件加载方式：标准 ESM 还是自研 loader / manifest 扫描

| 断言 | 判定 | 证据（文件:行号 + 逐字摘录 ≤1 行） | 一句话结论 |
|---|---|---|---|
| 插件条目由配置清单（manifest/bundles）扫描生成 | 成立 | `SRC\packages\boot\app-boot\src\profile-plugins.ts:66-69` `const manifest = readProfileManifest(...)` / `join(location.profileDir, 'node_modules', name)`；`SRC\vendor\loader\src\config\entry.ts:266` `moduleNamespace = await this.parent.tree.import(this.options.name, this.getOuterStack)` | 激活名单来自 profile `package.json` 的 dependencies + `dsh.profile.bundles`，经 Loader entry tree 逐条挂载。 |
| 模块本体走自研模块格式加载器 | 不成立 | `SRC\vendor\loader\src\index.ts:85` `public internal = ModuleLoader.fromInternal()`；`SRC\vendor\loader\src\internal.ts:131` `export function fromInternal(): ModuleLoader \| undefined {`；`SRC\vendor\loader\src\internal.ts:136` `requireInternal('internal/modules/esm/loader')?.getOrInitializeCascadedLoader()` | 加载器复用 Node 内部 ESM Loader，未实现自研模块解析/格式机制。 |
| 最终 import 是标准 ESM `import()` | 成立 | `SRC\vendor\loader\src\config\tree.ts:245` `return await this.ctx.loader.internal.import(name, parent, {})`；`:248` `return await import(/* @vite-ignore */new URL(name, this.ctx.baseUrl).href)`；`:261` `return await import(/* @vite-ignore */ url)` | 三条退路（internal.import / 相对 URL 动态 import / resolve 后动态 import）全是 Node 原生 ESM 链路。 |

## 2. 解析根在哪

| 断言 | 判定 | 证据（文件:行号 + 逐字摘录 ≤1 行） | 一句话结论 |
|---|---|---|---|
| 从 `$DSH_HOME/node_modules` 统一解析 | 不成立 | `SRC\packages\boot\app-boot\src\profile.ts:171` `return join(home, PROFILES_DIR, name)`；`SRC\...\profile-plugins.ts:69` `join(location.profileDir, 'node_modules', name)` | profile 插件落在 `$DSH_HOME/profiles/<name>/node_modules`，不是 home 根下的单一 `node_modules`。 |
| 解析锚点：安装目录优先，profile 目录次之 | 成立 | `SRC\packages\boot\app-boot\src\profile.ts:654` `for (const anchor of [installAnchor, join(profileDir, 'package.json')]) {`；`:640-643` 注释 `installation anchor first, then the profile directory` / `always comes from the same installation as the running dsh` | bundle/内置件优先从运行中的 DSH 安装目录解析，profile-local 副本仅作 fallback。 |
| 拦截层按 profile 父目录的 `node_modules` 定位 | 成立 | `SRC\packages\boot\app-boot\src\profile-resolution\resolver.ts:221-226` `computeProfileLayer` / `nativeAfter: join(profileParent, 'package.json'),`；`:232-239` `findInterceptionLayer` | 裸包请求先在 profile 层拦截，miss 后沿 Node 原生链向上到 installation 锚点。 |
| 宿主 `require.resolve` 链直接参与主解析 | 部分成立 | `SRC\...\resolver.ts:276` `for (const searchPath of createRequire(parent).resolve.paths(name) as string[])`；`SRC\...\compatibility-preflight.ts:37-38` `An embedder without the package service falls back to Node's own lookup` | require.resolve.paths 仅用于探目录/无 pluginPackages 宿主回退，主路径是拦截层 + Node 原生解析。 |

## 3. 符号链接容忍度（realpath / preserveSymlinks / lstat）

| 断言 | 判定 | 证据（文件:行号 + 逐字摘录 ≤1 行） | 一句话结论 |
|---|---|---|---|
| 启动参数带 `--preserve-symlinks` | 不成立 | 全 `SRC\packages` 检索 `preserveSymlinks\|preserve-symlinks` 无命中（仅 execArgv/`--expose-internals` 相关行） | 未设置保留软链，Node 默认按 realpath 解析。 |
| 解析层主动 realpath 规范化 | 成立 | `SRC\...\resolver.ts:187` `return realpathSync(path)`；`:190` `return resolve(path)`（目录未物化时回退）；`:177` `const native: unknown = Reflect.get(realpathSync, 'native')` | 目录身份先取 JS realpath，再补 native realpath 拼写。 |
| 身份按 realpath 去重 / 比对 | 成立 | `SRC\...\resolver.ts:392` `return canonicalPath(left) === canonicalPath(right)`；`:483` `if (current.realDir === canonicalPath(next.packageDir)) continue`；`:489-490` `sameResolution(current.declarer, next.declarer)` / `current.version !== next.version` | 同包判定与热更替换均按 realDir + declarer + version 比对，软链路径不参与身份。 |
| 跨层 realpath 落到只读层之外导致加载失败 | 未证实 | `SRC\...\resolver.ts:888` 注释 `Node's last real-path step, for routed and native requests alike, may follow a link it resolved earlier`；`SRC\...\resolver.ts:448-455` `MovedDirectories.relocate` 仅处理链接目标移动 | 代码只覆盖「链接目标移动」的重定位；只读层/跨层 realpath 逃逸路径未见专门处理，无实测结论。 |

## 4. 只读层里 symlink / pnpm 元数据能否存活

| 断言 | 判定 | 证据（文件:行号 + 逐字摘录 ≤1 行） | 一句话结论 |
|---|---|---|---|
| 运行时依赖写 `.modules.yaml` / `.pnpm/lock.yaml` / `node_modules/.cache` | 不成立 | `SRC\packages\boot\app-boot\src` 检索 `.modules.yaml\|lock.yaml\|\.cache` 无运行时代码命中；唯一 `.modules.yaml` 出现在夹具 `SRC\packages\boot\app-boot\tests\linked-resolution-matrix.spec.ts:353` `nodeLinker: isolated\nvirtualStoreDir: .pnpm` | 这些是 pnpm install 期产物；DSH 启动/加载路径不读写它们。 |
| 加载器首次解析会向 profile 范围写 helper 文件 | 成立 | `SRC\vendor\loader\src\resolve.ts:79` `const dir = path.join(scope, '.cordis')`；`:82-84` 写 `.gitignore` / `resolve.mjs`；`:86` `// Read-only filesystems are legitimate; the caller falls back to a native \`import()\`.` | 只读挂载下写 helper 失败被 catch，回退原生 `import()`，不会硬失败。 |
| DSH profile 默认 pnpm 布局是 isolated 软链布局 | 不成立 | `SRC\packages\boot\app-boot\src\profile.ts:184-189` `packages: [.]` / `nodeLinker: hoisted` / `autoInstallPeers: false`；`:180-183` 注释 `hoisted linker gives out-of-tree plugins a flat node_modules` | 默认 hoisted 扁平 `node_modules`，不是 `.pnpm/<pkg>@<ver>` + 顶层软链的 isolated 布局。 |
| profile 目录在初始化时即写清单/补丁/pnpm 配置 | 成立 | `SRC\...\profile.ts:211` `writeFileSync(manifestPath, ...)`；`:214` 写 patch 模板；`:216` `writeFileSync(workspacePath, PROFILE_PNPM_WORKSPACE)`；`SRC\...\profile-compatibility.ts:124` `await mkdir(profileDir, ...)`、`:139` `writeFileAtomic(filename, ...)` | 这些写都落在可写 profile 层（清单/兼容性豁免），不在只读 `node_modules` 内。 |

## 5. native / 预编译二进制依赖盘点（package.json + lock 双证）

> 源码内存在 `SRC\pnpm-lock.yaml`（lockfile 版本 9.0），可同时核对 manifest 与锁。未发现 `keytar`、`better-sqlite3`、`sqlite3` 绑定、独立 `onnxruntime` 包命中。

| 依赖 | 判定 | 证据（文件:行号 + 逐字摘录 ≤1 行） | 用途 / 形态 |
|---|---|---|---|
| `node-pty@1.2.0-beta.15` | 成立 | `SRC\packages\subprocess\subprocess-local\package.json:58` `"node-pty": "1.2.0-beta.15"`；`SRC\pnpm-lock.yaml:27` `node-pty@1.2.0-beta.15: 9d30...`；`:35275` 依赖 `node-addon-api: 7.1.1` | 终端/子进程伪终端；锁内仅列 node-addon-api 头文件依赖，二进制走 prebuilds（见 E1:455）。 |
| `@vscode/ripgrep@^1.18.0` | 成立 | `SRC\packages\util\ripgrep\package.json:33` `"@vscode/ripgrep": "^1.18.0"`；`SRC\packages\fs\tool-fs-search\package.json:68` 同；`SRC\pnpm-lock.yaml:24439` `@vscode/ripgrep-linux-arm64@1.18.0` 等 12 个平台包 | 文件搜索 spawn 的 rg 可执行文件，按 platform-arch 分包。 |
| `sharp@0.35.5`（`@img/sharp-*` + libvips） | 成立 | `SRC\packages\attachment\attachment-local\package.json:43` `"sharp": "0.35.5"`；`SRC\apps\desktop\package.json:82`、`SRC\apps\web\package.json:65`、`SRC\packages\experimental\cua\package.json:142` 等；`SRC\pnpm-lock.yaml:22518-22670` `@img/sharp-darwin-arm64...@0.35.5` | 图像读写；N-API 预编译平台包 + wasm 兜底。 |
| `koffi@3.1.1`（`@koromix/koffi-*`） | 成立 | `SRC\packages\session\session-persistence-sqlite\package.json:54` `"koffi": "3.1.1"`；`SRC\packages\fs\fs-local\package.json:41`；`SRC\packages\host\directory-picker-native\package.json:42`；`SRC\packages\subprocess\win32-process\package.json:38`；`SRC\pnpm-lock.yaml:22706-22776` | FFI 运行时（SQLite/Win32 对话框/进程等），按平台分包的原生 `.node`。 |
| `@deepseek-ai/node-addon-system`（自研 N-API） | 成立 | `SRC\native\system\packages\entry\package.json:5` `Prebuilt system primitives: a Linux Landlock launcher and asynchronous POSIX flock`；`:40-45` 四个平台 optionalDependencies；消费方 `SRC\packages\sandbox\sandbox-local\package.json:43`、`SRC\packages\session\session-persistence-sqlite\package.json:52` 等 | landlock 启动器 + flock，按 linux-x64/arm64、darwin-x64/arm64 出平台包。 |
| `sherpa-onnx-node@1.13.8` | 成立 | `SRC\packages\experimental\speech-to-text-sensevoice\package.json:44` `"sherpa-onnx-node": "1.13.8"`；`SRC\pnpm-lock.yaml:28005` `sherpa-onnx-linux-arm64@1.13.8`、`:28010` `linux-x64`、`:27995` `darwin-arm64` 等 | 本地语音转写；experimental 包，平台包按 OS/arch 拆分。 |
| `esbuild@^0.28.2` | 部分成立（非运行时） | `SRC\packages\boot\hmr\package.json:53` 位于 `devDependencies`；`SRC\packages\boot\hmr\src\error.ts:2` `import type { BuildFailure } from 'esbuild'`（类型引用） | 仅构建/类型用途，不在运行闭包加载；`vendor\hmr\package.json:57` 同列。 |
| `node-addon-require-builtin` | 成立 | `SRC\apps\cli\package.json:102`、`SRC\vendor\loader\package.json:34`、`SRC\packages\boot\app-boot\package.json:43`、`SRC\packages\boot\hmr\package.json:46`；E1:454 列其 `napi-v9.node` | 触达 Node 内部模块的 N-API 包装件，随平台 `.node` 分发。 |

## 6. 与 U10（打包二进制盘点）的关系

| 断言 | 判定 | 证据（文件:行号 + 逐字摘录 ≤1 行） | 一句话结论 |
|---|---|---|---|
| U10 已覆盖：`tool-fs-search` 走 subprocess 跑 ripgrep | 成立 | `REC\架构变更影响复核-20261127.md:237` `` `tool-fs-search` 已确认走 `ctx.subprocess` 跑 `@vscode/ripgrep` ``；`REC\分层说明-20261127.md:654` `直连 \`ctx.subprocess.spawn()\` 跑 \`@vscode/ripgrep\`` | ripgrep 执行器侧自备已列入待办映射项（复核 :286 `resolveExecutable 映射 ripgrep`）。 |
| U10 待查：`ptc-runtime-node`、`image-offload`、`office-kit` | 成立（事实） | `REC\架构变更影响复核-20261127.md:237` `同类待查：\`ptc-runtime-node\`（可能 spawn Node）、\`image-offload\`、\`office-kit\`（可能调 LibreOffice）`；`REC\分层说明-20261127.md:1386` N9 同列 | 这三类是否直连 child_process 未完成盘点。 |
| U10 总体状态：未完成、仍开放 | 成立 | `REC\架构变更影响复核-20261127.md:237` **未完成盘点**；`REC\一致性评审-20261127.md:232` `U10 打包二进制盘点 \| :204-206 \| **仍开放**` | 清单未收口，执行器侧二进制分包方案未定。 |
| 本轮源码新核到、U10 文字清单未显式列出的原生件 | 成立（补充事实） | 见第 5 节：node-pty、sharp、koffi、node-addon-system、sherpa-onnx 平台包、node-addon-require-builtin；旁证 `REC\E1-Electron40升级可行性-验证记录.md:452-458` 已二进制扫描 sharp/koffi/require-builtin/node-pty `.node` 与 OpenConsole.exe/conpty.dll | E1 的闭包二进制扫描覆盖了一部分，但 U10 文档正文的待查名单未纳入这些 N-API/FFI 件。 |
| ARM64 平台包缺位 | 未证实（挂待验） | `REC\会话存储与执行器可行性-验证记录-20261127.md:600` `本树无 \`node_modules\`，未核验其 optionalDependencies 是否提供 \`linux-arm64\` 的 rg`；`:738` `本地快照仅含 \`node-addon-system-linux-x64\`，未见 linux-arm64 平台包`；`:823` 同列两项 | 麒麟/鲲鹏真机上 ripgrep 与 landlock 启动器平台包是否齐备，需目标架构镜像内实测。 |

## 7. "装插件不该在登录路径上"——登录路径实际做了什么

| 断言 | 判定 | 证据（文件:行号 + 逐字摘录 ≤1 行） | 一句话结论 |
|---|---|---|---|
| 进程启动路径自动跑 `pnpm install` / 物化 | 不成立 | `SRC\packages\boot\app-boot\src` 内无 execa/pnpm/spawn install 调用；pnpm 执行在 `SRC\packages\boot\plugin-manager\src\operations.ts:6` `import { execa } from 'execa'`、`:192` `await execa(options.command ?? 'pnpm', [...])`，由插件安装操作触发 | 启动只解析清单并发布运行时拦截层；装/更插件是 plugin-manager 的显式操作，不在 boot 路径。 |
| 启动时做链接/解析校验（缺失即报错提示安装） | 成立 | `SRC\packages\boot\app-boot\src\profile.ts:513` `// A declared-but-uninstalled dependency cannot be loader-visible`；`:659-660` 报错文案 `run 'dsh plugin --profile <name> install' if its dependency is not installed`；`SRC\...\resolver.ts:829` `installRuntimeInterception(resolution)` | 启动做清单读取与解析拦截发布；缺包给诊断文案，不自动补装。 |
| 17–24 s 是每次登录的物化耗时 | 不成立 | `REC\base引擎实施方案-20261127.md:204` `profile 物化（pnpm install） \| **17–24 s**`；`:212` `17–24 s 的物化与 Pod 生命周期无关，只跟「PVC 里有没有 \`node_modules\`」有关`；`:213` `只要 PVC 持久且不删，每个用户一辈子只付一次` | 该数字是首次（PVC 无 node_modules）物化代价；已物化后登录不重复付。 |
| 每次登录/启动的插件加载耗时 | 部分成立 | `REC\base引擎实施方案-20261127.md:203` `Node 起进程 + 加载 101 插件 \| 1.5–3 s`；`:187` `设备上线注册即预起实例` | 登录预起路径上的加载段是 1.5–3 s 的 Node 起程 + 插件 import，不含 pnpm 物化。 |
| 实测物化数字（冷/热） | 成立 | `REC\V1-物化耗时与git存储-验证记录.md:16` `冷：clone 0.368s + install 23.324s = **23.692s**；热：... install 16.790s = **17.140s**`；`:22-23` `node_modules 34,083,382 B（32.50 MiB）/ 4194 文件`；`:66` 样例 `nodeLinker: hoisted` | 实测瓶颈在 install 链接/解析而非 clone；样例布局同为 hoisted。 |
| seed 预置可把首次物化压到 1–2 s | 成立（方案口径，非源码事实） | `REC\base引擎实施方案-20261127.md:227` `cp -a /opt/dsh-seed/... 34 MB、4194 文件，本地盘 1–2 s`；`:229` `用户装插件时在这份基础上增量 \`pnpm add\`` | 首启靠镜像 seed 拷贝；增量装插件仍走内网 pnpm add。 |

## 8. S3 三层："按 `(DSH 版本, profile 闭包 hash)` 缓存预构建只读层"能否落地

| 断言 | 判定 | 证据（文件:行号 + 逐字摘录 ≤1 行） | 一句话结论 |
|---|---|---|---|
| DSH 原生具备"按版本 + 闭包寻址"的缓存概念 | 不成立 | `SRC\packages\boot\plugin-manager\src` 检索 `createHash\|sha256\|cacheKey\|closure\|lockfileHash\|manifestHash` 无闭包缓存命中；`SRC\...\resolver.ts:487-490` 替换判定仅比较 `realDir` / `declarer` / `version` / `scope` | 代码内没有内容哈希寻址或分层缓存键；身份维度是包名 + 版本 + declarer + realDir。 |
| 闭包输入（profile `package.json`）在盘上可得 | 成立 | `SRC\packages\boot\app-boot\src\profile.ts:205-210` manifest `name/private/dependencies/dsh.profile.bundles`；`:211` 落盘 `package.json` | 可作为外部计算闭包 hash 的输入之一。 |
| 闭包输入（`pnpm-lock.yaml`）运行时被读取 | 不成立 | `SRC\packages\boot\app-boot\src` 检索 `pnpm-lock\|lockfile` 0 命中；锁文件仅在安装操作中作为快照/恢复对象：`SRC\...\plugin-manager\src\index.ts:100` `const RESTORED_FILES = ['package.json', 'pnpm-lock.yaml'] as const` | 启动解析不消费 lockfile；闭包锁一致性不在运行时校验。 |
| 闭包 hash 可由锁文件/清单派生 | 未证实 | 源码未见对 `pnpm-lock.yaml` 或 manifest 取摘要的实现；`REC\E2-profile闭包裁剪-验证记录.md:141-156` 闭包由外部脚本 `closure.mjs` 静态展开（376 包 / 41,023 文件） | 哈希只能在打包/构建侧另算，DSH 运行时不提供该能力。 |
| 发行物快照布局：扁平、无软链 | 成立（旁证） | `REC\E2-profile闭包裁剪-验证记录.md:138` `顶层为扁平 npm 式 \`node_modules\`，另有 58 个嵌套 \`node_modules\` 目录；**0 个 symlink**` | 已打包快照与 hoisted 口径一致，不是 isolated 软链 store 布局。 |

## 被推翻的断言候选

1. **"content-addressable store + 硬链接，创建 `node_modules` 只是建目录加链接指针，秒级"** —— 与实测矛盾：冷物化 install 23.324 s / 热 16.790 s（`REC\V1...:16,22-23`），瓶颈在 pnpm 链接与解析；且 DSH profile 默认 `nodeLinker: hoisted`（`SRC\profile.ts:187`），并非 store + 顶层硬链指针模型。硬链穿透在共享 store 下实测成立（`REC\V1...:18,25` 同 inode），但"秒级建链接"无证据支持。
2. **"native 依赖每 Pod 真装"** —— 部分被源码打包模型推翻：sharp / koffi / ripgrep / node-pty / node-addon-system / sherpa 均以预编译平台包或 prebuilds 形式随闭包分发（`REC\E1...:452-458`；`SRC\pnpm-lock.yaml` 各 `@img/sharp-*`、`@koromix/koffi-*`、`@vscode/ripgrep-*` 平台条目），E1:466 明确"闭包内未发现 `build/Release` 现场编译产物"。残留风险：linux-arm64 部分平台包缺位未判定（`REC\会话...:600,738,823`）；node-pty 锁内未见独立 prebuild 平台包条目，其离线可用性需按目标 arch 复核。
3. **"pnpm isolated 布局的 `.pnpm/<pkg>@<ver>` 软链 + 顶层 symlink 可直接挂只读层"** —— 前提口径不符：DSH 默认 hoisted 扁平布局（`SRC\profile.ts:180-189`）；isolated 软链布局仅出现在测试夹具（`SRC\...\linked-resolution-matrix.spec.ts:353`）。只读层下运行时不写 pnpm 元数据，但加载器会尝试写 `.cordis/resolve.mjs`，靠只读回退兜底（`SRC\vendor\loader\src\resolve.ts:79-88`）。
4. **"按 `(DSH 版本, profile 闭包 hash)` 寻址三层缓存"** —— DSH 代码无原生 hash 寻址/分层缓存键（见第 8 节）；该缓存层需在打包侧自行由 `package.json` + `pnpm-lock.yaml` 派生，运行时只按包名/版本/declarer/realDir 比对，不识别外部缓存键。
