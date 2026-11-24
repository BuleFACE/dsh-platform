<#
.SYNOPSIS
    DSH 桌面壳（P0）一条命令启动脚本。

.DESCRIPTION
    启动顺序（崩溃弹窗收口 ①）：
      1) 先完整执行 tsc 构建（tsconfig.build.json）；
      2) 校验 dist 下主进程必需模块齐全；缺任何一个 → 中文报错并退出，绝不进入 Electron；
      3) 校验通过后才拉起 Electron。

    自检模式：加 -Smoke 后窗口不可见、跑完自动退出，结论写入 .tmp\desktop-shell\shell.log，
    不弹任何对话框、不留常驻窗口（收口 ④）。

    沙箱回退：在受限会话里，Electron 二进制/入口位于含非 ASCII 字符的目录时
    可能在启动阶段即断点退出（0x80000003）。加 -TempCopy 会把 Electron 运行时与编译产物
    复制到纯 ASCII 临时目录后再启动；Owner 在正常桌面环境直接启动无需此开关。

.PARAMETER Smoke
    自检模式：不显示窗口、探测一轮后自动退出。

.PARAMETER NoBuild
    跳过 tsc 构建（仅调试用；仍会做 dist 完整性门禁）。

.PARAMETER TempCopy
    把 Electron 运行时与 dist 复制到纯 ASCII 临时目录后启动（受限会话回退）。

.EXAMPLE
    # 正常演示启动
    pwsh -File scripts\desktop\start-shell.ps1

.EXAMPLE
    # 自检（无感，自动退出）
    pwsh -File scripts\desktop\start-shell.ps1 -Smoke
#>

[CmdletBinding()]
param(
    [switch]$Smoke,
    [switch]$NoBuild,
    [switch]$TempCopy
)

$ErrorActionPreference = 'Stop'

# 脚本位于 scripts\desktop\；仓库根为其上两级，桌面包在 packages\desktop
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Resolve-Path (Join-Path $ScriptDir '..\..')
$PackageDir = Join-Path $RepoRoot 'packages\desktop'
$DistDir = Join-Path $PackageDir 'dist'

# 与 src/dist-check.ts 的 REQUIRED_DIST_MODULES 保持一致
$RequiredModules = @(
    'config.js', 'health.js', 'core-manager.js', 'status-view.js', 'wait-page.js',
    'window-options.js', 'menu.js', 'logger.js', 'preload.js', 'shared.js',
    'dist-check.js', 'main.js'
)

function Write-Info([string]$Message) { Write-Host "[desktop-shell] $Message" }
function Write-Fatal([string]$Message) {
    Write-Host "[desktop-shell][错误] $Message" -ForegroundColor Red
}

# 1) 完整构建 ---------------------------------------------------------------
if (-not $NoBuild) {
    Write-Info '执行 TypeScript 完整构建（tsc -p tsconfig.build.json）...'
    $tscBin = Join-Path $RepoRoot 'node_modules\typescript\bin\tsc'
    if (Test-Path $tscBin) {
        & node $tscBin -p (Join-Path $PackageDir 'tsconfig.build.json')
    } else {
        & pnpm --filter '@dsh/desktop' build
    }
    if ($LASTEXITCODE -ne 0) {
        Write-Fatal 'TypeScript 构建失败，已中止启动（未进入 Electron）。请先修复编译错误。'
        exit 1
    }
}

# 2) dist 完整性门禁 --------------------------------------------------------
if (-not (Test-Path $DistDir)) {
    Write-Fatal "编译产物目录不存在：$DistDir。请先完整构建，禁止在产物缺失时启动 Electron。"
    exit 1
}
$Missing = $RequiredModules | Where-Object { -not (Test-Path (Join-Path $DistDir $_)) }
if ($Missing.Count -gt 0) {
    Write-Fatal ('编译产物不完整，缺少模块：' + ($Missing -join '、') + '。')
    Write-Fatal '请先执行完整构建（pnpm --filter @dsh/desktop build），产物齐全后再启动；本脚本不会进入 Electron。'
    exit 1
}
Write-Info "dist 完整性校验通过（$($RequiredModules.Count) 个必需模块齐全）。"

# 3) 定位 Electron 二进制 ---------------------------------------------------
$ElectronPkg = Join-Path $PackageDir 'node_modules\electron'
$ElectronExe = Join-Path $ElectronPkg 'dist\electron.exe'
if (-not (Test-Path $ElectronExe)) {
    Write-Fatal "未找到 Electron 二进制：$ElectronExe。请先安装桌面包依赖。"
    exit 1
}

$AppEntry = Join-Path $DistDir 'main.js'
$LaunchArgs = New-Object System.Collections.Generic.List[string]

# 4) 受限会话 ASCII 临时目录回退 --------------------------------------------
if ($TempCopy) {
    $RuntimeRoot = Join-Path $env:LOCALAPPDATA 'Temp\dsh-shell-runtime'
    $VersionMarker = Join-Path $RuntimeRoot 'version.txt'
    $ElectronVersion = (Get-Content (Join-Path $ElectronPkg 'dist\version') -ErrorAction SilentlyContinue)
    $RuntimeDir = Join-Path $RuntimeRoot "electron-$ElectronVersion"
    $TempAppDir = Join-Path $env:LOCALAPPDATA 'Temp\dsh-shell-app'

    if (-not (Test-Path $RuntimeDir) -or -not (Test-Path $VersionMarker) -or
        ((Get-Content $VersionMarker -Raw).Trim() -ne $ElectronVersion)) {
        Write-Info "复制 Electron 运行时到 ASCII 临时目录：$RuntimeDir"
        Remove-Item $RuntimeDir -Recurse -Force -ErrorAction SilentlyContinue
        New-Item -ItemType Directory -Force $RuntimeDir | Out-Null
        Copy-Item (Join-Path $ElectronPkg 'dist\*') $RuntimeDir -Recurse -Force
        Set-Content $VersionMarker $ElectronVersion -Encoding ASCII
    }

    Write-Info "复制编译产物到 ASCII 临时目录：$TempAppDir"
    Remove-Item $TempAppDir -Recurse -Force -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force $TempAppDir | Out-Null
    Copy-Item (Join-Path $DistDir '*.js') $TempAppDir
    Copy-Item (Join-Path $DistDir '*.map') $TempAppDir -ErrorAction SilentlyContinue
    $ConfigSrc = Join-Path $PackageDir 'config'
    if (Test-Path $ConfigSrc) {
        Copy-Item $ConfigSrc (Join-Path $TempAppDir 'config') -Recurse -Force
    }

    $ElectronExe = Join-Path $RuntimeDir 'electron.exe'
    $AppEntry = Join-Path $TempAppDir 'main.js'
    # 受限会话内 Chromium 沙箱初始化会被拦，主进程兜底仍由应用内代码负责
    $LaunchArgs.Add('--no-sandbox')
}

$LaunchArgs.Add($AppEntry)
if ($Smoke) { $LaunchArgs.Add('--smoke') }

# 仓库根通过环境变量传给壳，保证日志/子进程入口仍解析到仓库
$env:DSH_DESKTOP_REPO_ROOT = $RepoRoot

Write-Info "启动 Electron：$ElectronExe"
Write-Info ("参数：" + ($LaunchArgs -join ' '))

& $ElectronExe @LaunchArgs
$code = $LASTEXITCODE
Write-Info "Electron 退出，退出码=$code"
exit $code
