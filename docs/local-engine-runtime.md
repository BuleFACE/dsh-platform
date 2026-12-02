# 本地引擎运行时（Windows 本机 dsh）工程文档

> 适用范围：在 Windows x64 本机以便携 Node 拉起从引擎镜像抽出的 `@deepseek-ai/dsh` 发行物，经 `engine-bridge` → `platform-core` 门面形成一条回环本地栈；覆盖脚本栈（`scripts\local-engine\`）与桌面壳自管栈（`packages\desktop` 的本地引擎段）两种形态。
>
> 证据基线：`_probe\local-engine-20261125\`（已被 `.gitignore:9` 的 `_probe/` 规则覆盖，不入库）；运行时清单 `runtime\dsh-manifest.json`；源码契约见 `packages\engine-bridge\src\config.ts`、`packages\desktop\src\local-engine-env.ts`、`packages\desktop\src\local-engine-manager.ts`、`scripts\local-engine\common.ps1`。
>
> 口径：本文所有版本、文件数、字节、sha256、端口、用例数均回上述清单 / 源码 / 证据文件复核；未达成项与分叉在 §10、§11 单列，不在正文含糊带过。本文不写任何密钥或令牌明文；`config\*.local.env` 只提键名。

## 1. 运行时来源与布局

### 1.1 来源镜像与抽取口径

| 项 | 值 | 证据 |
|---|---|---|
| 来源镜像 tag | `192.168.66.10:30002/myapps/deepseek-harness:devtools-min-0.2.1-rc.3` | `runtime\dsh-manifest.json` → `source.imageTag` |
| 镜像 repo digest | `sha256:1a884554dca52d4d62754a4d2f0ab916e396149d0c6a242566d69c4b2b8b2f32` | `source.repoDigest` |
| 镜像 imageId | `sha256:027c87c416e87599e103adb4e21fcd547a158d3941834d0136f9a2b57de95ceb` | `source.imageId` |
| 镜像内 Node | v24.22.1 | `source.imageNodeVersion` |
| 镜像内抽取路径 | `/usr/local/lib/node_modules/@deepseek-ai/dsh` | `source.sourcePathInImage` |
| 抽取时间 | 2026/11/25 21:43:31 | `source.extractedAt` |
| 包名 / 版本 | `@deepseek-ai/dsh` / `0.2.1-rc.3` | `product`、`runtime\dsh\VERSION`、`runtime\dsh\package.json` |
| 发行物文件数 / 解压字节 | 62,899 文件 / 664,054,591 B | `counts`；本机磁盘复算一致 |
| 入口 | `runtime\dsh\lib\bin.js`（纯 JS，shebang `#!/usr/bin/env node`，魔数 `23 21`，非 ELF） | `product.entry`；文件头复核 |
| 归档 | `runtime\dsh-0.2.1-rc.3.tar.gz`，148,496,012 B；sha256 `57e7af3f5c0218754157660f72d42ae90deb3f0815991092cd3c976b62c00093` | `.tar.gz.sha256` 旁车 |
| 清单 | `runtime\dsh-manifest.json`，13,312,028 B（逐文件 size/sha256、来源 tag/digest、排除清单、win32 替换分包） | 文件复核 |
| 便携 Node（本机） | `D:\DoubaoRepo\tools\node-v24.11.0-win-x64\node.exe`，v24.11.0；与镜像内 v24.22.1 小版本不同，运行时未做 ABI 强绑定（纯 JS 入口 + NAPI v9 预编译件） | `runtime\README.md`；`runtime\manifest.runtime.localNodeVersion`；`node -v` 复核 |

### 1.2 目录布局

```text
D:\DoubaoRepo\DSHAgent\runtime\
├── dsh\                                   # 发行物本体（62,899 文件 / 664,054,591 B）
│   ├── lib\bin.js                          # CLI 入口（node 直接加载，不走 Linux 软链）
│   ├── config\patch.yml                    # provider / baseURL / model / apiKeyEnv 键名路由
│   ├── node_modules\...                    # 发行物依赖（含已安装的 win32 原生分包）
│   ├── package.json
│   └── VERSION                             # 0.2.1-rc.3
├── dsh-manifest.json                       # 逐文件 sha256 + 来源 + 排除/替换清单
├── dsh-0.2.1-rc.3.tar.gz                   # 归档（148,496,012 B）
├── dsh-0.2.1-rc.3.tar.gz.sha256            # 归档旁车校验值（88 B）
├── README.md                               # 调用形态与复核命令（3,633 B）
├── .dsh-home\                              # 运行态：DSH_HOME 覆盖目录（不随发行物清单）
└── .tmp\                                   # 运行态：TEMP/TMP/TMPDIR 隔离目录（不随发行物清单）
```

- `runtime\` 整目录被 `.gitignore:45` 忽略，不入库；`.dsh-home\`、`.tmp\` 是首跑后生成的状态目录（实测 `.dsh-home\` 19 文件 / 130,004 B，`.tmp\` 6 文件 / 791,988 B），随包分发时不带，目标机首跑自建。
- `patch.yml` 只含 provider / baseURL / model / `apiKeyEnv` 键名，无 Linux 绝对路径，未按 Windows 布局改写任何键；`apiKeyEnv` 仍为 `DOUBAO_API_KEY`，凭据只走进程环境（manifest `patchConfig`）。

### 1.3 排除清单（9 项）及原因

| # | 排除路径 | 原因（Win32 不可用 / 不适用） | 替换 / 处置 | 受影响能力 |
|---|---|---|---|---|
| 1 | `node_modules\@img\sharp-linux-x64\` | Linux x64 sharp NAPI 绑定（`sharp-linux-x64-0.35.5.node`，415,112 B），Win32 不可加载 | `@img/sharp-win32-x64@0.35.5`（已安装） | 附件图片元数据 / 预览（lazy 加载，非 headless 启动路径） |
| 2 | `node_modules\@img\sharp-libvips-linux-x64\` | Linux libvips 动态库 `libvips-cpp.so.8.18.7`（18,699,288 B），Win32 不可加载 | 由 `@img/sharp-win32-x64@0.35.5` 自带 libvips dll | 同上 |
| 3 | `node_modules\@koromix\koffi-linux-x64\` | Linux FFI 绑定（glibc 1,150,432 B / musl 1,210,360 B），Win32 不可加载 | `@koromix/koffi-win32-x64@3.1.1`（已安装） | Win32 进程枚举 / Job Object（lazy，仅 Win32 原生操作路径） |
| 4 | `node_modules\@vscode\ripgrep-linux-x64\` | Linux ELF 可执行 `rg`（5,728,032 B），Win32 不可执行 | `@vscode/ripgrep-win32-x64@1.18.0`（`rg.exe`，已安装） | 文件内容搜索工具（lazy 动态 import） |
| 5 | `node_modules\@deepseek-ai\node-addon-system-linux-x64\` | Linux Landlock 启动器 + POSIX flock 原生 `system.node`（glibc 17,360 B / musl 17,960 B）；上游未发布 win32 分包 | 无对应 Windows 分包；flock 调用点已被 try/catch 容忍；Landlock 沙箱在 Win32 由 pwsh 沙箱 profile 守卫接管 | Linux 沙箱强制隔离（Win32 不适用） |
| 6 | `node_modules\node-addon-require-builtin-linux-x64-gnu\` | Boot 路径 NAPI 内置模块访问绑定（`linux-x64-gnu-napi-v9.node`，295,392 B），Win32 不可加载 | `node-addon-require-builtin-win32-x64-msvc@0.1.9`（已安装） | 模块解析器内置接口（headless 启动路径，必需） |
| 7 | `node_modules\sherpa-onnx-linux-x64\` | 实验性语音识别 STT：`libonnxruntime.so` 27,026,609 B、`libsherpa-onnx-c-api.so` 5,116,576 B、`libsherpa-onnx-cxx-api.so` 261,840 B、`sherpa-onnx.node` 974,496 B；不在 headless 默认工具栈 | 未安装；备用 `sherpa-onnx-win-x64@1.13.8`，仅启用语音输入时按需补 | 语音转文字（实验性，默认禁用） |
| 8 | `node_modules\node-pty\prebuilds\linux-x64\`、`linux-arm64\`、`darwin-x64\`、`darwin-arm64\` | Linux/macOS pty.node 与 spawn-helper 原生终端绑定 | 保留 node-pty 自带 win32-x64、win32-arm64 ConPTY prebuilds | 伪终端（仅终端子进程场景） |
| 9 | `node_modules\.bin\` | npm 符号链接 shim（Linux symlink），Windows 下不生成 | 不需要；桥直接以 node 加载 `lib/bin.js`，shim 不被使用 | CLI 命令名软链（不影响 spawn 调用） |

### 1.4 win32 替换分包明细（清单 `win32Replacements`）

| 包 | 版本 | 后端 | 已安装路径 | tarball shasum |
|---|---|---|---|---|
| `node-addon-require-builtin-win32-x64-msvc` | 0.1.9 | napi-v9 | `node_modules\node-addon-require-builtin-win32-x64-msvc` | `cca15f9e6f413363eacf2c12440e5a6f540c0c42` |
| `@koromix/koffi-win32-x64` | 3.1.1 | napi | `node_modules\@koromix\koffi-win32-x64` | `584455952106e264aab69a0720511dce818ae9cb` |
| `@vscode/ripgrep-win32-x64` | 1.18.0 | `rg.exe` | `node_modules\@vscode\ripgrep-win32-x64` | `3a87411620f66314f352d098b8753e5bb2e94b36` |
| `@img/sharp-win32-x64` | 0.35.5 | napi + libvips dll | `node_modules\@img\sharp-win32-x64` | `1785356b8cb396e58430e03865281280acb818b1` |

原生件扫描口径（本机磁盘逐文件读头两字节复核）：包内 **ELF 0 个**；**PE 18 个**，分布如下：

| 类别 | 文件 | 数量 |
|---|---|---|
| sharp-win32-x64 | `lib\libvips-42.dll`（19,018,240 B）、`lib\libvips-cpp-8.18.7.dll`（333,312 B）、`lib\sharp-win32-x64-0.35.5.node`（443,904 B） | 3 |
| koffi-win32-x64 | `win32_x64\koffi.node`（1,042,944 B） | 1 |
| ripgrep-win32-x64 | `bin\rg.exe`（5,429,760 B） | 1 |
| require-builtin win32 | `prebuilt\win32-x64-msvc-napi-v9.node`（343,552 B） | 1 |
| node-pty ConPTY（x64 + arm64 各一套，含 third_party） | `conpty.node`、`conpty_console_list.node`、`conpty\conpty.dll`、`conpty\OpenConsole.exe` | 12 |

## 2. 启动顺序与就绪判据

### 2.1 链路总览

```text
桌面壳（Electron，packages\desktop）
  └─ 本地引擎段启用时：ensureStarted()
       ├─ ① engine-bridge（回环端口 8102，壳自管 / 8101，脚本栈）
       │     └─ spawn 本机便携 node ──> runtime\dsh\lib\bin.js（headless，patch.yml，stdin 收任务）
       └─ ② platform-core 门面（回环端口 3112，壳自管 / 3111，脚本栈）
             resolver=static，adapter=dsh-bridge，baseUrl=http://127.0.0.1:<桥端口>，scheduler URL 显式置空
```

- 脚本栈：`pwsh scripts\local-engine\start.ps1`（桥 8101 + 门面 3111，端口在 `common.ps1` 写死）。
- 壳自管栈：桌面壳 `localEngine.enabled=true` 时由 `LocalEngineManager.ensureStarted()` 直拉（桥 8102 + 门面 3112，端口走配置）；直拉使桥 / 门面进程挂在壳进程树下，便于按 PID 树回收。两套栈 env 契约一致，集中在 `local-engine-env.ts` 组装。
- 两条栈都不经过测试 VM：门面 `DSH__ENGINE__SCHEDULERURL` 置空，不回探调度器 / VM 地址。

### 2.2 各步前置与就绪判据

| 步 | 前置条件（缺失即拦截） | 就绪判据 | 证据 / 代码位置 |
|---|---|---|---|
| 0. 前置校验 | 便携 node、`bin.js`、`patch.yml`、桥入口 `packages\engine-bridge\dist\main.js`、门面入口 `packages\platform-core\dist\main.js` 均在位；8101/3111（脚本）或 8102/3112（壳）空闲；`config\engine.local.env` 提供 `DOUBAO_API_KEY` | 脚本抛错前逐项 `Test-Path`；端口 `Get-NetTCPConnection -State Listen` 为空；凭据键存在 | `start.ps1` §0；`local-engine-manager.ts` `checkPrerequisites()`、凭据缺失分支、桥端口外部占用探测 |
| 1. engine-bridge 拉起 | 桥 dist 在位；`DSH_BIN`（node）与 `DSH_BIN_ARGS`（引号包裹的入口 js）合法 | `GET http://127.0.0.1:<桥端口>/healthz` 30s 内返回 200；实测桥健康体 `{"ok":true,"engine":"dsh","version":"0.2.1-rc.3"}`；桥日志首行 `[bridge] engine-bridge listening on 0.0.0.0:<桥端口> dsh=0.2.1-rc.3` | `common.ps1` `Wait-Healthz`；`evidence\conversation\healthz-bridge.json`；壳日志 `local-bridge-*.out.log` |
| 2. platform-core 拉起 | 门面 dist 在位；`DSH__ENGINE__ADAPTER=dsh-bridge`、`RESOLVER=static`、`BASEURL` 指向桥 | `GET http://127.0.0.1:<门面端口>/healthz` 30s 内返回 200；实测 `{"ok":true,"service":"dsh-platform","env":"local","adapter":"dsh-bridge","engine":{"ok":true,...}}`；日志 `[Bootstrap] env=local adapter=dsh-bridge listen=127.0.0.1:<门面端口>` | `start.ps1` §2；`evidence\conversation\healthz-platform.json`；壳日志 `local-platform-*.out.log` |
| 3. 一轮对话 | 桥 / 门面均就绪；凭据已注入子进程环境 | 门面 `POST /v1/chat/completions` 返回 201，SSE 流结束后最终答案在回复文本；实测一轮 12.68s、1 次 `write` 工具调用、产物 `report.md` 79 B，回复 `2+3 等于 5。` | `evidence\conversation\response.json`、`response.sse`、`request.json` |
| 4. dsh 子进程 | 桥按 runner 顺序 spawn：可执行 → 固定前缀（`DSH_BIN_ARGS`）→ 运行时参数 | headless rc=0；`node bin.js --version` 输出 `0.2.1-rc.3`；会话记录 `cwd`/`workingDirectory` 落在本栈工作区，`sandboxMode=workspace-write` | manifest `verification`；`evidence\conversation\dsh-session-record.json`；`runtime\README.md` |

### 2.3 两条拉起路径对照

| 口径 | 脚本栈（实验 / 复跑） | 壳自管栈（桌面壳开发态） |
|---|---|---|
| 拉起方 | `start.ps1`（PowerShell 进程树） | `LocalEngineManager`（壳内 `spawn`，`detached:false`） |
| 桥 / 门面端口 | 8101 / 3111（`common.ps1` 写死） | 8102 / 3112（`config` 可配，避开 8101/3111 并行占用） |
| env 组装 | `start.ps1` 哈希表 | `buildBridgeEnv()` / `buildPlatformEnv()`（契约与脚本一致） |
| 外部实例判定 | 端口占用直接报错退出，不碰现有实例 | 门面端口已可达 → 判外部实例整栈跳过；桥端口被外部占用 → 跳过拉起；退出不误杀外部实例 |
| 回收 | `stop.ps1`：PID 树 `taskkill /T /F` + 孤儿 dsh 兜底 + 端口释放核验 | `stopOwned()`：先门面后桥；PID 身份校验（进程名 + 命令行入口匹配）后 `taskkill /T /F`；`exit` 事件同步兜底 `child.kill()` |
| 打包态 | 不适用 | 强制 `enabled=false`，入口 / 运行时根置空（见 §10.3） |

## 3. 环境变量全表

> 纪律：凭据只从 `config\engine.local.env`、`config\admin.local.env` 运行时读入子进程环境，不回显、不落日志、不写被跟踪文件；除下列显式列出的变量外，子进程继承壳 / 脚本进程基线环境。

### 3.1 凭据键名与占位令牌（先区分性质）

| 性质 | 变量键名 | 来源 | 说明 |
|---|---|---|---|
| **凭据键名**（值不进文档） | `DOUBAO_API_KEY` | `config\engine.local.env` | provider 凭据；`patch.yml` 内 `apiKeyEnv: DOUBAO_API_KEY` 引用；桥 spawn dsh 时按透传名单转发 |
| **可选凭据键名**（值不进文档） | `DSH__AUDIT__ADMINTOKEN` | `config\admin.local.env` | 审计管理员令牌；缺失则不注入 |
| **占位令牌（非密钥，仅本机回环联调）** | `DSH_ARCHIVE_INTERNAL_TOKEN`、`DSH_INTERNAL_TOKEN`、`DSH__ARCHIVE__INTERNALTOKEN`、`DSH__FACADE__APIKEY`、`DSH_DESKTOP_LOCAL_ENGINE_TOKEN` | 配置 / 代码兜底 | 取值占位串 `dsh-local-placeholder`；只在进程环境注入，不写跟踪文件、不回显日志 |

### 3.2 engine-bridge 子进程环境（桥组）

| 变量 | 必填 | 取值 / 兜底 | 作用与判据 |
|---|---|---|---|
| `DSH_BRIDGE_PORT` | 是 | 脚本 8101；壳 8102；`config.ts` 配置缺省 8100 | 桥监听端口；非法整数（非 1–65535）启动即抛 `DSH_BRIDGE_PORT 非法: …` |
| `DSH_BIN` | 是 | 便携 node 绝对路径；缺省 / 空串 / 纯空白 → `dsh` | **单元素、不做命令行分词**，可直接写含空格的 Windows 绝对路径 |
| `DSH_BIN_ARGS` | 否 | 引号包裹的入口 js 路径，如 `"…\runtime\dsh\lib\bin.js"` | 固定前缀参数（引号感知 argv），恒排在运行时参数之前；引号未闭合 / 末尾悬空反斜杠 / 空参数片段直接抛 `DSH_BIN_ARGS 非法: …`，不静默降级 |
| `DSH_PATCH_PATH` | 否 | `runtime\dsh\config\patch.yml` 绝对路径；配置缺省 `/opt/dsh/patch.yml`（Linux 镜像口径，本机必须覆盖） | provider 路由 patch 层；`--patch` 可重复 |
| `DSH_WORKSPACE_ROOT` | 否 | 本栈工作区根；缺省 `/workspace` | dsh 会话工作目录根 |
| `DSH_ARCHIVE_PLATFORM_URL` | 否 | `http://127.0.0.1:<门面端口>` | 桥产物回传平台门面地址 |
| `DSH_ARCHIVE_INTERNAL_TOKEN` | 否 | 占位令牌 | 回传平台的内部令牌头 |
| `DSH_INTERNAL_TOKEN` | 否 | 占位令牌 | 桥内部令牌（归档回传取 `DSH_ARCHIVE_INTERNAL_TOKEN`，缺省回退本键） |
| `DSH_HOME` | 否 | `runtime\.dsh-home` | 覆盖默认 `~/.dsh`，隔离本机既有 dsh 数据；经 `DSH_BRIDGE_PASSTHROUGH_ENV` 透传给 dsh |
| `DSH_PERMISSION_MODE` | 否 | `workspace-write` | dsh 权限 / 沙箱 profile；经透传名单转发 |
| `DSH_BRIDGE_PASSTHROUGH_ENV` | 否 | `DSH_HOME,DSH_PERMISSION_MODE` | 桥拉起 dsh 时的环境透传名单 |
| `DOUBAO_API_KEY` | 是（对话前提） | 凭据值，运行时注入 | provider 凭据；桥本身不读取、不记录、不回显 key 明文 |
| `TEMP` / `TMP` / `TMPDIR` | 否 | `runtime\.tmp` | 可写临时目录；隔离系统 Temp，避免 spill EPERM（见 §5.4） |

### 3.3 platform-core 门面子进程环境（平台组）

| 变量 | 必填 | 取值 | 作用 |
|---|---|---|---|
| `DSH_ENV` | 是 | `local` | 环境标识；健康体 `env=local` |
| `DSH__SERVER__HOST` | 是 | `127.0.0.1` | 门面监听地址（仅回环） |
| `DSH__SERVER__PORT` | 是 | 脚本 3111；壳 3112 | 门面监听端口 |
| `DSH__LOGGING__LEVEL` | 否 | `debug` | 日志级别 |
| `DSH__ENGINE__ADAPTER` | 是 | `dsh-bridge` | 引擎适配器 |
| `DSH__ENGINE__RESOLVER` | 是 | `static` | 静态解析，不回探调度器 |
| `DSH__ENGINE__BASEURL` | 是 | `http://127.0.0.1:<桥端口>` | 桥地址 |
| `DSH__ENGINE__SCHEDULERURL` | 是（置空） | 空串 | static 模式显式置空；不回探任何调度器 / VM 地址 |
| `DSH__ENGINE__WORKSPACEROOT` | 否 | 本栈工作区根 | 引擎工作区根 |
| `DSH__ARCHIVE__INTERNALTOKEN` | 否 | 占位令牌 | 平台归档内部令牌 |
| `DSH__ARCHIVE__STORE__LOCALPATH` | 否 | 本地存档目录（内容寻址） | 产物本地存储路径 |
| `DSH__ARCHIVE__WORKSPACEROOT` | 否 | 本栈工作区根 | 归档工作区根 |
| `DSH__ARCHIVE__STATEROOT` | 否 | `runtime\.dsh-home` | 归档状态根 |
| `DSH__FACADE__APIKEY` | 否 | 占位令牌 | 门面 API key（回环联调用） |
| `DSH__AUDIT__ADMINTOKEN` | 否 | 可选凭据值，运行时注入 | 审计管理员令牌；缺失不注入 |
| `TEMP` / `TMP` / `TMPDIR` | 否 | `runtime\.tmp` | 隔离临时目录 |

### 3.4 桌面壳本地引擎段配置（壳组）

配置键前缀 `DSH_DESKTOP_LOCAL_ENGINE_`；解析优先级（后层覆盖前层）：**进程环境变量 > 未跟踪 `desktop.local.env` > `config\desktop.default.env` > 代码兜底**。

| 配置键 | 代码兜底默认 | 作用 |
|---|---|---|
| `DSH_DESKTOP_LOCAL_ENGINE_ENABLED` | `false` | 是否启用本地引擎自管栈；`false` 时行为与既有外壳一致，不拉起桥 / 门面 |
| `DSH_DESKTOP_LOCAL_ENGINE_HOST` | `127.0.0.1` | 自管实例监听地址（只影响壳自己拉起的实例） |
| `DSH_DESKTOP_LOCAL_ENGINE_BRIDGE_PORT` | `8102` | 桥端口（避开并行联调占用的 8101） |
| `DSH_DESKTOP_LOCAL_ENGINE_PLATFORM_PORT` | `3112` | 门面端口（避开 3111） |
| `DSH_DESKTOP_LOCAL_ENGINE_NODE_PATH` | 空（回退 `DSH_DESKTOP_NODE_PATH`，再留空按 PATH 找 `node`） | Node 可执行路径 |
| `DSH_DESKTOP_LOCAL_ENGINE_BRIDGE_ENTRY` | `packages/engine-bridge/dist/main.js` | 桥入口（相对 repoRoot 或绝对路径） |
| `DSH_DESKTOP_LOCAL_ENGINE_PLATFORM_ENTRY` | `packages/platform-core/dist/main.js` | 门面入口 |
| `DSH_DESKTOP_LOCAL_ENGINE_RUNTIME_ROOT` | `runtime/dsh` | dsh 运行时根（其下 `lib/bin.js` 与 `config/patch.yml`） |
| `DSH_DESKTOP_LOCAL_ENGINE_DSH_HOME` | `runtime/.dsh-home` | dsh 主目录（DSH_HOME） |
| `DSH_DESKTOP_LOCAL_ENGINE_RUNTIME_TMP` | `runtime/.tmp` | 子进程隔离临时目录 |
| `DSH_DESKTOP_LOCAL_ENGINE_WORKSPACE_DIR` | `.tmp/desktop-shell/local-engine/workspace` | 引擎工作区 |
| `DSH_DESKTOP_LOCAL_ENGINE_ARCHIVE_DIR` | `.tmp/desktop-shell/local-engine/archive-store` | 本地存档仓库 |
| `DSH_DESKTOP_LOCAL_ENGINE_LOG_DIR` | `.tmp/desktop-shell/local-engine` | 自管桥 / 门面 stdout/stderr 日志目录 |
| `DSH_DESKTOP_LOCAL_ENGINE_TOKEN` | `dsh-local-placeholder` | 本机回环占位内部令牌（非密钥） |

## 4. Windows 限制与能力降级

| 能力 | Linux 镜像形态 | Windows 本机形态 | 依据 / 备注 |
|---|---|---|---|
| shell 工具 | `tool-bash` / `bash-sandbox` | **自动 disabled**；`tool-pwsh` / `pwsh-sandbox` enabled | manifest 排除 #5；headless profile 在 win32 下切换到 pwsh 守卫 |
| 强制沙箱 | Landlock（Linux 内核能力）+ POSIX flock | **不适用**；由 pwsh 沙箱 profile 守卫接管；system 原生件调用点 try/catch 容忍 | 排除 #5；上游未发布 win32 分包 |
| 语音 STT | sherpa-onnx 绑定（linux-x64 三 so + node） | **未启用**；默认禁用；备用 `sherpa-onnx-win-x64@1.13.8` 仅在启用语音输入时按需补 | 排除 #7 |
| 伪终端 | node-pty linux/darwin prebuilds | 保留 win32-x64 / win32-arm64 ConPTY prebuilds（含 third_party OpenConsole） | 排除 #8；仅终端子进程场景使用 |
| 图片处理 | sharp + libvips linux-x64 | 已换 win32-x64 绑定与 dll；lazy 加载，非 headless 启动路径 | 排除 #1/#2 |
| FFI / 进程枚举 | koffi linux-x64 | 已换 koffi-win32-x64；lazy，仅 Win32 原生操作路径 | 排除 #3 |
| 内容搜索 | ripgrep linux ELF | 已换 `rg.exe` win32-x64；lazy 动态 import | 排除 #4 |
| CLI 软链 | `node_modules/.bin` symlink shim | 不生成；桥直接以 node 加载 `lib/bin.js` | 排除 #9 |
| 模型出站 | provider `https://ark.cn-beijing.volces.com/api/v3`（`patch.yml` 固化） | 同左；**属预期互联网调用，不在 VM 零出站口径内** | `patch.yml`；零出站报告 §5 |

## 5. 失败对照表（症状 → 判据 → 处置）

> 证据等级：【实测】= 证据目录留有原始输出；【源码口径】= 回代码契约推导，未单独留故障样本；【配置口径】= 部署 / 配置约束。

| # | 症状 | 判据（怎么定位） | 处置 | 证据等级 |
|---|---|---|---|---|
| 1 | 壳启动前中文报错：`编译产物不完整，缺少模块：…`；不进 Electron | dist 下缺必需模块；`missingDistModules()` 返回非空清单（14 个模块门禁：`config/health/core-manager/local-engine-env/local-engine-manager/status-view/wait-page/window-options/menu/logger/preload/shared/dist-check/main.js`） | 先跑完整 tsc 构建（`tsc -p tsconfig.build.json`），过产物门禁再启动；不要带残缺 dist 进 Electron | 【源码口径】`dist-check.ts`、`main.ts` `REQUIRED_DIST_MODULES`、`start-shell.ps1` §3 |
| 2 | 脚本启动抛 `端口 8101 已被占用（不碰现有实例）`；壳日志 `local_engine_bridge_external` / 跳过拉起 | `Get-NetTCPConnection -State Listen -LocalPort <端口>` 非空；壳侧门面已可达判外部实例，桥端口被外部占用同样跳过 | 不杀现有实例；释放占用端口，或改用配置端口（壳段 `_BRIDGE_PORT` / `_PLATFORM_PORT`）；脚本栈端口写死，需先停并行实例 | 【实测】`start.ps1` §0；【源码口径】`local-engine-manager.ts` 外部实例 / 桥占用分支 |
| 3 | 脚本抛 `config\engine.local.env 缺 DOUBAO_API_KEY`；壳返回 `缺少 config/engine.local.env 的 DOUBAO_API_KEY，bridge 无法调用模型提供方，本壳不拉本地栈` | 凭据文件键缺失或值为空；日志不出现 key 明文 | 在 `config\engine.local.env` 补 `DOUBAO_API_KEY` 键（值不进文档 / 日志 / 跟踪文件）；可选 `config\admin.local.env` 的 `DSH__AUDIT__ADMINTOKEN` | 【实测】`start.ps1` §0；【源码口径】`local-engine-manager.ts` 凭据分支、`readEngineCredentials()` |
| 4 | dsh 启动报 `EPERM: operation not permitted, mkdtemp '…\Temp\dsh-spill-XXXXXX'`；spill-local 条目未激活 | 默认系统 Temp 不可写；stderr 见 `dsh-spill-*` mkdtemp EPERM 栈 | `TEMP` / `TMP` / `TMPDIR` 指向可写的 `runtime\.tmp`（桥 / 门面 env 均已隔离）；复跑前确认目录存在且可写 | 【实测】`_probe\dsh-portability\headless-windows-20261125-215135.txt`（EPERM）、`…215208.txt`（覆盖 TEMP 后无 EPERM，rc=0，8.4s） |
| 5 | dsh boot 即退，rc=1：`No usable native binding found for node-addon-require-builtin-win32-x64-msvc (auto)`，attempts 三条 `MODULE_NOT_FOUND` | win32 必需 NAPI 绑定缺失（替换分包未安装 / 被清掉） | 核对 `node_modules\node-addon-require-builtin-win32-x64-msvc\prebuilt\win32-x64-msvc-napi-v9.node`（343,552 B）在位；按清单 §1.4 补回分包 | 【实测】`_probe\dsh-portability\headless-windows-20261125-215018.txt` |
| 6 | dsh 进程进交互 REPL / usage 挂起，headless 一轮不退出、stdin 不结束 | 入口被写成目录或 Linux 软链：`DSH_BIN` 必须是 node 可执行，`DSH_BIN_ARGS` 必须是引号包裹的**文件** `…\lib\bin.js`；指向包目录会让 node 加载目录而非脚本 | 核对 `DSH_BIN=<node.exe 绝对路径>`、`DSH_BIN_ARGS="…\runtime\dsh\lib\bin.js"`；不要走 `/usr/local/bin/dsh` 软链，不要把 `runtime\dsh` 目录当入口 | 【配置口径】`runtime\README.md` §argv；`config.ts` 契约（本故障未单独留样本） |
| 7 | 栈回探 VM / 调度器地址，或离线环境下卡在连接超时 | 核门面 env：`DSH__ENGINE__RESOLVER=static`、`DSH__ENGINE__SCHEDULERURL=`（空串）、`DSH__ENGINE__BASEURL=http://127.0.0.1:<桥端口>`；任一被改回调度器模式都会去连 VM | 按 §3.3 复原 static 配置；不回探 `192.168.66.10` 等 VM 地址；零出站口径见 §8 | 【源码口径】`local-engine-env.ts` `buildPlatformEnv()`；【实测】零出站报告 §4 配置侧证据 |
| 8 | `DSH_BIN_ARGS 非法: 引号未闭合 / 反斜杠转义在末尾悬空 / 空参数片段（…）` | argv 字符串引号感知解析失败；不静默降级 | 按 `config.ts` 规则修正：含空格片段用双 / 单引号包裹；双引号内 `\"`、`\\` 转义；末尾不留悬空反斜杠；不留空片段 | 【源码口径】`config.ts` `parseFixedArgs()`；bridge 单测覆盖 |
| 9 | 壳身份探针失败、回收被保守跳过；日志 `local_engine_stop_identity_mismatch` 或探针查询失败 | Electron / 子进程 PATH 缺 System32，裸名 `powershell.exe` spawn ENOENT；现已改 `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` 绝对路径 | 核对 `queryIdentity()` 走绝对路径；身份不符 / 查询失败时拒绝终止（fail-safe，宁可不杀不误杀），人工按 PID 核对后再处理 | 【源码口径】`local-engine-manager.ts` `queryIdentity()` |
| 10 | 打包态下本地栈被误拉起 | 打包态 `app.isPackaged=true`：本地段强制 `enabled=false`，桥 / 门面入口与运行时根置空；这是**预期行为**不是故障 | 不要在安装包内找引擎入口；本地自管仅开发态成立；见 §10.3 | 【源码口径】`config.ts` `loadConfig()` 打包态分支 |
| 11 | 对话轮次报模型连接失败 | provider 出站到 `ark.cn-beijing.volces.com`；内网物理隔离且未配置可达模型端点时该轮必然失败 | 这是环境前提，不是栈故障；内网模型端点 / 代理连通性按 04 / 06 提示词单独验收 | 【配置口径】`patch.yml`；零出站报告 §5 |

## 6. dsh 版本与 sha256 校验方法

### 6.1 版本校验（可复制，PowerShell）

```powershell
$repo = "D:\DoubaoRepo\DSHAgent"
$node = "D:\DoubaoRepo\tools\node-v24.11.0-win-x64\node.exe"

# 1) 发行物版本文件
Get-Content "$repo\runtime\dsh\VERSION"            # 期望 0.2.1-rc.3

# 2) CLI --version（清单 verification.versionCheck 同 argv）
& $node "$repo\runtime\dsh\lib\bin.js" --version  # 期望 stdout: 0.2.1-rc.3，rc=0
```

### 6.2 归档与清单校验

```powershell
$repo = "D:\DoubaoRepo\DSHAgent"

# 归档 sha256 对旁车
Get-FileHash "$repo\runtime\dsh-0.2.1-rc.3.tar.gz" -Algorithm SHA256
# 期望：57E7AF3F5C0218754157660F72D42AE90DEB3F0815991092CD3C976B62C00093
# 旁车：runtime\dsh-0.2.1-rc.3.tar.gz.sha256（88 B，含文件名行）

# 清单计数核对
$m = Get-Content "$repo\runtime\dsh-manifest.json" -Raw | ConvertFrom-Json
$m.counts.files        # 期望 62899
$m.counts.totalBytes   # 期望 664054591

# 逐文件 sha256 复核（示例：清单首条；全量复核遍历 $m.files）
$rt = "$repo\runtime\dsh"
$m.files[0] | ForEach-Object {
  $h = (Get-FileHash (Join-Path $rt $_.path) -Algorithm SHA256).Hash.ToLower()
  "{0} match={1}" -f $_.path, ($h -eq $_.sha256)
}
```

### 6.3 原生件架构复核（防 ELF 混入）

```powershell
$rt = "D:\DoubaoRepo\DSHAgent\runtime\dsh"
Get-ChildItem $rt -Recurse -File | Where-Object { $_.Extension -in '.node','.exe','.dll' } | ForEach-Object {
  $fs = [System.IO.File]::OpenRead($_.FullName)
  $buf = New-Object byte[] 4; $fs.Read($buf,0,4) | Out-Null; $fs.Close()
  $magic = if ($buf[0] -eq 0x7F -and $buf[1] -eq 0x45) { 'ELF' }
           elseif ($buf[0] -eq 0x4D -and $buf[1] -eq 0x5A) { 'PE' } else { '??' }
  [PSCustomObject]@{ Magic = $magic; Rel = $_.FullName.Replace("$rt\",'') }
} | Group-Object Magic | Select-Object Name, Count
# 期望：ELF=0；PE=18（清单见 §1.4）
```

## 7. 回收策略

### 7.1 三种退出路径对照

| 路径 | 触发 | 回收动作 | 就绪 / 留证 |
|---|---|---|---|
| 正常退出 | 壳 `before-quit` / 菜单停止 / smoke 退出；脚本栈 `stop.ps1` | 壳：`shutdown()` → `stopOwned()`，**先收门面再收桥**；停止前 PID 身份校验（进程名 + 命令行入口匹配登记入口），匹配后 `taskkill /PID <pid> /T /F` 覆盖 dsh 孙进程；身份不符或查询失败拒绝终止并记告警。脚本栈：按 pid 文件 `taskkill /T /F`，再按命令行 `runtime[\\/]dsh[\\/]lib[\\/]bin\.js` 兜底回收孤儿 dsh，最后核验 8101/3111 端口释放 | 壳日志 `local_engine_stopped_owned role=platform pid=… port=3112` / `role=bridge pid=… port=8102`；脚本栈输出 `bridge … stopped` / `platform … stopped`，端口 `Free=True`，无孤儿 dsh 进程 |
| 崩溃 | `uncaughtException` / `unhandledRejection` | `handleFatal()` 先写早期日志，再 `controller.shutdown()` 尽力回收本壳自管子进程，最后 `app.exit(1)`；回收失败不阻断退出；外部实例不在托管表内 | 早期日志落 `userData\logs\boot-error.log`（打包态）或 `.tmp\desktop-shell\boot-error.log`（开发态） |
| 强杀 | 任务管理器 `End Task` / `TerminateProcess` | OS **不保证执行**任何退出处理器；异步 `taskkill /T` 来不及跑；`exit` 事件里无法再跑异步任务，仅同步 `child.kill()` 兜底 | 见 §7.2 残留风险 |

### 7.2 残留风险（如实标注，未消除）

- **强杀主进程时 dsh 孙进程可能残留**：`LocalEngineManager` 构造函数注册的 `exit` 处理器只能同步 `kill()` 兜底，异步进程树 `taskkill /T` 在被强杀时来不及执行；残留 dsh node 进程需人工按命令行 `runtime\dsh\lib\bin.js` 核对后清理。
- **不按端口全局清场**：托管表只记录本壳自己拉起并登记 PID 的子进程；绝不按端口 / 进程名枚举去杀外部已在跑的实例（3080 / 3100 / 27017 / 8101 / 3111 等共享实例不受影响）。
- 强杀后留证：本壳台账内 PID 与 `.tmp\desktop-shell\local-engine\` 日志；下次启动不做端口全局清场。
- 脚本栈 `stop.ps1` 的孤儿兜底只匹配命令行指向本机便携 dsh 入口的 node 进程；不清理本机既有 MCP sandbox 等辅助进程。

### 7.3 脚本栈复跑命令

```powershell
# 启动
pwsh D:\DoubaoRepo\DSHAgent\scripts\local-engine\start.ps1
# 回收（进程树 + 孤儿兜底 + 端口释放核验）
pwsh D:\DoubaoRepo\DSHAgent\scripts\local-engine\stop.ps1
```

## 8. 零出站口径（到测试 VM）

- 采样：本机 994 条、200ms/次，窗口 2026-11-25 22:30:43.6 → 22:36:32.7；对话轮次 22:31:44.6 → 22:31:57.3（12.68s）落在采样窗内；VM 侧 `ss -tnp` 同窗口采样。
- 结果：到 `192.168.66.10` 的连接全部为 TCP/22（paramiko 采样通道，短命进程 + TIME_WAIT）；**非 22 端口出站 0 条**；实验栈 bridge pid 14700、platform pid 25932 到 VM **0 连接**；VM 侧入站仅 :22，其余 0 条。
- 配置侧：门面 static + baseUrl 回环 + schedulerUrl 置空；桥归档回传 `http://127.0.0.1:3111`；dsh 为本机 `runtime\dsh\lib\bin.js`；`state\` / `logs\` 全量检索 `192.168.66.10` 0 命中。
- **口径限制**：当前 pwsh 非管理员，未添加临时出站阻断规则；**未做防火墙断网对照**。结论依据两侧连接采样 + 配置证据，不是真断网实验。dsh → 模型提供方 `ark.cn-beijing.volces.com` 属预期互联网调用，不在本口径内。

## 9. 已实测的本机栈证据索引

| 判据 | 结果 | 证据文件（相对 `_probe\local-engine-20261125\`） |
|---|---|---|
| 桥健康 | `{"ok":true,"engine":"dsh","version":"0.2.1-rc.3"}` | `evidence\conversation\healthz-bridge.json` |
| 门面健康 | `{"ok":true,"service":"dsh-platform","env":"local","adapter":"dsh-bridge",...}` | `evidence\conversation\healthz-platform.json` |
| 一轮真对话 | HTTP 201，12.68s，1 次 `write` 调用；回复 `2+3 等于 5。` | `evidence\conversation\request.json`、`response.json`、`response.sse`、`dsh-session-record.json` |
| 产物三方一致 | `report.md` 79 B，sha256 `5552099d316a1ff5e9673b42265d4360e6255c352c9375550cacc7b3084220c8`，源 / 平台存储 / 下载侧 `equal: true` | `evidence\artifacts\sha256-compare.json`、`source-report.md`、`platform-report.md`、`downloaded-report.md` |
| 零出站 | 见 §8 | `evidence\connections\zero-egress-report.md`、`sample-summary.json`、`sample-local.csv`、`sample-vm.txt` |
| 干净回收 | 8101/3111 释放，无孤儿 dsh | `evidence\compile-and-cleanup.md`；`logs\`、`state\` |
| 桥单测 | 9 文件 / 85 用例通过；tsc build rc=0（`evidence\compile-and-cleanup.md` §1） | `packages\engine-bridge`（本轮本机复跑 vitest 复核） |
| 壳单测 | 8 文件 / 50 用例通过 | `packages\desktop`（本轮本机复跑 vitest 复核） |
| 壳自管栈 | 8102/3112 healthz 两侧 ok；桥日志 `dsh=0.2.1-rc.3`；自管拉起 → 干净停止，端口释放无残留；`start-shell.cmd -Smoke` 退出码 0 | `.tmp\desktop-shell\shell.log`、`.tmp\desktop-shell\local-engine\` |

> 注：壳自管 8102/3112 的健康与起停留证在本机 `.tmp\desktop-shell\`；一轮对话的端到端产物取证在 8101/3111 栈桥（§9 上行）。门户下载通路见 §10.1。

## 10. 平台构建分叉口径

### 10.1 门户产物路由只在 wt-portal-ui worktree

- 运行门户源码：`D:\DoubaoRepo\wt-portal-ui`（分支 `feat/dsh-presets-plugins`）；挂载点 `api\server\index.js:488` `app.use('/api/dsh', routes.dsh)`（与 `:487` 的 `/api/dsh-admin` 并列）；代理实现 `api\server\routes\dsh.js`（793 行）。
- 三条代理路由（均过 JWT 守卫）：`GET /workspace/artifacts?sessionId=<sid>`（或 `conversationId=<cid>`）、`GET /workspace/artifacts/:checksum?sessionId=<sid>`、`GET /workspace/zip?sessionId=<sid>`。
- 取证临时栈：mongod 27017 / bridge 8101 / platform-core 3111 / portal 3082，结束后已回收；进程台账 `evidence\portal-download\runtime-pids.json`。
- 实测结果：匿名 401 → 登录 200 → 归属登记 201 → 清单 200（`report.md`，79 B，`file://` 直链已剥离）→ 单文件下载 200（octet-stream，三方 sha256 一致）→ ZIP 200（195 B，1 条目 STORE 79 B，crc32 `406df84d`）→ 非归属会话 403。证据 `evidence\portal-download\01-anonymous-401.json` … `07-negative-sid.json`、`summary.json`。

### 10.2 归属回查端点只有 wt-ui 的 platform-core 构建

- 平台归属回查端点 `/v1/sessions/mine`、`/v1/conversations/:cid/session` 只存在于 `D:\DoubaoRepo\wt-ui\packages\platform-core` 构建（`presets/session-plugins.controller.ts`）。
- **主仓 `packages\platform-core` 旧快照缺这两个控制器**；用旧快照起门面时门户归属校验会落空（查不到会话归属）。本轮 3111 起的是 wt-ui 完整 platform-core dist，这是门户下载通路成立的前提。
- 归属句柄为进程内存台账：取证时把第一轮归档会话 `session-7b96a7e2-000e-4743-a6a5-b01c4f50729b` 通过平台内部 open 挂到 smoke 主体名下，重启即失；**没有触发新一轮引擎对话**，清单 / 下载读取的是既有 archive-store 产物。"引擎产出"与"门户下载"是两段取证，不是同一条端到端会话。

### 10.3 打包态口径（本地引擎段被强制禁用）

- `app.isPackaged=true` 时：`localEngine.enabled=false`；桥 / 门面入口、运行时根置空；`autoStartCore=false`。安装包内**不含** dsh 引擎本体、便携运行时与仓库工作区；自管引擎仅开发态成立。
- 本批**不重建安装包**；runtime 目录尚未打入 `delivery\` 任何归档（见离线覆盖文档本地引擎节）。

## 11. 未达成项与已知限制（单列，不含糊表述）

| # | 项 | 状态 | 说明 / 后续 |
|---|---|---|---|
| 1 | 防火墙断网对照 | **未做** | 当前 pwsh 非管理员，未加临时出站阻断规则；零出站结论为两侧采样 + 配置证据口径，不是真断网实验 |
| 2 | 强杀残留 | **风险未消除** | 任务管理器强杀主进程时退出处理器不跑，异步 `taskkill /T` 来不及，同步 `kill()` 仅兜底；dsh 孙进程可能残留（§7.2） |
| 3 | 门户前端发起新一轮引擎对话 | **未验证** | 本轮门户下载读取既有 archive-store 产物；未走门户前端聊天发起 DSH 新一轮会话；`conversationId` 映射通路未验证（本轮 sessionId 直查） |
| 4 | 全量 workspace 归档 tar | **本轮为空** | `archive-store\generations\...\1.tar.zst` 19 B、`files: []`；闭环走桥产物上传钩子（清单 / 取回），不是全量 workspace tar |
| 5 | 语音 STT | **默认禁用** | sherpa-onnx win32 件未安装；备用包 `sherpa-onnx-win-x64@1.13.8` 按需再补 |
| 6 | Landlock / bash 工具 | **Win32 不适用** | 强制沙箱由 pwsh 沙箱 profile 接管；`tool-bash` 在 win32 disabled |
| 7 | 安装包内随附引擎本体 | **未做** | 打包态强制不含 runtime/dsh；runtime 尚未打成离线交付归档；本次不重建安装包 |
| 8 | win32-arm64 桌面交付 | **本批不出** | 首批只出 Windows x64；arm64 属后续可选增量 |
| 9 | 主仓 platform-core 归属端点 | **分叉未并回** | `/v1/sessions/mine`、`/v1/conversations/:cid/session` 仍只在 wt-ui 构建；主仓快照补齐前门户归属回查落空（§10.2） |
| 10 | 模型提供方内网可达性 | **不在本栈口径** | 物理隔离内网下 `ark.cn-beijing.volces.com` 连通性与内网模型端点配置，按 04 / 06 提示词单独验收 |
| 11 | 脚本栈端口参数化 | **已知待办** | 8101/3111 在 `common.ps1` 写死；壳侧已可参数化，脚本栈后续如需多实例再抽端口变量 |

## 12. 复跑命令索引

```powershell
$repo = "D:\DoubaoRepo\DSHAgent"
$node = "D:\DoubaoRepo\tools\node-v24.11.0-win-x64\node.exe"

# A. 直连一轮 headless（不拉起桥 / 门面）
$env:DOUBAO_API_KEY = (Select-String -Path "$repo\config\engine.local.env" -Pattern '^DOUBAO_API_KEY=').Line -replace '^DOUBAO_API_KEY=',''
$env:DSH_HOME = "$repo\runtime\.dsh-home"
$env:TEMP = $env:TMP = $env:TMPDIR = "$repo\runtime\.tmp"
'用一句话回答：1+1 等于几？' | & $node "$repo\runtime\dsh\lib\bin.js" --profile headless --patch "$repo\runtime\dsh\config\patch.yml" -

# B. 脚本栈（桥 8101 + 门面 3111）
pwsh "$repo\scripts\local-engine\start.ps1"
pwsh "$repo\scripts\local-engine\stop.ps1"

# C. 壳开发态自检（产物门禁 + 一轮探测后静默退出）
pwsh "$repo\scripts\desktop\start-shell.cmd" -Smoke

# D. 单测复核（TEMP 指向可写目录，避免 spill EPERM）
$env:TEMP = "$repo\.tmp-vitest"; $env:TMP = "$repo\.tmp-vitest"
Set-Location "$repo\packages\engine-bridge"; & $node "$repo\node_modules\vitest\vitest.mjs" run
Set-Location "$repo\packages\desktop";      & $node "$repo\node_modules\vitest\vitest.mjs" run
```
