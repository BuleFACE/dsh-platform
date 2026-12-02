#Requires -PSEdition Core
<#
  启动「本地形态」实验栈（可重复执行）：
    engine-bridge  127.0.0.1:8101  -> 本机便携 dsh（runtime\dsh）
    platform-core  127.0.0.1:3111  -> resolver=static / adapter=dsh-bridge / baseUrl=127.0.0.1:8101

  前置：
    - engine-bridge 已离线编译出 dist（scripts 不负责编译，禁止联网装包）；
    - 8101 / 3111 空闲；现有在跑实例一律不碰；
    - config\engine.local.env 提供 DOUBAO_API_KEY（运行时读入进程环境，不回显、不落日志）。

  用法：
    pwsh scripts\local-engine\start.ps1
#>

. "$PSScriptRoot\common.ps1"

# ---------- 0. 前置检查 ----------
foreach ($d in $Script:WorkspaceDir, $Script:ArchiveStoreDir, $Script:LogDir, $Script:StateDir, $Script:ProbeDir) {
  New-Item -ItemType Directory -Force $d | Out-Null
}

$prereq = @(
  $Script:NodeExe,
  $Script:BinJs,
  $Script:PatchYml,
  (Join-Path $Script:RepoRoot $Script:BridgeEntry),
  (Join-Path $Script:RepoRoot $Script:PlatformEntry)
)
foreach ($f in $prereq) {
  if (-not (Test-Path -LiteralPath $f)) { throw "前置缺失: $f" }
}
if (-not (Test-PortFree $Script:BridgePort)) { throw "端口 $($Script:BridgePort) 已被占用（不碰现有实例）" }
if (-not (Test-PortFree $Script:PlatformPort)) { throw "端口 $($Script:PlatformPort) 已被占用（不碰现有实例）" }

# 凭据：只在运行时读入进程环境，不回显、不写入日志/被跟踪文件
$engineCred = Read-LocalEnvFile (Join-Path $Script:RepoRoot 'config\engine.local.env')
$adminCred  = Read-LocalEnvFile (Join-Path $Script:RepoRoot 'config\admin.local.env')
if (-not $engineCred['DOUBAO_API_KEY']) { throw 'config\engine.local.env 缺 DOUBAO_API_KEY' }

# 便携 node 目录进 PATH：dsh 子进程若再拉起 node 可解析到同一便携版本
$nodeDir = Split-Path $Script:NodeExe
$env:Path = "$nodeDir;$env:Path"

# ---------- 1. engine-bridge :8101 ----------
$bridgeOut = Join-Path $Script:LogDir 'bridge.out.log'
$bridgeErr  = Join-Path $Script:LogDir 'bridge.err.log'

$bridgeEnv = @{
  DSH_BRIDGE_PORT            = "$($Script:BridgePort)"
  DSH_BIN                    = $Script:NodeExe
  DSH_BIN_ARGS               = '"' + $Script:BinJs + '"'
  DSH_PATCH_PATH             = $Script:PatchYml
  DSH_WORKSPACE_ROOT         = $Script:WorkspaceDir
  DSH_ARCHIVE_PLATFORM_URL   = "http://127.0.0.1:$($Script:PlatformPort)"
  DSH_ARCHIVE_INTERNAL_TOKEN = $Script:LocalToken
  DSH_INTERNAL_TOKEN         = $Script:LocalToken
  DSH_HOME                   = $Script:DshHome
  DSH_PERMISSION_MODE        = 'workspace-write'
  TEMP                       = $Script:RuntimeTmp
  TMP                        = $Script:RuntimeTmp
  TMPDIR                     = $Script:RuntimeTmp
  DSH_BRIDGE_PASSTHROUGH_ENV = 'DSH_HOME,DSH_PERMISSION_MODE'
  DOUBAO_API_KEY             = $engineCred['DOUBAO_API_KEY']
}

$bridge = Start-NodeChild -Entry $Script:BridgeEntry -OutLog $bridgeOut -ErrLog $bridgeErr -ExtraEnv $bridgeEnv
$null = Write-PidFile 'bridge' $bridge.Id

if (-not (Wait-Healthz "http://127.0.0.1:$($Script:BridgePort)/healthz" 30)) {
  throw "bridge 30s 内未就绪；日志: $bridgeErr"
}

# ---------- 2. platform-core :3111 ----------
$platformOut = Join-Path $Script:LogDir 'platform.out.log'
$platformErr = Join-Path $Script:LogDir 'platform.err.log'

$platformEnv = @{
  DSH_ENV                          = 'local'
  DSH__SERVER__HOST                = '127.0.0.1'
  DSH__SERVER__PORT                = "$($Script:PlatformPort)"
  DSH__LOGGING__LEVEL              = 'debug'
  DSH__ENGINE__ADAPTER             = 'dsh-bridge'
  DSH__ENGINE__RESOLVER            = 'static'
  DSH__ENGINE__BASEURL             = "http://127.0.0.1:$($Script:BridgePort)"
  DSH__ENGINE__SCHEDULERURL        = ''   # static 模式显式置空，不回探任何调度器/VM 地址
  DSH__ENGINE__WORKSPACEROOT       = $Script:WorkspaceDir
  DSH__ARCHIVE__INTERNALTOKEN      = $Script:LocalToken
  DSH__ARCHIVE__STORE__LOCALPATH   = $Script:ArchiveStoreDir
  DSH__ARCHIVE__WORKSPACEROOT      = $Script:WorkspaceDir
  DSH__ARCHIVE__STATEROOT          = $Script:DshHome
  DSH__FACADE__APIKEY              = $Script:LocalToken
}
if ($adminCred['DSH__AUDIT__ADMINTOKEN']) {
  $platformEnv['DSH__AUDIT__ADMINTOKEN'] = $adminCred['DSH__AUDIT__ADMINTOKEN']
}

$platform = Start-NodeChild -Entry $Script:PlatformEntry -OutLog $platformOut -ErrLog $platformErr -ExtraEnv $platformEnv
$null = Write-PidFile 'platform' $platform.Id

if (-not (Wait-Healthz "http://127.0.0.1:$($Script:PlatformPort)/healthz" 30)) {
  throw "platform-core 30s 内未就绪；日志: $platformErr"
}

# 仅记录注入变量名（不含任何值），供审计核对环境差异口径
$envNames = @($bridgeEnv.Keys) + @($platformEnv.Keys) | Sort-Object -Unique
Set-Content -Path (Join-Path $Script:StateDir 'env-names.txt') -Value $envNames -Encoding UTF8

Write-Host '===== 本地形态实验栈已启动 ====='
Write-Host "  bridge  pid=$($bridge.Id)    http://127.0.0.1:$($Script:BridgePort)/healthz"
Write-Host "  platform pid=$($platform.Id) http://127.0.0.1:$($Script:PlatformPort)/healthz"
Write-Host "  日志目录 : $Script:LogDir"
Write-Host "  工作区   : $Script:WorkspaceDir"
Write-Host "  停止命令 : pwsh `"$PSScriptRoot\stop.ps1`""
