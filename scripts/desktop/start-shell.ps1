<#
.SYNOPSIS
    DSH 桌面壳（P0）一条命令启动脚本（Windows PowerShell 5.1 与 PowerShell 7 双兼容）。

.DESCRIPTION
    启动顺序：
      1) 解析 Node（不依赖 PATH）：%DSH_NODE_HOME% → 仓库上一级 ..\tools\node-*\node.exe → PATH 兜底；
      2) 完整执行 tsc 构建（tsconfig.build.json；用解析到的 Node 直接跑 tsc，不依赖 pnpm）；
      3) 校核 dist 下主进程必需模块齐全；缺任何模块 → 中文报错退出，绝不进入 Electron；
      4) 判定是否需要 ASCII 临时目录（见下方“临时目录判定”），再拉起 Electron。

    临时目录判定（-TempCopy 的触发依据）：
      · 仓库绝对路径含非 ASCII 字符（正则 [^\x00-\x7F]）；或
      · 受限会话特征：DSH_DESKTOP_RESTRICTED=1、SESSIONNAME 为 Services*、或 [Environment]::UserInteractive 为 false；
      命中任一即自动启用临时目录副本（不需要用户手动加开关）；要强制直启请加 -Direct。

    自检模式：加 -Smoke 后窗口不可见、跑完自动退出，结论写入 .tmp\desktop-shell\shell.log。

.PARAMETER Smoke
    自检模式：不显示窗口、探测一轮后自动退出。

.PARAMETER NoBuild
    跳过 tsc 构建（仅调试用；仍会做 dist 完整性门禁）。

.PARAMETER TempCopy
    强制把 Electron 运行时与编译产物复制到纯 ASCII 临时目录后启动。

.PARAMETER Direct
    强制直启（禁用自动临时目录判定）；仅当确认当前环境直启不会断点退出时使用。

.EXAMPLE
    # 推荐入口（cmd 主入口，Windows PowerShell 5.1 即可）
    scripts\desktop\start-shell.cmd

.EXAMPLE
    # 等价写法（显式调用 5.1 或 PowerShell 7）
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\desktop\start-shell.ps1

.EXAMPLE
    # 自检（无感，自动退出）
    scripts\desktop\start-shell.cmd -Smoke
#>

[CmdletBinding()]
param(
    [switch]$Smoke,
    [switch]$NoBuild,
    [switch]$TempCopy,
    [switch]$Direct
)

$ErrorActionPreference = 'Stop'

# 脚本位于 scripts\desktop\；仓库根为其上两级，桌面包在 packages\desktop
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = (Resolve-Path (Join-Path $ScriptDir '..\..')).Path
$PackageDir = Join-Path $RepoRoot 'packages\desktop'
$DistDir = Join-Path $PackageDir 'dist'
$LogDir = Join-Path $RepoRoot '.tmp\desktop-shell'
$LaunchLog = Join-Path $LogDir 'launch.log'
$null = New-Item -ItemType Directory -Force $LogDir -ErrorAction SilentlyContinue

# 与 src/dist-check.ts 的 REQUIRED_DIST_MODULES 保持一致
$RequiredModules = @(
    'config.js', 'health.js', 'core-manager.js', 'local-engine-env.js', 'local-engine-manager.js',
    'status-view.js', 'wait-page.js', 'window-options.js', 'menu.js', 'logger.js', 'preload.js',
    'shared.js', 'dist-check.js', 'main.js'
)

function Write-Log([string]$Message, [string]$Level = 'INFO') {
    $line = '[' + (Get-Date -Format 'yyyy-MM-ddTHH:mm:ss') + '] ' + $Level + ' ' + $Message
    if ($Level -eq 'ERROR') {
        Write-Host ('[desktop-shell][错误] ' + $Message) -ForegroundColor Red
    } else {
        Write-Host ('[desktop-shell] ' + $Message)
    }
    try {
        # 启动日志单独落 UTF-8 文件，避免控制台代码页差异导致中文乱码
        [System.IO.File]::AppendAllText($LaunchLog, $line + "`r`n", (New-Object System.Text.UTF8Encoding($false)))
    } catch {
        # 日志写盘失败不阻断启动
    }
}

# ---------------------------------------------------------------------------
# 1) 解析 Node（不依赖 PATH）
# ---------------------------------------------------------------------------
function Resolve-NodeExe {
    $fromHome = $env:DSH_NODE_HOME
    if ($fromHome -and $fromHome.Trim().Length -gt 0) {
        $candidate = Join-Path $fromHome 'node.exe'
        if (Test-Path -LiteralPath $candidate) { return $candidate }
        Write-Log ('DSH_NODE_HOME 指向的目录下没有 node.exe：' + $fromHome) 'WARN'
    }

    # 仓库上一级的便携工具目录：..\tools\node-*\node.exe（相对探测，不含任何本机绝对路径）
    $toolsDir = Join-Path (Split-Path -Parent $RepoRoot) 'tools'
    if (Test-Path -LiteralPath $toolsDir) {
        $candidates = Get-ChildItem -LiteralPath $toolsDir -Directory -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -like 'node*' } |
            Sort-Object Name -Descending
        foreach ($dir in $candidates) {
            $exe = Join-Path $dir.FullName 'node.exe'
            if (Test-Path -LiteralPath $exe) { return $exe }
        }
    }

    $onPath = Get-Command node -ErrorAction SilentlyContinue
    if ($onPath -and $onPath.Source) { return $onPath.Source }
    return $null
}

$NodeExe = Resolve-NodeExe
if (-not $NodeExe) {
    if (-not $NoBuild) {
        Write-Log '未找到 node.exe（已依次探测 DSH_NODE_HOME、仓库上一级 tools\node-*\、PATH）。请设置环境变量 DSH_NODE_HOME 指向 Node 安装目录后重试；若产物已构建完成，可用 -NoBuild 跳过构建直接启动。' 'ERROR'
        exit 1
    }
    Write-Log '未找到 node.exe，但已指定 -NoBuild 且产物齐全时仍可继续。' 'WARN'
} else {
    Write-Log ('使用 Node：' + $NodeExe)
}

# ---------------------------------------------------------------------------
# 2) 完整构建（tsc 由 Node 直接执行，pnpm 仅作兜底）
# ---------------------------------------------------------------------------
if (-not $NoBuild) {
    $tscBin = Join-Path $RepoRoot 'node_modules\typescript\bin\tsc'
    if (Test-Path -LiteralPath $tscBin) {
        Write-Log '执行 TypeScript 完整构建（tsc -p tsconfig.build.json）...'
        & $NodeExe $tscBin -p (Join-Path $PackageDir 'tsconfig.build.json')
        $buildCode = $LASTEXITCODE
    } else {
        $pnpmCmd = Get-Command pnpm -ErrorAction SilentlyContinue
        if ($pnpmCmd -and $pnpmCmd.Source) {
            Write-Log '未找到本地 tsc，改用 pnpm 构建（兜底路径）。'
            & pnpm --filter '@dsh/desktop' build
            $buildCode = $LASTEXITCODE
        } else {
            Write-Log ('未找到 TypeScript 编译器：' + $tscBin + '；也没有可用的 pnpm。请先安装依赖（pnpm install）后重试。') 'ERROR'
            exit 1
        }
    }
    if ($buildCode -ne 0) {
        Write-Log 'TypeScript 构建失败，已中止启动（未进入 Electron）。请先修复编译错误。' 'ERROR'
        exit 1
    }
} else {
    Write-Log '已指定 -NoBuild，跳过构建，仅做产物门禁。'
}

# ---------------------------------------------------------------------------
# 3) dist 完整性门禁
# ---------------------------------------------------------------------------
if (-not (Test-Path -LiteralPath $DistDir)) {
    Write-Log ('编译产物目录不存在：' + $DistDir + '。请先完整构建，禁止在产物缺失时启动 Electron。') 'ERROR'
    exit 1
}
$Missing = @()
foreach ($m in $RequiredModules) {
    if (-not (Test-Path -LiteralPath (Join-Path $DistDir $m))) { $Missing += $m }
}
if ($Missing.Count -gt 0) {
    Write-Log ('编译产物不完整，缺少模块：' + ($Missing -join '、') + '。') 'ERROR'
    Write-Log '请先执行完整构建（去掉 -NoBuild 重新运行本脚本），产物齐全后再启动；本脚本不会进入 Electron。' 'ERROR'
    exit 1
}
Write-Log ('dist 完整性校验通过（' + $RequiredModules.Count + ' 个必需模块齐全）。')

# ---------------------------------------------------------------------------
# 4) Electron 二进制
# ---------------------------------------------------------------------------
$ElectronPkg = Join-Path $PackageDir 'node_modules\electron'
$ElectronExe = Join-Path $ElectronPkg 'dist\electron.exe'
if (-not (Test-Path -LiteralPath $ElectronExe)) {
    Write-Log ('未找到 Electron 二进制：' + $ElectronExe + '。请先安装桌面包依赖。') 'ERROR'
    exit 1
}

$AppEntry = Join-Path $DistDir 'main.js'
$LaunchArgs = New-Object System.Collections.Generic.List[string]

# ---------------------------------------------------------------------------
# 5) 临时目录判定（自动，避免用户手动加开关）
# ---------------------------------------------------------------------------
function Test-NonAsciiPath([string]$Path) {
    if ($Path -match '[^\x00-\x7F]') { return $true }
    return $false
}

function Test-RestrictedSession {
    if ($env:DSH_DESKTOP_RESTRICTED -eq '1') { return $true }
    if ($env:SESSIONNAME -and ($env:SESSIONNAME -like 'Services*')) { return $true }
    try {
        if (-not [Environment]::UserInteractive) { return $true }
    } catch {
        # 查询失败不视为受限
    }
    return $false
}

$nonAscii = Test-NonAsciiPath $RepoRoot
$restricted = Test-RestrictedSession
$useTempCopy = $false
if ($TempCopy) {
    $useTempCopy = $true
    Write-Log '临时目录：已通过 -TempCopy 强制启用。'
} elseif ($Direct) {
    $useTempCopy = $false
    Write-Log '临时目录：已通过 -Direct 强制直启。'
} elseif ($nonAscii -or $restricted) {
    $useTempCopy = $true
    $reason = @()
    if ($nonAscii) { $reason += '仓库路径含非 ASCII 字符' }
    if ($restricted) { $reason += '受限会话特征' }
    Write-Log ('临时目录：自动启用（判定依据：' + ($reason -join ' + ') + '）。')
} else {
    Write-Log '临时目录：直启（路径为纯 ASCII 且非受限会话）。'
}

if ($useTempCopy) {
    $RuntimeRoot = Join-Path $env:LOCALAPPDATA 'Temp\dsh-shell-runtime'
    $VersionMarker = Join-Path $RuntimeRoot 'version.txt'
    $ElectronVersion = ''
    $versionFile = Join-Path $ElectronPkg 'dist\version'
    if (Test-Path -LiteralPath $versionFile) {
        $ElectronVersion = (Get-Content -LiteralPath $versionFile -ErrorAction SilentlyContinue | Select-Object -First 1)
    }
    if (-not $ElectronVersion) { $ElectronVersion = 'unknown' }
    $RuntimeDir = Join-Path $RuntimeRoot ('electron-' + $ElectronVersion)
    $TempAppDir = Join-Path $env:LOCALAPPDATA 'Temp\dsh-shell-app'

    $needCopy = $true
    if ((Test-Path -LiteralPath $RuntimeDir) -and (Test-Path -LiteralPath $VersionMarker)) {
        $marker = (Get-Content -LiteralPath $VersionMarker -Raw).Trim()
        if ($marker -eq $ElectronVersion) { $needCopy = $false }
    }
    if ($needCopy) {
        Write-Log ('复制 Electron 运行时到 ASCII 临时目录：' + $RuntimeDir)
        if (Test-Path -LiteralPath $RuntimeDir) { Remove-Item -LiteralPath $RuntimeDir -Recurse -Force -ErrorAction SilentlyContinue }
        $null = New-Item -ItemType Directory -Force $RuntimeDir
        Copy-Item (Join-Path $ElectronPkg 'dist\*') $RuntimeDir -Recurse -Force
        Set-Content -LiteralPath $VersionMarker -Value $ElectronVersion -Encoding ASCII
    }

    Write-Log ('复制编译产物到 ASCII 临时目录：' + $TempAppDir)
    if (Test-Path -LiteralPath $TempAppDir) { Remove-Item -LiteralPath $TempAppDir -Recurse -Force -ErrorAction SilentlyContinue }
    $null = New-Item -ItemType Directory -Force $TempAppDir
    Copy-Item (Join-Path $DistDir '*.js') $TempAppDir
    Copy-Item (Join-Path $DistDir '*.map') $TempAppDir -ErrorAction SilentlyContinue
    $ConfigSrc = Join-Path $PackageDir 'config'
    if (Test-Path -LiteralPath $ConfigSrc) {
        Copy-Item $ConfigSrc (Join-Path $TempAppDir 'config') -Recurse -Force
    }

    $ElectronExe = Join-Path $RuntimeDir 'electron.exe'
    $AppEntry = Join-Path $TempAppDir 'main.js'
    # 受限会话内 Chromium 沙箱初始化会被拦；应用内兜底仍由主进程代码负责
    $LaunchArgs.Add('--no-sandbox')
}

$LaunchArgs.Add($AppEntry)
if ($Smoke) { $LaunchArgs.Add('--smoke') }

# 仓库根通过环境变量传给壳，保证日志/子进程入口仍解析到仓库
$env:DSH_DESKTOP_REPO_ROOT = $RepoRoot

Write-Log ('启动 Electron：' + $ElectronExe)
Write-Log ('参数：' + ($LaunchArgs -join ' '))

& $ElectronExe @LaunchArgs
$code = $LASTEXITCODE
Write-Log ('Electron 退出，退出码=' + $code)
exit $code
