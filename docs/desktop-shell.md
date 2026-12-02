# 桌面端 P1「交付版」评估文档（desktop-shell）

> 状态：**只做评估，不出安装包**。本轮未在本机仓库安装 electron-builder、未改 `package.json` / `pnpm-lock.yaml`、未跑打包、未产出任何 exe/msi/nsis 安装物。
> 实测时间：2026-11-24（UTC+8）；采集主机：测试 VM `192.168.66.10`（Debian 13 x86_64，可联网），SSH 一律 paramiko。
> 证据：`_probe/desktop-shell/P1-评估证据.md`（原始命令、URL、返回片段、sha256 原文）；采集脚本同目录 `p1_eval_*.py`。
> 口径基线：`docs/intranet-offline-deps.md`、`prompts/内网研发/09-桌面与本地形态.md`、`_probe/desktop-shell/桌面版-任务书-待派单.md`。

## 1. 定位与边界（照抄既有结论口径，不扩散）

- 桌面端 = **门户的轻外壳 + 本地引擎管理入口**：启动/停止本地服务、看日志、健康状态、一键开门户。
- **不自研会话 UI**，会话层由 LibreChat 二开承担；**不为桌面形态引入多租户 / 暖池 / 隔离**。
- 三形态（本机 / 云主机 / 局域网远程）共用一套代码，差异只走配置 + 环境变量，不做环境分支、不硬编码 IP/路径。（此处"三形态"是代码复用口径；本地/云主机的切换界面归属 LibreChat，壳内不做可选形态，详见 §5.7。）
- 技术栈不换（Tauri 已否决）；不拿其他第三方壳当基座。
- 服务端 ARM64（鲲鹏 920 + 麒麟 V10 + k3s）与桌面终端是两条线：**服务端是 linux/arm64**；**桌面终端以 Windows x64 为主**，win32-arm64 属于可选项，两者不可混为一谈。

## 2. 现状事实（2026-11-24 只读核对）

| 项 | 事实 |
|---|---|
| `packages/desktop/src/main.ts` | 675 B，`new BrowserWindow(...)` + `loadURL('about:blank')`，白屏占位（P0 已补等待页/健康探测/子进程托管逻辑，见 `src/wait-page.ts`、`health.ts`、`core-manager.ts`、`config.ts`） |
| 窗口安全基线 | `nodeIntegration=false`、`contextIsolation=true`、`sandbox=true`（`window-options.ts`，有单测） |
| Electron | lock 锁定 `electron@33.4.11`；本机 `node_modules/electron` 已装、postinstall 已跑，可本地演示 |
| electron-builder | **未引入**，打包链未接；`packages/desktop/package.json` 无 build 配置、无 `build/` 资源目录 |
| 离线依赖 | Electron 桌面二进制、electron-builder 及其 NSIS/winCodeSign 闭包**均未采集**；闭包在联网机采集校验后带入内网，**内网已有 Win10 x64 终端（1809+），可承担离线打包与验收**；本机 Windows 11 产出只算部分证据，Win10 真机验收列入内网清单 |
| 既有离线包 | 服务端 linux/arm64 镜像 3.42 GiB + pnpm store 20.9 MiB + LibreChat 闭包 434.6 MiB（`delivery/离线依赖-arm64-20261124/`），**不含任何 Windows 桌面包/打包链** |

## 3. 三个可拍板结论（先给建议，依据见后节）

### 3.1 闭包总体积 —— **建议按「x64 单架构」采集一份独立桌面打包闭包，采集期约 187 MiB 压缩 / 解包约 243 MiB（估算）**

- 实测可复算的部分（§4）：Electron win32-x64 zip **115,028,145 B（109.70 MiB）**；builder 外部三 bundle **7.30 MiB**；关键 npm 包 tarball 合计 **70.35 MiB**（其中 `app-builder-bin` 63.41 MiB 为大头）。
- 闭包 npm 侧 175 包解包合计 **35.92 MiB（估算，latest 解析）**；加上 `app-builder-bin`/`7zip-bin` 解包与 Electron npm 下载器包，**解包侧估算约 242.56 MiB**。
- 这是**打包机侧闭包**（出安装包用），不是最终交付给终端用户的安装包体积；终端安装包体积本轮未实测（禁止跑打包），需接入打包链后在干净机器上实测。

### 3.2 arm64 桌面 —— **建议 P1 只出 Windows x64 桌面包，不出 win32-arm64 包**

- 依据：① 终端场景是体制内 Windows 办公机，x64 为主，ARM 版 Windows 设备（Surface Pro X / 骁龙本）不在首批目标；② Electron 虽官方提供 `win32-arm64` 二进制，arm64 zip 仅比 x64 大 5.12 MiB（+4.7%），但 v26 + NSIS 出的 arm64 包，其安装器本体仍是 x64 壳（靠 ARM64 Windows 的 x64 模拟层运行），**原生 arm64 安装器要 v27 + WiX3 才支持**，现阶段投入产出低；③ 双架构并行会翻倍采集/校验/回归成本，且本项目壳内无原生 `.node` 模块，架构风险集中在 Electron 二进制本身。
- 保留口子：若后续确认有 ARM 版 Windows 终端，再按 `win.arch=[x64, arm64]` 增量补采 arm64 Electron zip（+5.12 MiB）即可，打包链无需改造。

### 3.3 是否并入离线依赖总包 —— **建议单独成包，不并入现有 arm64 服务端总包；与服务端总包分目录存放、随桌面版版本单独交付**

- 依据：① **目标架构与用途不同**——现有总包是 linux/arm64 服务端运行/构建依赖，桌面闭包是 win32-x64 打包链 + Electron Windows 运行时，混装会破坏既有「按架构过滤、无跨平台原生二进制混入」的验收口径；② **使用阶段不同**——服务端总包在内网部署期导入/安装；桌面闭包在联网机采集校验后带入内网 Win10 x64 打包机离线出包，产物（nsis exe）再交付终端；本机 Windows 11 的产出只算部分证据，Win10 真机验收列入内网清单；③ **体积与迭代节奏不同**——桌面闭包约 187 MiB 压缩量级，随 Electron / electron-builder 版本升级而变，单独成包便于单独采集、单独校验 sha256、单独过期更新；④ 既有 `intranet-offline-deps.md` §7 已把桌面形态列为「另需一份」，本次结论与该口径一致，不另起一套。

## 4. 实测数据表

> 所有「实测」项均可在证据文件 §2–§5 找到命令与原始输出；标注「估算」的为元数据求和或经验值，正式采集须复算。
> 体积口径：**tgz** = npm tarball 压缩字节；**unpacked** = 解包未压缩字节；两者不混。

### 4.1 Electron 运行时二进制（win32，Electron 33.4.11）

| 资产 | 架构 | 字节数 | MiB | sha256 | 实测方式 | 来源 URL |
|---|---|---:|---:|---|---|---|
| `electron-v33.4.11-win32-x64.zip` | x64 | 115,028,145 | 109.70 | `f64c8a5a81d9b420b636fdba13e180f49d69f2198e1d86a8b01f858b17a9483c` | **实下载 + 本地 sha256，与官方 checksums.json MATCH**；17.14s 下完 | `https://cdn.npmmirror.com/binaries/electron/33.4.11/electron-v33.4.11-win32-x64.zip` |
| `electron-v33.4.11-win32-arm64.zip` | arm64 | 120,401,719 | 114.82 | `9de9644304115cce6f7984648bfff72b68b5531cd183416fa138d86e710d591d` | HEAD 取 Content-Length；sha256 取自官方 checksums.json，**未本地复核** | `https://cdn.npmmirror.com/binaries/electron/33.4.11/electron-v33.4.11-win32-arm64.zip` |
| `electron-v33.4.11-win32-ia32.zip` | ia32 | 106,954,481 | 102.00 | `aab9706d474e05bbb3bec944eac120dcfb0db147a53b9aca34f3075c539284be` | HEAD 取 Content-Length；sha256 官方值，**未本地复核** | `https://cdn.npmmirror.com/binaries/electron/33.4.11/electron-v33.4.11-win32-ia32.zip` |

- x64 解包体积：**未实测**（下载算完哈希即删）；经验估算解包后约 280–320 MiB，正式采集补测。
- arm64 相对 x64 增量：5,373,574 B（5.12 MiB，+4.7%）。

### 4.2 electron-builder npm 闭包（基线 `electron-builder@26.18.0`，v26 stable 线）

| 包@版本 | tgz 压缩 B | tgz MiB | unpacked B | unpacked MiB | tarball sha256 |
|---|---:|---:|---:|---:|---|
| `electron@33.4.11`（下载器包，非运行时） | 171,268 | 0.16 | 1,026,419 | 0.98 | `3634b80f6a06d7b782920ef8707d9c5ece224d8bd8af8b414dc9cc7b143b2a36` |
| `electron-builder@26.18.0` | 22,342 | 0.02 | 84,535 | 0.08 | `fb27ff1656881bf59e4d397c185d1a27e3aa7fdebba2ffb81c5e7de14d9a2512` |
| `app-builder-bin@4.2.0`（三平台预编译二进制） | 66,488,489 | 63.41 | 198,438,278 | 189.25 | `87cefad579e5d025c0c8d2868c0b450dc4b66ab6261e935ed3ed4082365dddc6` |
| `7zip-bin@5.2.0` | 5,625,880 | 5.37 | 12,303,654 | 11.73 | `04f9738ee00be8be53f5d06254a9e6e4b5117b17f8b74058477d870e62764a7d` |
| `app-builder-lib@26.18.0` | 1,399,676 | 1.33 | 4,691,028 | 4.47 | `fb8bb0f612d4c9e00449316c79f850e1046804aabbe85377357bf70824bfae25` |
| `builder-util@26.16.0` | 48,163 | 0.05 | 175,240 | 0.17 | `5042e1d364ac52e6fa5b78d6e61c82ed53509231b0f4edccc1210de8d1bec4ae` |
| `electron-builder-squirrel-windows@26.18.0` | 10,488 | 0.01 | 47,247 | 0.05 | `6e530ac852367a7c3cbd527651ce9c9f58726c6cd4cdbbc6e56c39c9ba4b0ccd` |
| **7 包合计（实测）** | **73,766,306** | **70.35** | **216,766,401** | **206.72** | — |

- 完整闭包：递归展开 `electron-builder@26.18.0` 的 dependencies + optionalDependencies 共 **175 个 npm 包**，unpacked 合计 **37,665,636 B（35.92 MiB，估算，latest 版本解析求和）**；该数不含 `app-builder-bin`、`7zip-bin` 两个平台二进制包（已单列）。
- `app-builder-bin` 解包分布实测：linux 84M、mac 38M、win 69M（win 下 x64 24M / arm64 23M / ia32 23M）。出 Windows x64 包时其余平台二进制可在打包期裁剪，但采集闭包阶段先全量带。

### 4.3 electron-builder 外部二进制 bundle（v26.18.x 写死版本，npmmirror 实下载）

| Bundle | 版本 | 字节数 | MiB | sha256 | 来源 URL |
|---|---|---:|---:|---|---|
| NSIS 编译器 | `nsis-3.0.4.1` | 1,287,512 | 1.23 | `9877df902530f96357d13a7a31ae2b9df67f48b11ffc9a1700a7c961574ec5fa` | `https://cdn.npmmirror.com/binaries/electron-builder-binaries/nsis-3.0.4.1/nsis-3.0.4.1.7z` |
| NSIS 资源 | `nsis-resources-3.4.1` | 730,800 | 0.70 | `593a9a92ef958321293ac6a2ee61e64bf1bd543142a5bd6b3d310709cc924103` | `https://cdn.npmmirror.com/binaries/electron-builder-binaries/nsis-resources-3.4.1/nsis-resources-3.4.1.7z` |
| Win 代码签名/资源工具 | `winCodeSign-2.6.0` | 5,635,384 | 5.37 | `cdaec7154dda7cc31f88d886e2489379a0625a737d610b5ae7f62a12f16743a4` | `https://cdn.npmmirror.com/binaries/electron-builder-binaries/winCodeSign-2.6.0/winCodeSign-2.6.0.7z` |
| **合计（压缩，实测）** | — | **7,653,696** | **7.30** | — | — |

- 三 bundle 解包体积**未实测**（7z 未在 VM 解包），估算解包后约 20–30 MiB，正式采集补测。
- 未采集：Wine（仅 Linux/macOS 交叉出 Windows 包才需要；本机 Windows 出包不需要）；`electron-winstaller`（Squirrel.Windows 路径，本项目默认 NSIS，不走）。

### 4.4 闭包总体积汇总（x64 单架构，估算口径已标注）

| 部分 | 压缩侧 | 解包侧 | 口径 |
|---|---:|---:|---|
| Electron win32-x64 运行时 zip | 109.70 MiB（实测） | 约 280–320 MiB（估算，未实测） | 实下载 115,028,145 B，哈希已复核 |
| builder 外部三 bundle | 7.30 MiB（实测） | 约 20–30 MiB（估算，未实测） | 实下载哈希已复核 |
| npm 闭包（含 app-builder-bin / 7zip-bin / 175 包） | 约 70.35 MiB 关键包实测；全闭包压缩体积未整体实测 | 约 206.72 MiB（关键 7 包实测）+ 35.92 MiB（175 包估算）≈ 242.56 MiB | 全闭包压缩 tgz 合计需正式 `pnpm install` 后按 store 复算 |
| **采集闭包合计（x64）** | **约 187 MiB（估算，压缩侧）** | **约 243 MiB（估算，解包侧）** | 正式采集以 lockfile 实装后的 store / 缓存目录实测为准 |

## 5. 出包前置条件清单（P1 验收点：现状 → 缺什么 → 怎么做）

### 5.1 干净机器双击可用

- **现状**：壳源码在 `packages/desktop`，P0 已接等待页/健康探测/子进程托管；但没有安装包，`start` 脚本走 `electron dist/main.js`，依赖开发机上的 Node/Electron 环境。
- **缺什么**：① electron-builder 打包配置（`build` 段：appId、产品名、NSIS 目标、入口、资源）；② 编译后的主进程/等待页产物随包打入 asar；③ 不依赖开发机源码目录的运行时（Electron 运行时由安装包自带）。
- **怎么做**：接入 electron-builder，`win.target=nsis`、`arch=[x64]`；`files` 只收 `dist/` 与必要静态资源；在一台干净 Windows（或新用户目录/沙箱）装包实测：双击 → 等待页 → 门户登录页 → 一轮会话。

### 5.2 不依赖 Node / pnpm

- **现状**：开发期用 Node24 + pnpm9.15.9；Electron 自带 Node 运行时，终端用户机器**不需要**另装 Node/pnpm，但打包机需要 Node/pnpm 拉依赖。
- **缺什么**：① 打包机侧的 Node/pnpm 工具链与离线 npm 闭包（§4.2）；② 安装包内不打开发期工具链；③ 壳子进程托管若要拉起本地 platform-core，需明确该子进程用什么运行时（见 5.5 未决项）。
- **怎么做**：打包在联网/离线打包机完成；终端安装包只含 Electron 运行时 + 应用产物；核对安装目录内无 `pnpm`/`npm`/源码 `.ts`/测试文件。

### 5.3 包内无 devDependencies

- **现状**：`electron` 当前在 `devDependencies`；electron-builder 尚未加入。
- **缺什么**：① 依赖分层明确——运行时依赖（壳自身用到的运行时包）与打包工具（electron-builder、app-builder-bin 等）分开；② 打包配置排除 devDependencies、测试、类型声明、源码 map。
- **怎么做**：electron-builder 打包时按生产依赖裁剪；构建后扫描 `app.asar`/安装目录，确认无 `vitest`、`eslint`、`typescript`、`*.test.ts`、`*.map`、dev 专用包；v27 会按 `cpu/os` 字段硬校验原生二进制架构（v26 仅警告），升级时需留意。

### 5.4 退出无残留

- **现状**：`core-manager.ts` 已实现「只收口本壳自己 spawn 的子进程」，不按端口/进程名枚举杀别人实例；`window-all-closed` 退出。
- **缺什么**：① 安装/卸载侧残留核查（注册表卸载项、`%AppData%` 配置/日志、临时目录、快捷方式）；② 异常退出（强杀/崩溃）后子进程与日志的收口策略；③ 安装器是否写全局注册表、是否留后台进程需在打包配置里明确。
- **怎么做**：NSIS 配置卸载清理规则；实测关窗/卸载后无残留进程、无占用端口（3080/3100/3110）、日志与配置目录按约定落在用户目录并可清理；补充崩溃场景复测。

### 5.5 未决前置：本地引擎形态（mock vs 真引擎）

- **现状**：`09-桌面与本地形态.md` 已定调先 mock 出第一版；真引擎（dsh 二进制 + patch + 工作区 + 凭据分发）属第二版。
- **缺什么**：Owner 拍板 P1 安装包内是否带本地 platform-core / 引擎运行时；若带，需另评估本地 Node 运行时、原生模块、工作区持久化与凭据分发。
- **怎么做**：P1 先按「壳 + 连接已在跑的本地/远端服务」打包；真引擎入包作为 P2 单列评估，不阻塞本轮出包决策。

### 5.6 本地启动入口与终端兼容口径（P0，2026-11-24 补齐）

**入口两级，主入口是 `.cmd`，不依赖 `pwsh`：**

```bat
rem 推荐（Owner 终端直接可用：Windows PowerShell 5.1 即可，无需 pwsh/node/pnpm）
cd /d D:\DoubaoRepo\DSHAgent
scripts\desktop\start-shell.cmd
```

```powershell
# 等价写法（已装 PowerShell 7 时也可用 pwsh；未装则用 5.1 的 powershell.exe）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\desktop\start-shell.ps1
```

- `start-shell.cmd` 内部固定走 `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-shell.ps1" %*`，`-Smoke / -NoBuild / -TempCopy / -Direct` 原样透传；**不把 `pwsh` 当第一选择**。
- 脚本内**自己解析 Node**，不依赖 PATH：`%DSH_NODE_HOME%` → 仓库上一级 `..\tools\node-*\node.exe`（相对探测，不含任何本机绝对路径）→ PATH 兜底；三者皆无时中文报错并提示设置 `DSH_NODE_HOME`。构建走 `& $nodeExe <repo>\node_modules\typescript\bin\tsc`，`pnpm` 仅作兜底且先做存在性判断。
- **编码规则（硬约束）**：`scripts\desktop\*.ps1` 一律 **UTF-8 with BOM** 保存。Windows PowerShell 5.1 会把无 BOM 的 UTF-8 当 ANSI 解码，中文注释/字符串会乱码并触发 `Unexpected token`；本轮实测过该失败形态，改用 BOM 后同一脚本在 5.1 正常解析。
- **临时目录（`-TempCopy`）自动判定**，用户无需手动加开关：① 仓库绝对路径含非 ASCII 字符（正则 `[^\x00-\x7F]`）；② 受限会话特征（`DSH_DESKTOP_RESTRICTED=1`、`SESSIONNAME` 为 `Services*`、或 `[Environment]::UserInteractive` 为 false）。命中任一即复制运行时到 `%LOCALAPPDATA%\Temp` 后启动并追加 `--no-sandbox`；纯 ASCII 路径且非受限会话时走直启；`-Direct` 可强制直启，`-TempCopy` 可强制启用。
- 启动过程另有独立 UTF-8 日志 `.tmp\desktop-shell\launch.log`（记录 Node 解析、构建、门禁、临时目录判定依据、Electron 启动与退出码），避免控制台代码页差异影响取证。

### 5.7 门户地址配置与形态归属（部署期配置，非用户可切形态）

> 本节是口径澄清，避免把"部署期配哪个门户地址"误读成"壳内可选本地/云主机形态"。

**归属结论（2026-11-25 撤回）**：本地 / 云主机（含局域网远程）的切换**归属 LibreChat 会话层**，由另一团队在门户内实现；桌面壳**不承载**"选哪个后端引擎"这类业务状态。壳内**没有**引导页、「运行形态」菜单项、形态持久化文件或标题形态切换；此前插单要求在壳内补的形态切换功能已全部回退，未进入本版安装包。

- **壳的定位**：门户的轻外壳 + 本地引擎管理入口，只负责"连哪个门户地址"与外部实例探测；不自研会话 UI，不假设后端引擎数量与拓扑。
- **壳侧保留的是部署期配置键**（安装/部署期由部署方或环境给定，不是终端用户在壳内可切换的形态）：

  | 配置键 | 含义 | 代码兜底默认值 |
  |---|---|---|
  | `DSH_DESKTOP_PORTAL_URL` | 门户（LibreChat 二开门户）地址 | `http://127.0.0.1:3080`（回环） |
  | `DSH_DESKTOP_CORE_URL` | platform-core 健康检查地址 | `http://127.0.0.1:3100`（回环） |
  | `DSH_DESKTOP_AUTO_START_CORE` | 是否由壳自管拉起/停止核心；打包态强制 `false` | `false` |

- **解析优先级（后层覆盖前层）**：包内 `config/desktop.default.env`（仅回环地址与相对路径）→ 人工放置的 `desktop.local.env`（打包态落在用户目录，未跟踪、不入库）→ 进程环境变量 `DSH_DESKTOP_*`（最高）。壳本身**不写**配置文件；两类文件名严格区分：人工覆盖是 `desktop.local.env`，不存在壳生成的 `desktop.env`。
- **多 endpoint 兼容（硬口径）**：
  1. 安装包**不写死**门户 `.env` / `librechat.yaml` 里的地址；门户侧 endpoint 由部署方在 LibreChat 配置。
  2. **不假设只有一个 DSH endpoint**：另一团队在 LibreChat 内做形态切换时，会新增 `/api/dsh/runtime*` 之类路由与两个 custom endpoint；壳只承载门户整页，不解析、不硬编码这些路由。
  3. 包内门户地址默认值只能是**回环地址**，且必须可被用户/部署经 `desktop.local.env` 或环境变量覆盖；代码与安装包里不得出现写死的远端 IP/域名。

## 6. 风险与工作量估算

### 6.1 内网（物理隔离）出包需要带进去的东西

| 类别 | 内容 | 现状 |
|---|---|---|
| Electron 运行时 | `electron-v33.4.11-win32-x64.zip`（109.70 MiB，哈希已复核） | 未采集 |
| 打包链 npm 闭包 | electron-builder@26.18.0 及 175 包 + `app-builder-bin` + `7zip-bin`（解包约 243 MiB，估算） | 未采集；需在联网机 `pnpm install` 后按 store 复算实体积 |
| Builder 外部 bundle | nsis-3.0.4.1 / nsis-resources-3.4.1 / winCodeSign-2.6.0（7.30 MiB，哈希已复核） | 未采集 |
| 打包机运行时 | Node 24（win-x64）+ pnpm 9.15.9（若打包机在内网）；既有离线包只带了 linux 运行时 | 未带 Windows 打包机运行时 |
| 源码产物 | `packages/desktop/dist` 编译产物 + 打包配置 + 图标/安装资源 | 待打包时生成 |

### 6.2 Mirror 方案与回退（2026-11-24 HEAD 实测）

| 用途 | 主用地址（实测 200） | 等价/回退 |
|---|---|---|
| npm registry | `https://registry.npmmirror.com` | 官方 `https://registry.npmjs.org`（联网期回退，VM 未单独测） |
| Electron 二进制 `ELECTRON_MIRROR` | `https://npmmirror.com/mirrors/electron/` | `https://registry.npmmirror.com/-/binary/electron/`；直连 `https://cdn.npmmirror.com/binaries/electron/`；GitHub release（联网期回退，内网不可达） |
| Builder 二进制 `ELECTRON_BUILDER_BINARIES_MIRROR` | `https://npmmirror.com/mirrors/electron-builder-binaries/` | `https://registry.npmmirror.com/-/binary/electron-builder-binaries/`；直连 `https://cdn.npmmirror.com/binaries/electron-builder-binaries/`；GitHub `electron-userland/electron-builder-binaries`（联网期回退） |

- 既有 `.npmrc` 已配 `electron_mirror`；`ELECTRON_BUILDER_BINARIES_MIRROR` 需在打包/采集配置补上。
- `artifacts.electronjs.org` 裸路径返回 400，**不可作为内网源**；内网断网后不访问任何镜像，闭包整体带入。

### 6.3 主要风险

1. **闭包体积估算偏差**：175 包闭包按 latest 解析求和，正式 lock 后版本/体积可能浮动；app-builder-bin 含三平台二进制，裁剪策略会影响打包后体积。需实装复算。
2. **版本线选择**：electron-builder latest 已是 v27 alpha（`27.0.0-alpha.15`），v26 线停在 `26.18.1`；v27 要求 Node ≥22.12.0、架构校验更严、配置有 breaking changes。P1 建议锁 **v26 stable**，避免 alpha 风险；升级 v27 单列评估。
3. **代码签名**：无 Authenticode 签名时，Windows SmartScreen 会拦截未签名安装包；测试包需标注，正式分发需备证书（内网自签或企业 CA）。
4. **交叉编译限制**：在 Windows 本机出 x64 包最顺；若改 Linux 打包机出 Windows 包需 Wine 链，本轮未评估。
5. **原生模块架构**：壳当前无自研 `.node` 模块；后续若引入原生依赖，必须按 win32-x64 取预编译包，不能搬 linux/arm64 产物（与既有服务端包纪律一致）。
6. **真引擎入包未决**：若 P1 要求安装包自带可运行引擎，工作量与风险显著高于纯壳，需另立评估。

### 6.4 工时估算（**估算**，待 Owner 点头后排期）

| 事项 | 估算工时 | 说明 |
|---|---:|---|
| 接入 electron-builder 配置 + 打包脚本 + 资源（图标/安装页） | 2–3 人日 | 含 NSIS 配置、目录/快捷方式/卸载规则 |
| 联网机采集闭包 + 体积/sha256 清单 + 离线复装验证 | 1–2 人日 | 对照既有服务端包的采集/校验流程 |
| 干净机器（或新用户目录）双击实测 + 残留/端口回归 | 1 人日 | 含等待页、健康探测、会话一轮、卸载清理 |
| 问题修复与封版 | 1–2 人日 | 视实测问题浮动 |
| **合计（纯壳 x64 安装包，不含真引擎入包）** | **约 5–8 人日** | 不含证书采购/签名流程、不含 ARM64 包 |

## 7. 明确建议（取舍理由，不模棱两可）

1. **闭包采集**：**建议做**。按 x64 单架构采集一份独立「桌面打包闭包」（Electron zip + builder bundle + npm store），采集期约 187 MiB 压缩 / 约 243 MiB 解包（估算，正式复算）；不并入服务端 arm64 总包，单独成包、单独 sha256 清单。
2. **arm64 桌面**：**建议 P1 不做**。只出 Windows x64；win32-arm64 列入后续可选增量（+5.12 MiB Electron 包，打包链可复用）。理由：首批终端无 ARM Windows 设备，v26+NSIS 的 arm64 安装器非原生，投入产出低。
3. **打包链版本**：**建议锁 electron-builder v26 stable（26.18.x）**，不上 v27 alpha；Node 用既有 24.x。
4. **形态范围**：**P1 只出纯壳安装包**（连本地/远端门户与健康入口），真引擎入包留 P2；待 Owner 拍板本地引擎形态后再评估第二版。
5. **前置动作**：Owner 点头后，先在联网测试机完成闭包采集与离线复装验证，再在干净 Windows 机器出第一版测试包（无签名、标注测试版），通过 §5 四项验收后再谈正式分发。

## 8. 边界与未做事项回执

- P1 评估本身未安装 electron-builder，未跑打包，无 exe/msi/nsis 安装物；未改根 `package.json` / `pnpm-lock.yaml`。桌面壳 P0 源码属另一个变更集，落在 `packages/desktop`（轻外壳 + 本地引擎管理入口），与本评估的打包链/闭包结论互不影响。
- 未触碰 `192.168.11.x` 生产网段。
- 未采集 playwright/puppeteer 浏览器二进制、mongodb-memory-server 等 E2E 配套（与既有离线包口径一致，不影响出包主链路）。
- 证据与脚本：`_probe/desktop-shell/P1-评估证据.md`、`p1_eval_01_env.py` … `p1_eval_11_versions.py`。
