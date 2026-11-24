<#
.SYNOPSIS
    回滚 platform-core 到 local mock 引擎（mock -> dsh-bridge/scheduler 切换失败时的逃生脚本）。

.DESCRIPTION
    只读勘察配套回滚预案（见 docs/dsh-engine-switch-rollback-prep.md）。执行内容：
      1. 校验并把 config/local.yaml 还原到 HEAD 的 mock 基线（仅这一个文件，不动 base/test/prod）；
      2. 清掉注入的 DSH_ENV 与 DSH__* 环境变量（当前会话 + 新起子进程）；
      3. 停掉占用目标端口、且命令行匹配 platform-core/dist/main.js 的旧进程（匹配不上则中止，不误杀）；
      4. 以干净环境重启 node packages/platform-core/dist/main.js；
      5. 轮询 /healthz，直到 env=local 且 adapter=mock。

    不修改任何其它配置文件，不重启门户(3080)/Mongo，不触碰 VM 与 192.168.11.x 网段。

.PARAMETER Port
    platform-core 监听端口，默认 3100。

.PARAMETER RepoRoot
    仓库根目录，默认取脚本上级目录。

.PARAMETER NodePath
    node 可执行文件路径；留空时按 $env:DSH_NODE_HOME → PATH → 仓库 tools/ 便携目录顺序探测。

.PARAMETER DryRun
    只打印将要执行的动作；不还原文件、不杀进程、不重启。

.EXAMPLE
    pwsh -NoProfile -ExecutionPolicy Bypass -File scripts\rollback-platform-core-to-mock.ps1
    pwsh -NoProfile -ExecutionPolicy Bypass -File scripts\rollback-platform-core-to-mock.ps1 -DryRun
#>
[CmdletBinding()]
param(
    [int]$Port = 3100,
    [string]$RepoRoot = (Split-Path $PSScriptRoot -Parent),
    [string]$NodePath = '',
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$Entrypoint = 'packages/platform-core/dist/main.js'
$LocalYamlRel = 'config/local.yaml'
$HealthUrl = "http://127.0.0.1:$Port/healthz"
$LogDir = Join-Path $RepoRoot '.tmp'
$LogFile = Join-Path $LogDir 'rollback-platform-core.log'

function Write-Step($msg) { Write-Host "`n[回滚] $msg" -ForegroundColor Cyan }
function Abort($msg) { Write-Host "[中止] $msg" -ForegroundColor Red; exit 1 }

# ---------- 解析 node / git：参数 → 环境变量 → PATH → 常见位置/仓库 tools 探测（不带本机绝对路径） ----------
function Resolve-NodeExe {
    if ($NodePath) {
        if (Test-Path $NodePath) { return $NodePath }
        Abort "NodePath 指定的 node 不存在：$NodePath"
    }
    if ($env:DSH_NODE_HOME) {
        $candidate = Join-Path $env:DSH_NODE_HOME 'node.exe'
        if (Test-Path $candidate) { return $candidate }
        Abort "DSH_NODE_HOME 指定的目录下未找到 node.exe：$env:DSH_NODE_HOME"
    }
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $toolsDir = Join-Path $RepoRoot 'tools'
    if (Test-Path $toolsDir) {
        $probe = Get-ChildItem -Path $toolsDir -Recurse -Filter 'node.exe' -ErrorAction SilentlyContinue |
            Where-Object { $_.FullName -match 'node-v?\d' } | Select-Object -First 1
        if ($probe) { return $probe.FullName }
    }
    Abort '未找到 node：请设置 $env:DSH_NODE_HOME、将 node 前置到 PATH，或用 -NodePath 显式指定。'
}

function Resolve-GitExe {
    $cmd = Get-Command git -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $common = @(
        'C:\Program Files\Git\cmd\git.exe',
        'C:\Program Files (x86)\Git\cmd\git.exe'
    )
    foreach ($g in $common) { if (Test-Path $g) { return $g } }
    Abort '未找到 git：请将 Git 安装目录前置到 PATH，或安装 Git for Windows。'
}

$NodeExe = Resolve-NodeExe
$GitExe = Resolve-GitExe

# ---------- 前置校验 ----------
Write-Step '前置校验'
if (-not (Test-Path (Join-Path $RepoRoot $Entrypoint))) { Abort "入口不存在：$Entrypoint（仓库根：$RepoRoot）" }
if (-not (Test-Path $NodeExe)) { Abort "node 不存在：$NodeExe" }
$localYaml = Join-Path $RepoRoot $LocalYamlRel
if (-not (Test-Path $localYaml)) { Abort "缺少 $LocalYamlRel，无法还原 mock 基线" }

$isGitRepo = $false
if (Test-Path (Join-Path $RepoRoot '.git')) { $isGitRepo = $true }

# ---------- 1. 还原 config/local.yaml 到 HEAD ----------
Write-Step "1. 还原 $LocalYamlRel 到 HEAD 基线"
if ($isGitRepo) {
    & $GitExe -C $RepoRoot diff --quiet -- $LocalYamlRel
    $diffExit = $LASTEXITCODE
    if ($diffExit -ne 0) {
        Write-Host "  检测到 $LocalYamlRel 相对 HEAD 有改动，准备还原："
        & $GitExe -C $RepoRoot diff -- $LocalYamlRel
        if ($DryRun) {
            Write-Host '  [DryRun] 未执行 git checkout。'
        } else {
            & $GitExe -C $RepoRoot checkout -- $LocalYamlRel
            if ($LASTEXITCODE -ne 0) { Abort "git checkout 还原 $LocalYamlRel 失败" }
            Write-Host '  已还原到 HEAD 基线。'
        }
    } else {
        Write-Host "  $LocalYamlRel 与 HEAD 一致，无需还原。"
    }
    # 还原后必须仍是 mock 口径（adapter: mock）
    $yamlText = Get-Content $localYaml -Raw
    if ($yamlText -notmatch 'adapter:\s*mock') {
        Abort "$LocalYamlRel 基线中未找到 adapter: mock，需人工核对后再回滚。"
    }
} else {
    Write-Host '  非 git 仓库：仅校验当前文件含 adapter: mock，不做还原。'
    if ((Get-Content $localYaml -Raw) -notmatch 'adapter:\s*mock') {
        Abort "$LocalYamlRel 当前不是 mock 口径，需人工核对后再回滚。"
    }
}

# ---------- 2. 定位旧进程（命令行必须匹配 platform-core 入口） ----------
Write-Step "2. 定位端口 $Port 上的 platform-core 进程"
$procId = $null
$conns = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue
if ($conns) {
    $procId = ($conns | Select-Object -First 1).OwningProcess
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$procId" -ErrorAction SilentlyContinue
    if (-not $proc) { Abort "端口 $Port 被 PID $procId 占用，但进程已不存在。" }
    $cmdLine = [string]$proc.CommandLine
    if ($cmdLine -notmatch 'platform-core[\\/]dist[\\/]main\.js') {
        Abort "端口 $Port 被 PID $procId 占用，但命令行不是 platform-core 入口：`n  $cmdLine`n为避免误杀，已中止。"
    }
    Write-Host "  命中旧进程 PID=$procId`n  $cmdLine"
} else {
    Write-Host "  端口 $Port 当前无监听进程，跳过停止步骤。"
}

# ---------- 3. 清环境变量（当前会话） ----------
Write-Step '3. 清除注入的 DSH_ENV / DSH__* 环境变量（当前会话）'
if ($DryRun) {
    Write-Host '  [DryRun] 未实际清除。'
} else {
    Remove-Item Env:DSH_ENV -ErrorAction SilentlyContinue
    Get-ChildItem Env: | Where-Object { $_.Name -like 'DSH__*' } | Remove-Item -ErrorAction SilentlyContinue
    Write-Host '  已清除当前会话 DSH_ENV 与 DSH__*。'
}

# ---------- 4. 停止旧进程 ----------
if ($procId) {
    Write-Step "4. 停止旧进程 PID=$procId"
    if ($DryRun) {
        Write-Host '  [DryRun] 未停止进程。'
    } else {
        Stop-Process -Id $procId -Force
        $deadline = (Get-Date).AddSeconds(10)
        while ((Get-Date) -lt $deadline) {
            Start-Sleep -Seconds 1
            if (-not (Get-Process -Id $procId -ErrorAction SilentlyContinue)) { break }
        }
        if (Get-Process -Id $procId -ErrorAction SilentlyContinue) { Abort "旧进程 PID=$procId 未退出。" }
        Write-Host '  旧进程已退出。'
    }
}

# ---------- 5. 干净环境重启 ----------
Write-Step '5. 以干净环境重启 platform-core（mock）'
if ($DryRun) {
    Write-Host "  [DryRun] 将执行：$NodeExe $Entrypoint（工作目录：$RepoRoot，环境已剔除 DSH_ENV/DSH__*）"
} else {
    New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = $NodeExe
    $psi.Arguments = $Entrypoint
    $psi.WorkingDirectory = $RepoRoot
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    # 子进程环境继承当前会话，但剔除所有 DSH__ 覆盖与 DSH_ENV，保证回到 yaml 基线
    foreach ($k in @($psi.Environment.Keys)) {
        if ($k -eq 'DSH_ENV' -or $k.StartsWith('DSH__')) { $psi.Environment.Remove($k) }
    }

    $proc = [System.Diagnostics.Process]::new()
    $proc.StartInfo = $psi
    $writer = [System.IO.StreamWriter]::new($LogFile, $true, [System.Text.Encoding]::UTF8)
    $writer.AutoFlush = $true
    $proc.add_OutputDataReceived({ param($s, $e) if ($e.Data) { $writer.WriteLine($e.Data) } })
    $proc.add_ErrorDataReceived({ param($s, $e) if ($e.Data) { $writer.WriteLine('[err] ' + $e.Data) } })
    $null = $proc.Start()
    $proc.BeginOutputReadLine()
    $proc.BeginErrorReadLine()
    Write-Host "  新进程 PID=$($proc.Id)，日志：$LogFile"

    # ---------- 6. 健康校验 ----------
    Write-Step "6. 轮询 $HealthUrl 直至 env=local / adapter=mock"
    $deadline = (Get-Date).AddSeconds(30)
    $verified = $false
    $lastBody = ''
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 2
        try {
            $h = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 3
            $lastBody = ($h | ConvertTo-Json -Depth 6 -Compress)
            if ($h.env -eq 'local' -and $h.adapter -eq 'mock') { $verified = $true; break }
            Write-Host "  尚未回到 mock：env=$($h.env) adapter=$($h.adapter)"
        } catch {
            Write-Host "  等待服务就绪：$($_.Exception.Message)"
        }
    }
    if (-not $verified) {
        $writer.Dispose()
        Abort "回滚后健康校验未通过。最后响应：$lastBody`n日志：$LogFile"
    }
    Write-Host "  校验通过：$lastBody" -ForegroundColor Green
    $writer.Dispose()
}

if ($DryRun) {
    Write-Host "`n[DryRun 完成] 未做任何改动；正式执行将把 platform-core 退回 local / mock 基线。" -ForegroundColor Yellow
} else {
    Write-Host "`n[回滚完成] platform-core 已回到 local / mock 基线。" -ForegroundColor Green
}
