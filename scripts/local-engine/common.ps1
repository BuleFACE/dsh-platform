#Requires -PSEdition Core
<#
  本地形态实验栈共享定义（被跟踪脚本，不含任何真实凭据）。

  链路：platform-core(:3111, dsh-bridge/static) -> engine-bridge(:8101) -> 本机便携 dsh。
  所有地址/端口/路径在此集中定义；真实提供方凭据运行时从 config\*.local.env 读入进程环境，
  不写进本脚本、不回显、不落日志。
#>

$ErrorActionPreference = 'Stop'

# ---------- 路径 ----------
$Script:RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$Script:RepoParent = Split-Path $Script:RepoRoot -Parent

# 证据目录（_probe/ 已被 .gitignore 覆盖，不入库）
$Script:EvidenceDir   = Join-Path $Script:RepoRoot '_probe\local-engine-20261125'
$Script:WorkspaceDir   = Join-Path $Script:EvidenceDir 'workspace'
$Script:ArchiveStoreDir = Join-Path $Script:EvidenceDir 'archive-store'
$Script:LogDir        = Join-Path $Script:EvidenceDir 'logs'
$Script:StateDir      = Join-Path $Script:EvidenceDir 'state'
$Script:ProbeDir      = Join-Path $Script:EvidenceDir 'evidence'

# 便携 dsh 运行时（runtime/ 已被 .gitignore 覆盖）
$Script:RuntimeDir = Join-Path $Script:RepoRoot 'runtime\dsh'
$Script:BinJs     = Join-Path $Script:RuntimeDir 'lib\bin.js'
$Script:PatchYml   = Join-Path $Script:RuntimeDir 'config\patch.yml'
$Script:DshHome    = Join-Path $Script:RepoRoot 'runtime\.dsh-home'
$Script:RuntimeTmp = Join-Path $Script:RepoRoot 'runtime\.tmp'

# 便携 node：默认仓库同级 tools 目录；可用 DSH_NODE_EXE 覆盖
$Script:NodeExe = if ($env:DSH_NODE_EXE) {
  $env:DSH_NODE_EXE
} else {
  Join-Path $Script:RepoParent 'tools\node-v24.11.0-win-x64\node.exe'
}

# ---------- 端口与本地占位令牌（非密钥，仅本机回环联调） ----------
$Script:BridgePort   = 8101
$Script:PlatformPort = 3111
$Script:LocalToken   = 'dsh-local-placeholder'

# 子包入口（dist 必须先离线编译）
$Script:BridgeEntry  = 'packages\engine-bridge\dist\main.js'
$Script:PlatformEntry = 'packages\platform-core\dist\main.js'

# ---------- 函数 ----------

# 读取被忽略的 *.local.env（KEY=VALUE，去引号/注释）；返回 hashtable，值不回显。
function Read-LocalEnvFile {
  param([string]$Path)
  $result = @{}
  if (-not (Test-Path -LiteralPath $Path)) { return $result }
  foreach ($line in Get-Content -LiteralPath $Path) {
    if ($line -match '^\s*#' -or $line.Trim() -eq '') { continue }
    $idx = $line.IndexOf('=')
    if ($idx -le 0) { continue }
    $k = $line.Substring(0, $idx).Trim()
    $v = $line.Substring($idx + 1).Trim().Trim('"').Trim("'")
    $result[$k] = $v
  }
  return $result
}

function Test-PortFree {
  param([int]$Port)
  $c = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue
  return (-not $c)
}

function Wait-Healthz {
  param([string]$Url, [int]$TimeoutSec = 30)
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) {
    try {
      $r = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 2
      if ($r.StatusCode -eq 200) { return $true }
    } catch {
      Start-Sleep -Milliseconds 500
    }
  }
  return $false
}

# 以隔离环境拉起 node 子进程：ExtraEnv 写入当前进程环境（子进程 spawn 时继承），
# stdout/stderr 重定向到日志文件，返回进程对象。
function Start-NodeChild {
  param(
    [string]$Entry,
    [string]$OutLog,
    [string]$ErrLog,
    [hashtable]$ExtraEnv
  )
  foreach ($key in $ExtraEnv.Keys) {
    Set-Item -Path ("Env:" + $key) -Value ([string]$ExtraEnv[$key])
  }
  $argumentList = '"' + (Join-Path $Script:RepoRoot $Entry) + '"'
  return Start-Process -FilePath $Script:NodeExe `
    -ArgumentList $argumentList `
    -WorkingDirectory $Script:RepoRoot `
    -RedirectStandardOutput $OutLog `
    -RedirectStandardError $ErrLog `
    -PassThru -WindowStyle Hidden
}

# 写出 pid 文件（state 目录在证据区内，被忽略）。
function Write-PidFile {
  param([string]$Name, [int]$PidValue)
  $path = Join-Path $Script:StateDir ("$Name.pid")
  Set-Content -Path $path -Value $PidValue -Encoding UTF8
  return $path
}

function Read-PidFile {
  param([string]$Name)
  $path = Join-Path $Script:StateDir ("$Name.pid")
  if (-not (Test-Path -LiteralPath $path)) { return $null }
  $raw = (Get-Content -LiteralPath $path -Raw).Trim()
  $pidv = 0
  if ([int]::TryParse($raw, [ref]$pidv)) { return $pidv }
  return $null
}
