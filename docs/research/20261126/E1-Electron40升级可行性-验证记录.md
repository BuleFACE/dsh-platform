# E1' · Electron 33 → 40 升级可行性验证记录

> 任务编号：E1'（对应 `工作清单.md` 三、P1 本地实验条目，本记录不改动该清单）
> 验证日期：2026-11-27（本机 UTC+8；探针日志时间戳为 UTC）
> 验证机器：Windows 11 x64，PowerShell 7.6.4
> 探针根目录：`D:\DoubaoRepo\DSHAgent\_probe\e1-electron40-20261127\`
> 边界：仅本机验证；未触碰内网、未触碰测试 VM 192.168.66.10、未触碰生产环境；未改造 `runtime\dsh`。

## 0. 环境与口径（实测）

| 项 | 值 | 来源 |
| --- | --- | --- |
| 系统 Node | v22.23.2（DSH 相关代码不得用此 Node 执行） | `node --version` |
| npm | 10.9.8 | `npm --version` |
| 便携 Node（DSH 运行口径） | v24.11.0，`D:\DoubaoRepo\tools\node-v24.11.0-win-x64\node.exe` | 便携 Node `--version` |
| npm registry | `https://registry.npmmirror.com` | 探针 `.npmrc` / 仓库 `.npmrc` |
| 现有桌面壳 | `packages\desktop`，Electron `^33.0.0`，CJS，运行时 dependencies 为空，preload 仅 `contextBridge/ipcRenderer` | `packages\desktop\package.json`、`src\preload.ts` |
| 引擎闭包 | `runtime\dsh`，`@deepseek-ai/dsh` 0.2.1-rc.3，62,899 文件 / 664,054,591 B | 实测盘点 |
| cordis 源码副本 | `_probe\plugin\dsh-facts\src\@deepseek-ai\dsh\node_modules\@deepseek-ai\cordis`，4.0.5，ESM（`"type": "module"`，main `lib/index.js`） | 副本 `package.json` |

---

## 1. 实测 1：Electron 40 主进程 `process.versions`

### 1.1 执行命令（可复制复现，pwsh 语法）

```powershell
$probe = 'D:\DoubaoRepo\DSHAgent\_probe\e1-electron40-20261127'
New-Item -ItemType Directory -Force -Path $probe | Out-Null
[System.IO.File]::WriteAllText("$probe\.npmrc", "registry=https://registry.npmmirror.com`nelectron_mirror=https://npmmirror.com/mirrors/electron/`n")
[System.IO.File]::WriteAllText("$probe\package.json", '{ "name": "e1-electron40-probe", "version": "1.0.0", "private": true, "main": "index.js" }')
Set-Location $probe

# 确认 40 线最新版本（npmmirror）
npm view electron@40 version registry=https://registry.npmmirror.com

# 安装精确版本
$env:npm_config_registry = 'https://registry.npmmirror.com'
$env:ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
npm install electron@40.10.6 --no-audit --no-fund

# GUI 主进程探针工程
New-Item -ItemType Directory -Force -Path "$probe\app40" | Out-Null
[System.IO.File]::WriteAllText("$probe\app40\index.js", @'
const { app } = require("electron");
const fs = require("fs");
const path = require("path");
const here = __dirname;
function ev(name, data) { fs.writeFileSync(path.join(here, name), typeof data === "string" ? data : JSON.stringify(data, null, 2)); }
app.whenReady().then(() => {
  const v = process.versions;
  const out = { electron: v.electron, node: v.node, chrome: v.chrome, v8: v.v8, modules: v.modules, napi: v.napi, platform: process.platform, arch: process.arch };
  ev("versions40.json", out);
  console.log("VERSIONS " + JSON.stringify(out));
  app.quit();
});
app.on("window-all-closed", () => app.quit());
'@)

# 启动（Start-Process 重定向标准流；早期裸传 .js 路径在本机出现过启动即崩，目录布局可稳定复现）
$e40 = "$probe\node_modules\electron\dist\electron.exe"
$p = Start-Process -FilePath $e40 -ArgumentList "`"$probe\app40`"", '--no-sandbox', '--disable-gpu' `
  -PassThru -RedirectStandardError "$probe\app40\err.log" -RedirectStandardOutput "$probe\app40\out.log"
Start-Sleep -Seconds 6
if (!$p.HasExited) { $p.Kill() } else { Write-Host "exited=$($p.ExitCode)" }
```

### 1.2 原始输出（未转述）

安装日志（`npm-install.log`）：

```
added 13 packages in 10s
```

包体积实测（`node_modules\electron`）：

| 指标 | 实测值 |
| --- | --- |
| npm 包精确版本 | 40.10.6 |
| 下载 zip（`%LOCALAPPDATA%\electron\Cache\electron-v40.10.6-win32-x64.zip`） | 138,171,008 B（约 131.77 MiB） |
| 解包 `dist` | 76 文件 / 346,360,820 B（约 330.32 MiB） |
| `dist\electron.exe` | 213,976,576 B（约 204.07 MiB） |
| 安装后探针 `node_modules`（仅 electron 包及其依赖） | 564 文件 / 360,353,196 B |
| 安装耗时 | 10.6 s |

主进程 stdout（`app40\out.log` 原文一行）：

```
VERSIONS {"electron":"40.10.6","node":"24.15.0","chrome":"144.0.7559.236","v8":"14.4.258.32-electron.0","modules":"143","napi":"10","platform":"win32","arch":"x64"}
```

落盘证据（`app40\versions40.json` 原文）：

```json
{
  "electron": "40.10.6",
  "node": "24.15.0",
  "chrome": "144.0.7559.236",
  "v8": "14.4.258.32-electron.0",
  "modules": "143",
  "napi": "10",
  "platform": "win32",
  "arch": "x64"
}
```

### 1.3 基线对照：现有 Electron 33.4.11（同机实测）

基线二进制：`node_modules\.pnpm\electron@33.4.11\node_modules\electron\dist\electron.exe`。
`app33b\versions33-gui.json` 原文：

```json
{
  "electron": "33.4.11",
  "node": "20.18.3",
  "chrome": "130.0.6723.191",
  "v8": "13.0.245.25-electron.0",
  "modules": "130",
  "napi": "9"
}
```

### 1.4 结论（实测口径，不照抄文档）

- **Electron 40.10.6 主进程内置 Node 为 24.15.0**，满足 DSH `node >=24 <25` 的硬约束。
- 任务前置假设“Electron 40 内置 Node 24.11.1”与官方 40.0.0 首发说明一致，但 **40.10.6 实测已回灌到 24.15.0**（Node 24.15.0 LTS，来源：https://nodejs.org/en/blog/release/v24.15.0/ ），以本机实测为准。
- 基线记录中的“Node 20.18.1”实测为 **20.18.3**，同样以实测为准。
- ABI 指标：`modules`（NODE_MODULE_VERSION）130 → **143**；`napi` 9 → **10**。
- Chromium 实测 130.0.6723.191 → **144.0.7559.236**；V8 13.0.245.25 → **14.4.258.32-electron.0**。

---

## 2. 实测 2：cordis 能否在 Electron 主进程 boot

### 2.1 源码副本事实（先于运行确认）

`@deepseek-ai\cordis\package.json`（副本）：

- 版本 4.0.5；`"type": "module"`；`main: "lib/index.js"`；`exports` 指向 `lib/index.js`。
- 运行时依赖：`@deepseek-ai/cosmokit`、`@standard-schema/spec`；peer 可选 `cordis-plugin-include/loader`。
- bundle 内裸 import 仅 `@deepseek-ai/cosmokit`；cosmokit 自身已打包、无外部裸依赖；无原生 addon。
- 导出符号含 `Context`、`Service`、`Fiber`、`RegistryService`、`EventsService`、`Logger` 等（清单见 `result.json`）。

### 2.2 执行命令（可复制复现）

```powershell
$probe = 'D:\DoubaoRepo\DSHAgent\_probe\e1-electron40-20261127'
$src = 'D:\DoubaoRepo\DSHAgent\_probe\plugin\dsh-facts\src\@deepseek-ai\dsh\node_modules'
$app = "$probe\app40-cordis"
New-Item -ItemType Directory -Force -Path "$app\node_modules\@deepseek-ai", "$app\node_modules\@standard-schema" | Out-Null
Copy-Item "$src\@deepseek-ai\cordis"    "$app\node_modules\@deepseek-ai\cordis"    -Recurse -Force
Copy-Item "$src\@deepseek-ai\cosmokit"  "$app\node_modules\@deepseek-ai\cosmokit"  -Recurse -Force
Copy-Item "$src\@standard-schema\spec"  "$app\node_modules\@standard-schema\spec"  -Recurse -Force

# 主进程脚本：CJS 入口内动态 import ESM，建 Context、注册最小插件、provide 服务、调用往返
[System.IO.File]::WriteAllText("$app\index.js", @'
const { app } = require("electron");
const fs = require("fs");
const path = require("path");
const here = __dirname;
const logs = [];
function ev(name, data) { fs.writeFileSync(path.join(here, name), typeof data === "string" ? data : JSON.stringify(data, null, 2)); }
function log(line) { logs.push(line); ev("cordis-run.log", logs.join("\n") + "\n"); console.log("[cordis-probe] " + line); }

app.whenReady().then(async () => {
  try {
    log("process.versions: electron=" + process.versions.electron + " node=" + process.versions.node + " chrome=" + process.versions.chrome);
    const cordis = await import("@deepseek-ai/cordis");
    log("dynamic import OK; exports=[" + Object.keys(cordis).join(", ") + "]");
    const { Context } = cordis;
    const ctx = new Context();
    const impl = { ping(n) { return "pong-" + n; }, echo(x) { return x; } };
    const plugin = { name: "probe-mini-plugin", apply(pluginCtx) {
      log("plugin apply invoked; pluginCtx=" + String(pluginCtx));
      pluginCtx.provide("probeSvc", impl);
      log("ctx.provide(probeSvc) done");
    } };
    const fiber = await ctx.plugin(plugin);
    log("ctx.plugin awaited; fiber.state=" + fiber.state + " (2=active)");
    const got = ctx.get("probeSvc");
    log("ctx.get(probeSvc) => " + (got === impl ? "same reference" : "DIFFERENT reference"));
    const reply = got.ping(42);
    const echoBack = got.echo({ ok: true, n: 7 });
    log("service roundtrip: ping(42) => " + JSON.stringify(reply) + "; echo => " + JSON.stringify(echoBack));
    if (reply !== "pong-42") throw new Error("roundtrip mismatch: " + reply);
    ev("result.json", { boot: "ok", reply, echoBack, fiberState: fiber.state, exports: Object.keys(cordis) });
    log("PROBE-RESULT: OK");
    app.quit();
  } catch (e) {
    ev("cordis-error.txt", (e && e.stack) || String(e));
    app.exit(1);
  }
});
'@)

$e40 = "$probe\node_modules\electron\dist\electron.exe"
$p = Start-Process -FilePath $e40 -ArgumentList "`"$app`"", '--no-sandbox', '--disable-gpu' `
  -PassThru -RedirectStandardError "$app\err.log" -RedirectStandardOutput "$app\out.log"
Start-Sleep -Seconds 10
if (!$p.HasExited) { $p.Kill() } else { Write-Host "exited=$($p.ExitCode)" }
```

### 2.3 原始输出（未转述）

`app40-cordis\cordis-run.log` 原文：

```
boot time 2026-11-26T18:02:08.279Z
process.versions: electron=40.10.6 node=24.15.0 chrome=144.0.7559.236
dynamic import OK; exports=[Context, CordisError, DisposableList, EventsService, Fiber, Inject, Logger, LoggerService, RegistryService, Service, ValidationError, buildOuterStack, c16, c256, composeError, createCallable, defaultFormatters, getPropertyDescriptor, getTraceable, isBailed, isConstructor, isObject, joinPrototype, resolveConfig, symbols, withProps]
Context instantiated: [object Object]
plugin apply invoked; pluginCtx=[object Object]
ctx.provide(probeSvc) done
ctx.plugin awaited; fiber.state=2 (2=active)
ctx.get(probeSvc) => same reference
service roundtrip: ping(42) => "pong-42"; echo => {"ok":true,"n":7}
PROBE-RESULT: OK
```

`app40-cordis\result.json` 原文：

```json
{
  "boot": "ok",
  "reply": "pong-42",
  "echoBack": { "ok": true, "n": 7 },
  "fiberState": 2,
  "exports": [
    "Context", "CordisError", "DisposableList", "EventsService", "Fiber", "Inject",
    "Logger", "LoggerService", "RegistryService", "Service", "ValidationError",
    "buildOuterStack", "c16", "c256", "composeError", "createCallable",
    "defaultFormatters", "getPropertyDescriptor", "getTraceable", "isBailed",
    "isConstructor", "isObject", "joinPrototype", "resolveConfig", "symbols", "withProps"
  ]
}
```

`err.log` 为 0 字节；无 `cordis-error.txt`。

### 2.4 对照实验：便携 Node v24.11.0（不经过 Electron）

`node-control.mjs` 同逻辑（纯 Node ESM，无 electron 依赖），由便携 Node 执行：

```powershell
$node = 'D:\DoubaoRepo\tools\node-v24.11.0-win-x64\node.exe'
Set-Location $app
& $node node-control.mjs
```

`node-control.log` 原文：

```
node v24.11.0 platform win32 x64
import OK; exports=[Context, CordisError, DisposableList, EventsService, Fiber, Inject, Logger, LoggerService, RegistryService, Service, ValidationError, buildOuterStack, c16, c256, composeError, createCallable, defaultFormatters, getPropertyDescriptor, getTraceable, isBailed, isConstructor, isObject, joinPrototype, resolveConfig, symbols, withProps]
roundtrip ping(42) => "pong-42"; sameRef=true
NODE-CONTROL-RESULT: OK
```

`node-control-result.json`：

```json
{ "boot": "ok", "reply": "pong-42" }
```

### 2.5 结论

- **cordis 4.0.5 在 Electron 40.10.6 主进程内 boot 成功**：Context 构造 → 插件 apply → `provide` 服务 → fiber 状态 2（active）→ `ctx.get` 同引用 → `ping(42)` 返回 `"pong-42"`、对象 `echo` 往返成功。
- 未出现 ESM loader 报错、未出现原生 addon ABI 报错、未出现 Node API 差异报错；cordis 为纯 JS ESM，Electron 主进程 CJS 内 `await import(...)` 动态加载链路可用。
- 对照实验排除“碰巧在 Electron 里跑通”：同一 cordis 在便携 Node 24.11.0 下同样 boot + 往返通过。
- 未覆盖项：本探针只验证 Context/插件/服务往返，未加载 DSH 全量插件集（loader、timer、include 等）；全量插件 boot 留 E3 引擎联调。

---

## 3. 实测 3：空壳窗口能否起来

### 3.1 执行命令（可复制复现）

```powershell
$probe = 'D:\DoubaoRepo\DSHAgent\_probe\e1-electron40-20261127'
$app = "$probe\app40-window"
New-Item -ItemType Directory -Force -Path $app | Out-Null
[System.IO.File]::WriteAllText("$app\index.js", @'
const { app, BrowserWindow } = require("electron");
const fs = require("fs");
const path = require("path");
const here = __dirname;
const logs = [];
function ev(name, data) { fs.writeFileSync(path.join(here, name), typeof data === "string" ? data : JSON.stringify(data, null, 2)); }
function log(line) { logs.push(line); ev("window-run.log", logs.join("\n") + "\n"); console.log("[window-probe] " + line); }
const html = "<!doctype html><html><head><meta charset='utf-8'><title>e1-probe</title></head><body><h1>Electron 40 empty shell probe</h1><p>did-finish-load check</p></body></html>";

app.whenReady().then(async () => {
  try {
    log("ready; electron=" + process.versions.electron + " node=" + process.versions.node + " chrome=" + process.versions.chrome);
    const win = new BrowserWindow({ width: 800, height: 600, show: false,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
    log("BrowserWindow created; bounds=" + JSON.stringify(win.getBounds()));
    win.webContents.on("did-finish-load", () => log("event did-finish-load; title=" + JSON.stringify(win.webContents.getTitle()) + "; url=" + win.webContents.getURL()));
    win.webContents.on("did-fail-load", (_e, code, desc, url) => log("event did-fail-load code=" + code + " desc=" + desc + " url=" + url));
    await win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
    await new Promise(r => setTimeout(r, 800));
    const size = win.getSize(); const bounds = win.getBounds();
    log("after load: getSize=" + JSON.stringify(size) + " bounds=" + JSON.stringify(bounds) + " title=" + JSON.stringify(win.webContents.getTitle()));
    const img = await win.webContents.capturePage();
    const png = img.toPNG();
    fs.writeFileSync(path.join(here, "screenshot.png"), png);
    log("screenshot.png saved; png bytes=" + png.length + " size=" + img.getSize().width + "x" + img.getSize().height);
    ev("window-result.json", { didFinishLoad: true, size, bounds, title: win.webContents.getTitle(), pngBytes: png.length, pngDim: [img.getSize().width, img.getSize().height] });
    log("PROBE-RESULT: OK");
    app.quit();
  } catch (e) { ev("window-error.txt", (e && e.stack) || String(e)); app.exit(1); }
});
app.on("window-all-closed", () => app.quit());
'@)

$e40 = "$probe\node_modules\electron\dist\electron.exe"
$p = Start-Process -FilePath $e40 -ArgumentList "`"$app`"", '--no-sandbox', '--disable-gpu' `
  -PassThru -RedirectStandardError "$app\err.log" -RedirectStandardOutput "$app\out.log"
Start-Sleep -Seconds 10
if (!$p.HasExited) { $p.Kill() } else { Write-Host "exited=$($p.ExitCode)" }
```

### 3.2 原始输出（未转述）

`app40-window\window-run.log` 原文：

```
ready; electron=40.10.6 node=24.15.0 chrome=144.0.7559.236
BrowserWindow created; bounds={"x":453,"y":209,"width":801,"height":601}
event did-finish-load; title="e1-probe"; url=data:text/html;charset=utf-8,%3C!doctype%20html%3E%3Chtml%3E%3Chead%3E%3Cmeta%20charset%3D'utf-8'%3E%3Ctitle%3Ee1-probe%3C%2Ftitle%3E%3C%2Fhead%3E%3Cbody%3E%3Ch1%3EElectron 40 empty shell probe%3C%2Fh1%3E%3Cp%3Edid-finish-load%20check%3C%2Fp%3E%3C%2Fbody%3E%3C%2Fhtml%3E
after load: getSize=[801,601] bounds={"x":453,"y":209,"width":801,"height":601} title="e1-probe"
screenshot.png saved; png bytes=15671 size=1179x806
PROBE-RESULT: OK
```

`window-result.json` 原文：

```json
{
  "didFinishLoad": true,
  "size": [801, 601],
  "bounds": { "x": 453, "y": 209, "width": 801, "height": 601 },
  "title": "e1-probe",
  "pngBytes": 15671,
  "pngDim": [1179, 806]
}
```

截图证据：`app40-window\screenshot.png`（PNG 文件头 `89 50 4E 47`，15,671 B，1179×806）。已目检：页面 H1 “Electron 40 empty shell probe” 与段落 “did-finish-load check” 渲染正常。

`err.log` 原文（环境缓存目录 ACL 噪声，非致命，探针未因此失败）：

```
[23392:1127/020420.711:ERROR:net\disk_cache\cache_util_win.cc:25] Unable to move the cache: 拒绝访问。 (0x5)
[23392:1127/020420.712:ERROR:net\disk_cache\disk_cache.cc:236] Unable to create cache
[23392:1127/020420.712:ERROR:gpu\ipc\host\gpu_disk_cache.cc:724] Gpu Cache Creation failed: -2
```

### 3.3 结论

- **空壳窗口起来成功**：`did-finish-load` 触发，标题 `e1-probe`，窗口 801×601（800×600 客户区 + 边框），截图落盘并目检通过。
- 探针 webPreferences 与现有桌面壳安全基线一致：`sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`。
- 启动期缓存目录“拒绝访问”为本机 `%APPDATA%\Electron` ACL 环境噪声；正式打包时 userData 指向受控目录即可规避，不构成代码阻断。

---

## 4. 升级成本清单（查证 + 实测）

### 4.1 Chromium 130 → 144 影响面

两端版本实测对齐：

| 指标 | Electron 33.4.11（实测） | Electron 40.10.6（实测） |
| --- | --- | --- |
| Chromium | 130.0.6723.191 | 144.0.7559.236 |
| Node | 20.18.3 | 24.15.0 |
| V8 | 13.0.245.25-electron.0 | 14.4.258.32-electron.0 |
| modules（NODE_MODULE_VERSION） | 130 | 143 |
| N-API | 9 | 10 |

官方对齐：Electron 40.0.0 首发基线 Chromium 144.0.7559.60 / Node 24.11.1 / V8 14.4（https://www.electronjs.org/blog/electron-40-0 ）；40.10.6 实测补丁位见 1.2 节。

逐项核查（覆盖任务要求的六个面）：

1. **remote 模块**：内置 `remote` 早在 Electron 14 已移除，需走 `@electron/remote` 独立包（https://www.electronjs.org/docs/latest/api/remote ）。本机扫描 `packages\desktop\src` 全部 `.ts`：无 `remote`、无 `@electron/remote`、无 `enableRemoteModule` 引用。**影响：无。**
2. **原生模块 ABI / rebuild**：`modules` 130 → 143。非 N-API（纯 V8/NAN）原生插件必须按 Electron 40 头文件用 `@electron/rebuild` 重编；N-API 插件 ABI 稳定、可向前兼容。现有桌面壳运行时 dependencies 为空，preload 仅 `contextBridge/ipcRenderer`，**壳内无原生插件需要重编**。引擎闭包内原生插件盘点见 4.3 节。
3. **asar integrity**：校验开关默认关闭，属打包期 fuse（`EnableEmbeddedAsarIntegrityValidation` + `OnlyLoadAppFromAsar`）；Windows 自 Electron ≥30 支持（https://www.electronjs.org/docs/latest/tutorial/asar-integrity ，fuses 说明 https://www.electronjs.org/docs/latest/tutorial/fuses/ ）。electron-builder 在 asar 启用时默认嵌入完整性 hash（https://www.electron.build/docs/features/security/ ）。**对运行时不阻断；打包期事项，归 E3。**
4. **webContents / printing**：现有壳用到的 webContents 能力仅 `did-finish-load`、`did-fail-load`、`closed`、`send`、`loadURL`、`getURL`、`getTitle`；**未使用** `print` / `printToPDF` / webviewTag。33→40 破坏性变更清单（https://www.electronjs.org/docs/latest/breaking-changes ）中未命中上述在用 API。
5. **沙箱与 CSP 默认值**：渲染进程沙箱自 Electron 20 起默认开启；`contextIsolation: true`、`nodeIntegration: false` 自 Electron 5 起为默认。现有 `window-options.ts` 已显式对齐；等待页 HTML 自带 CSP meta（`wait-page.ts`）。Electron 本身不注入默认页面 CSP，CSP 由页面/门户侧负责。**壳侧基线无需改；门户（LibreChat 二开）web 标准兼容性留 E3 联调复核。**
6. **Node 24 带来的 API 变化**：主进程运行时 20.18.3 → 24.15.0。迁移要点（https://nodejs.org/en/blog/migrations/v22-to-v24 ，https://nodejs.org/en/blog/release/v24.0.0 ）：OpenSSL 3.5 默认安全级 2（短密钥/RC4 被禁）；V8 13.6→14.4；Undici 7；`AsyncLocalStorage` 默认走 `AsyncContextFrame`；`URLPattern` 全局化；`url.parse()` 运行时弃用、`tls.createSecurePair` 移除、`SlowBuffer` 弃用、Zlib 类必须 `new`、`child_process` 不得再传 `args`。现有壳主进程仅用 `node:fs` / `node:os` / `node:path` / `setTimeout` / `process`，**未命中上述弃用面**。引擎侧本就按 `node>=24<25` 设计，2.4 节对照实验已在 Node 24.11.0 跑通 cordis。

### 4.2 electron-builder 兼容性（实测最小配置校验，未出完整安装包）

- 探针：`builder-probe\`，安装 `electron-builder@26.18.0`（276 包，8.7 s；engines `node >=14.0.0`，peerDependencies 未钉 Electron 版本）。
- 配置（`builder-probe\package.json` 的 `build` 字段）：`appId`、`productName`、`electronVersion: "40.10.6"`、`win.target: ["nsis"]`、`files: ["main.js"]`。
- 校验脚本 `config-check.cjs`：直接调用 `app-builder-lib` 的 `getConfig`（内置 scheme.json schema 校验）与 `getElectronVersion`，不触发下载与打包。

执行命令：

```powershell
$bp = 'D:\DoubaoRepo\DSHAgent\_probe\e1-electron40-20261127\builder-probe'
Set-Location $bp
npm install electron-builder@26.18.0 --no-audit --no-fund
& 'D:\DoubaoRepo\tools\node-v24.11.0-win-x64\node.exe' config-check.cjs
```

`config-check-result.json` 原文：

```json
{
  "node": "v24.11.0",
  "builderLibVersion": "26.18.0",
  "electronVersionResolved": "40.10.6",
  "resolvedConfig": {
    "directories": { "output": "dist", "buildResources": "build" },
    "appId": "com.dsh.probe",
    "productName": "E1Probe",
    "electronVersion": "40.10.6",
    "win": { "target": [ "nsis" ] },
    "files": [ { "filter": [ "main.js" ] } ]
  }
}
```

stdout 原文（`builder-probe\install.log` 之外的校验输出）：

```
  • loaded configuration  file=package.json ("build" field)
CONFIG-CHECK OK electronVersion=40.10.6 builder-lib=26.18.0
```

- **结论**：electron-builder 26.18.0 可解析并 schema 校验 Electron 40.10.6 配置，版本解析直达 `40.10.6`，无版本不兼容报错。
- **边界**：本次只做配置解析/dry-run 级校验，**未出 NSIS 安装包**；完整打包、代码签名、体积实测、干净环境冷启动归 E3。
- 旁证：公开 issue 中已有 26.4.0 / 26.7.0 / 26.8.1 配合 Electron 40 的实战记录（electron-userland/electron-builder GitHub issues）。

### 4.3 闭包重采范围：`runtime\dsh`（664MB）

闭包盘点实测：

| 目录 | 文件数 | 字节 |
| --- | --- | --- |
| `lib` | 15 | 51,665 |
| `config` | 1 | 916 |
| `node_modules` | 62,877 | 663,977,692 |
| **合计** | **62,899** | **664,054,591** |

原生产物清单（扩展名统计 + 逐文件核实）：

| 类别 | 产物（路径节选自 `node_modules`） | 体积 | 判据（实测） | Electron 40 是否需要重采/重编 |
| --- | --- | --- | --- | --- |
| N-API 插件 | `@img/sharp-win32-x64/sharp-win32-x64-0.35.5.node` | 433.5 KB | 二进制扫描 `napi_*` 符号 64 处、`v8::` 标记 0 | 不需要按 Electron ABI 重编；N-API 向前兼容 |
| N-API 插件 | `@koromix/koffi-win32-x64/koffi.node` | 1,018.5 KB | `napi_*` 103 处、`v8::` 0 | 同上 |
| N-API 插件 | `node-addon-require-builtin-win32-x64-msvc/win32-x64-msvc-napi-v9.node` | 335.5 KB | 文件名显式 `napi-v9`；`napi_*` 45 处、`v8::` 0 | 同上 |
| N-API 插件 | `node-pty/prebuilds/win32-x64/conpty.node`、`win32-arm64/conpty.node` | 272.5 / 284.5 KB | `napi_*` 52 处、`v8::` 0；依赖 `node-addon-api ^7.1.0` | 同上 |
| N-API 插件 | `node-pty/prebuilds/.../conpty_console_list.node`（x64/arm64） | 119.5 / 131.5 KB | `napi_*` 43 处、`v8::` 0 | 同上 |
| 独立二进制 | `@vscode/ripgrep-win32-x64/bin/rg.exe` | 5,302.5 KB（约 5.18 MB） | 独立可执行，无 Node/Electron 绑定 | 不重采；仅随 OS/arch |
| 独立二进制 | `node-pty`：`OpenConsole.exe` ×4（prebuilds 与 `third_party/conpty/1.25.260303002` 各含 x64/arm64 一份），合计约 4,244 KB；`conpty.dll` ×4（同双份结构），合计约 423 KB | 约 4.66 MB | 控制台宿主组件，无 ABI 绑定 | 不重采；跨 arch 按目标补包 |
| 随包动态库 | sharp 平台包内 `libvips-42.dll`（18,572.5 KB）、`libvips-cpp-8.18.7.dll`（325.5 KB） | 约 18.46 MB | 随 sharp 预编译平台包分发 | 不重编；跨平台换对应 libvips 包 |
| WASM | `@deepseek-ai/libreoffice-kit-wasm/assets/soffice.wasm` | 121.92 MB（127,844,128 B） | WASM，ABI 中立 | 不重采 |
| 平台包缺位 | `sherpa-onnx-node@1.13.8`（JS 绑定 61.2 KB） | — | `addon.js` 按 `sherpa-onnx-<platform>-<arch>` 解析平台原生包；Windows 闭包内未装对应平台包 | 若启用语音能力，需按目标 OS/arch 补采平台包（N-API，但需匹配 onnxruntime 原生库） |
| 纯 JS | 其余顶层包（共 193 个顶层目录）中的 JS 部分 | — | 与 Electron 版本无关 | 不重采；按 Node 24 兼容性复核依赖 |

**关键架构判据**：既定方案中 DSH 引擎以**独立子进程 + 便携 Node 24.11.0** 运行，闭包内原生插件加载在引擎子进程的 Node 运行时里，**不加载进 Electron 主进程/渲染进程**。因此 Electron 33→40 的 `modules 130→143` ABI 变化**不冲击本闭包**；闭包原生插件的编译目标是 Node 24，不是 Electron 40。若后续改为把引擎内嵌进 Electron 主进程：上述 N-API 插件仍可免重编，任何非 N-API（纯 V8/NAN）插件才必须用 `@electron/rebuild` 按 E40 头文件重编。

**现场编译风险**：闭包内未发现 `build/Release` 现场编译产物；`node-pty`、`sharp` 仅各带 `binding.gyp` 元数据。离线环境不得依赖现场 node-gyp 编译，所有原生件必须以预编译平台包形式入包。

### 4.4 Win10 1809（build 17763）兼容性

- 官方来源：Electron v40.10.6 tag README（https://raw.githubusercontent.com/electron/electron/v40.10.6/README.md ）平台段原文：

  > *Windows (Windows 10 and up): Electron provides ia32 (x86), x64 (amd64), and arm64 binaries for Windows. … Support for Windows 7, 8 and 8.1 was removed in Electron 23, in line with Chromium's Windows deprecation policy.*

- 官方文档只写到 “Windows 10 and up”，**未公布 Win10 子版本/build 号下限**；Win7/8/8.1 支持在 E23 移除（https://www.electronjs.org/blog/windows-7-to-8-1-deprecation-notice ）。
- 本次实测机为 Windows 11 x64，**未在 Win10 1809（17763）真机验证**；1809 属 Windows 10，文档层面未被明确排除，但 Chromium 144 可能引用更高 build 的 Win10 API，存在未证实风险。
- **处置**：该子项挂 Q7，E3 打包后必须在内网 Win10 终端机冷启冒烟复核；不得把“文档写 Windows 10 and up”当作 1809 已验收结论。
- 旁注：E40 分支在 Electron latest-3 发布策略下已进入 EOL 窗口（不再随主线拿安全更新）；中长期选型应评估 41/42/43/45 轨迹。本项只回答 33→40 的可行性，不替代版本路线决策。

---

## 5. 总结论

### 5.1 明确判断：**内嵌可行（本机 Win11 x64 实测通过）**

三条实测链路全部通过：

1. Electron **40.10.6** 主进程 Node **24.15.0**，满足 DSH `node>=24<25`；Chromium 144.0.7559.236。
2. cordis **4.0.5** ESM 在主进程内 Context boot、插件注册、服务 `provide/get` 与往返调用全部成功；便携 Node 24.11.0 对照同样通过。
3. 空壳窗口 `did-finish-load` 通过，截图落盘并目检通过；安全基线（sandbox / contextIsolation / nodeIntegration）与现有壳一致。

### 5.2 保留项（不得据此判“全绿”）

- Win10 1809 真机未验（Q7）。
- 未做完整 NSIS 打包、签名与体积实测（E3）。
- 未加载 DSH 全量插件集做 boot 压测（E3 引擎联调）。
- E40 分支已 EOL，版本路线需另案评估。

### 5.3 替代方案（若 E3 打包或 1809 验收受阻）

桌面壳锁定**子进程 + 便携 Node 24.11.0** 作为引擎运行时；Electron 进程内只保留窗口、菜单、IPC 接口与状态桥接，不内嵌引擎运行时与原生闭包。该形态下 Electron 版本只承担壳的角色，引擎兼容性由便携 Node 24 独立保证，可绕开 Electron ABI / 旧系统兼容风险。

---

## 6. 证据文件清单（绝对路径）

| 证据 | 路径 |
| --- | --- |
| 探针根 | `D:\DoubaoRepo\DSHAgent\_probe\e1-electron40-20261127\` |
| E40 版本指纹（GUI） | `...\app40\versions40.json`、`...\app40\out.log`、`...\app40\ready.txt` |
| 33 基线版本指纹 | `...\app33b\versions33-gui.json`、`...\baseline33\versions33.json` |
| cordis boot 日志/结果 | `...\app40-cordis\cordis-run.log`、`...\app40-cordis\result.json`、`...\app40-cordis\index.js` |
| Node 24 对照实验 | `...\app40-cordis\node-control.mjs`、`...\app40-cordis\node-control.log`、`...\app40-cordis\node-control-result.json` |
| 窗口探针日志/结果/截图 | `...\app40-window\window-run.log`、`...\app40-window\window-result.json`、`...\app40-window\screenshot.png`、`...\app40-window\index.js` |
| builder 配置校验 | `...\builder-probe\config-check.cjs`、`...\builder-probe\config-check-result.json`、`...\builder-probe\install.log`、`...\builder-probe\package.json` |
| 官方文档快照 | `...\breaking-changes.html`、`...\README-v40.10.6.md` |
| 安装日志 | `...\npm-install.log` |

## 7. 给 `工作清单.md` E1' 条目的建议

- 建议状态：**`[x]`**（本机 Win11 x64 可行性实测通过；1809 真机验收、完整 NSIS 打包、全量插件 boot 压测分别留 Q7 / E3 / E3，不阻塞本条目结论）。
- 一行结论摘要：**E40.10.6 主进程 Node 24.15.0 / Chromium 144，cordis boot 与空壳窗口本机实测通过，内嵌路线可行；Win10 1809 真机验证与 NSIS 打包留 E3/Q7，壳内无原生插件需按 ABI 重编。**
