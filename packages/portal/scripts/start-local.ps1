#Requires -PSEdition Core
<#
.SYNOPSIS
  DSH 门户（LibreChat）本机一键启动脚本（Phase 1 任务1）。

.DESCRIPTION
  链路：platform-core facade（:3100，OpenAI 兼容）→ LibreChat 后端（:3080）→ 本机 MongoDB 27017。
  所有地址/端口/凭据走环境变量；本脚本不写死任何内网地址，不修改 fork 源码。

  前置条件：
    1. 依赖已在 packages/portal/librechat 内安装（npm ci，Node 24）。
    2. MongoDB 便携版已在 127.0.0.1:27017 监听（脚本只检查，不负责拉起 mongod）。
    3. （可选）platform-core facade 未启动时，脚本会在本机拉起一个 mock 模式实例。

.PARAMETER SkipFacade
  不自动拉起 platform-core facade（外部已提供 :3100 服务时使用）。

.PARAMETER SkipBuildPackages
  跳过内部包构建（data-provider/data-schemas/api/...）；增量开发且产物已存在时使用。

.EXAMPLE
  pwsh packages/portal/scripts/start-local.ps1
  pwsh packages/portal/scripts/start-local.ps1 -SkipFacade
#>
[CmdletBinding()]
param(
  [switch]$SkipFacade,
  [switch]$SkipBuildPackages
)

$ErrorActionPreference = 'Stop'

$PortalDir = Split-Path -Parent $PSScriptRoot
$LcDir = Join-Path $PortalDir 'librechat'
$RepoRoot = Split-Path -Parent (Split-Path -Parent $PortalDir)
$ProbeDir = Join-Path $RepoRoot '_probe\phase1\librechat'
New-Item -ItemType Directory -Force -Path $ProbeDir | Out-Null

# ---------- 1. 解析 Node 24：优先 $env:DSH_NODE_HOME，其次 PATH，再次仓库 tools/ 便携目录探测 ----------
function Resolve-Node {
  # 1) 显式环境变量 DSH_NODE_HOME（Node 安装目录，内含 node.exe）
  if ($env:DSH_NODE_HOME) {
    $candidate = Join-Path $env:DSH_NODE_HOME 'node.exe'
    if (Test-Path $candidate) { return $candidate }
    throw "DSH_NODE_HOME 指定的目录下未找到 node.exe：$env:DSH_NODE_HOME"
  }
  # 2) PATH 中的 node，主版本 >= 24
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) {
    $ver = [version]((& node -v).TrimStart('v'))
    if ($ver.Major -ge 24) { return $cmd.Source }
  }
  # 3) 仓库相对 tools/node-* 便携目录通配探测（不写死本机绝对路径）
  $toolsDir = Join-Path $RepoRoot 'tools'
  if (Test-Path $toolsDir) {
    $probe = Get-ChildItem -Path $toolsDir -Recurse -Filter 'node.exe' -ErrorAction SilentlyContinue |
      Where-Object { $_.FullName -match 'node-v?\d' } | Select-Object -First 1
    if ($probe) { return $probe.FullName }
  }
  throw '未找到 Node >=24：请设置 $env:DSH_NODE_HOME 指向 Node 24 安装目录，或将 node 前置到 PATH。'
}
$NodeExe = Resolve-Node
$NodeDir = Split-Path $NodeExe
$env:Path = "$NodeDir;$env:Path"
Write-Host "[node] $(& $NodeExe -v) -> $NodeExe"

# ---------- 2. 检查 MongoDB 27017 ----------
$mongoUp = (Test-NetConnection -ComputerName '127.0.0.1' -Port 27017 -WarningAction SilentlyContinue).TcpTestSucceeded
if (-not $mongoUp) {
  throw 'MongoDB 27017 未监听：请先启动本机 mongod（数据目录可由 $env:DSH_MONGO_DBPATH 指定；本脚本只检查端口，不负责拉起 mongod）。'
}
Write-Host '[mongo] 127.0.0.1:27017 可达'

# ---------- 3. 准备 .env（不存在则从模板复制；缺啥密钥生成啥） ----------
$envFile = Join-Path $LcDir '.env'
$tplFile = Join-Path $PortalDir 'env.phase1.example'
if (-not (Test-Path $envFile)) {
  Copy-Item $tplFile $envFile
  Write-Host "[env] 已由模板生成 $envFile"
}

function New-Hex([int]$bytes) {
  $buf = New-Object byte[] $bytes
  [System.Security.Cryptography.RandomNumberGenerator]::Fill($buf)
  return ([BitConverter]::ToString($buf) -replace '-', '').ToLower()
}
# 仅替换模板占位符，已存在的真实值不动
$envText = Get-Content $envFile -Raw
$envText = $envText -replace '__GENERATE_64_HEX__', (New-Hex 32)
$envText = $envText -replace '__GENERATE_32_HEX__', (New-Hex 16)
$envText = $envText -replace '__GENERATE_96_HEX__', (New-Hex 48)
Set-Content -Path $envFile -Value $envText -Encoding utf8

# 载入 .env 到当前进程环境（不覆盖已存在的进程环境变量）
Get-Content $envFile | ForEach-Object {
  if ($_ -match '^\s*#' -or $_ -match '^\s*$') { return }
  $idx = $_.IndexOf('=')
  if ($idx -le 0) { return }
  $k = $_.Substring(0, $idx).Trim()
  $v = $_.Substring($idx + 1).Trim()
  if (-not [Environment]::GetEnvironmentVariable($k)) { [Environment]::SetEnvironmentVariable($k, $v) }
}

# ---------- 4.（可选）拉起 platform-core facade ----------
if (-not $SkipFacade) {
  $facadeUp = (Test-NetConnection -ComputerName '127.0.0.1' -Port 3100 -WarningAction SilentlyContinue).TcpTestSucceeded
  if (-not $facadeUp) {
    $facadeOut = Join-Path $ProbeDir 'facade.out'
    $facadeErr = Join-Path $ProbeDir 'facade.err'
    Start-Process -FilePath $NodeExe -ArgumentList 'packages\platform-core\dist\main.js' `
      -WorkingDirectory $RepoRoot -RedirectStandardOutput $facadeOut -RedirectStandardError $facadeErr `
      -WindowStyle Hidden
    Write-Host '[facade] 已后台启动 platform-core（mock 模式，:3100）'
  } else {
    Write-Host '[facade] :3100 已在监听，跳过启动'
  }
}

# ---------- 5.（可选）构建内部包 ----------
if (-not $SkipBuildPackages) {
  Write-Host '[build] 构建内部包（build:packages）...'
  Push-Location $LcDir
  try {
    npm run build:packages
    if ($LASTEXITCODE -ne 0) { throw 'build:packages 失败' }
  } finally { Pop-Location }
}

# ---------- 6. 启动 LibreChat 后端 ----------
$backendOut = Join-Path $ProbeDir 'backend.out'
$backendErr = Join-Path $ProbeDir 'backend.err'
$env:NODE_ENV = 'production'
Write-Host '[backend] 启动 LibreChat 后端（:3080）...'
Start-Process -FilePath $NodeExe -ArgumentList 'api\server\index.js' `
  -WorkingDirectory $LcDir -RedirectStandardOutput $backendOut -RedirectStandardError $backendErr `
  -WindowStyle Hidden

# ---------- 7. 等待端口就绪并输出验收入口 ----------
$ready = $false
for ($i = 0; $i -lt 30; $i++) {
  Start-Sleep -Seconds 2
  if ((Test-NetConnection -ComputerName '127.0.0.1' -Port 3080 -WarningAction SilentlyContinue).TcpTestSucceeded) {
    $ready = $true
    break
  }
}
if (-not $ready) {
  Write-Warning '后端 30s 内未监听 3080；查看日志：'
  Write-Warning "  $backendOut"
  Write-Warning "  $backendErr"
  exit 1
}

Write-Host ''
Write-Host '===== 本地环境已就绪 ====='
Write-Host "  门户入口      : http://127.0.0.1:3080"
Write-Host "  引擎 facade  : http://127.0.0.1:3100/v1/models"
Write-Host '  验收命令：'
Write-Host "    1. 浏览器打开门户入口，注册/登录本地账号"
Write-Host '    2. 端点下拉选择「DSH 引擎」，模型下拉应出现 dsh-default / dsh-code'
Write-Host '    3. 发送一条消息，界面应逐字增量返回流式回答'
Write-Host '  后端日志：' $backendOut
Write-Host '  后端错误：' $backendErr
