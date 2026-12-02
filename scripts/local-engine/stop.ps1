#Requires -PSEdition Core
<#
  停止「本地形态」实验栈并干净回收：
    1. 按 pid 文件回收 bridge / platform-core 进程树（taskkill /T /F）；
    2. 兜底扫描命令行指向本机 runtime dsh 入口的孤儿 node 子进程并回收；
    3. 核验 8101 / 3111 端口已释放；仍被占用则抛错。

  不清理证据目录与工作区（留档复核）；不触碰其他在跑实例。

  用法：
    pwsh scripts\local-engine\stop.ps1
#>

. "$PSScriptRoot\common.ps1"

$Script:TaskKill = Join-Path $env:SystemRoot 'System32\taskkill.exe'

function Stop-ProcessTree {
  param([int]$TargetPid)
  if (-not (Get-Process -Id $TargetPid -ErrorAction SilentlyContinue)) { return 'not-running' }
  & $Script:TaskKill /PID $TargetPid /T /F 2>&1 | Out-Null
  Start-Sleep -Milliseconds 800
  if (Get-Process -Id $TargetPid -ErrorAction SilentlyContinue) { return 'still-alive' }
  return 'stopped'
}

$results = @()

foreach ($role in 'bridge', 'platform') {
  $pidv = Read-PidFile $role
  if ($pidv) {
    $results += [pscustomobject]@{ Role = $role; Pid = $pidv; Result = (Stop-ProcessTree $pidv) }
    Remove-Item -LiteralPath (Join-Path $Script:StateDir "$role.pid") -Force -ErrorAction SilentlyContinue
  } else {
    $results += [pscustomobject]@{ Role = $role; Pid = '-'; Result = 'no-pid-file' }
  }
}

# 孤儿兜底：命令行指向本机便携 dsh 入口的 node 进程（bridge 已死但 dsh 子进程残留时回收）
$orphans = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -and $_.CommandLine -match 'runtime[\\/]dsh[\\/]lib[\\/]bin\.js' }
foreach ($o in $orphans) {
  & $Script:TaskKill /PID $o.ProcessId /T /F 2>&1 | Out-Null
  $results += [pscustomobject]@{ Role = 'orphan-dsh'; Pid = $o.ProcessId; Result = 'killed' }
}

Start-Sleep -Milliseconds 500

# 端口释放核验
$portStatus = @()
foreach ($port in $Script:BridgePort, $Script:PlatformPort) {
  $listen = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue
  $portStatus += [pscustomobject]@{
    Port  = $port
    Free  = (-not $listen)
    Pids  = ($listen.OwningProcess -join ',')
  }
}

$results | Format-Table -AutoSize
$portStatus | Format-Table -AutoSize

$stillBusy = $portStatus | Where-Object { -not $_.Free }
if ($stillBusy) {
  throw "端口未释放: $($stillBusy.Port -join ',')；请人工核对占用进程"
}

$aliveOrphans = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -and $_.CommandLine -match 'runtime[\\/]dsh[\\/]lib[\\/]bin\.js' }
if ($aliveOrphans) {
  throw "仍有孤儿 dsh 进程: $(($aliveOrphans.ProcessId) -join ',')"
}

Write-Host '===== 实验栈已干净回收：8101/3111 已释放，无孤儿 dsh 进程 ====='
