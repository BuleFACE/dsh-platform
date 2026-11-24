# 一条命令启动 DSH 桌面壳（P0 可演示版）
# 用法（在仓库根目录或任意位置均可）：
#   pwsh -File scripts\desktop\start-shell.ps1
#   pwsh -File scripts\desktop\start-shell.ps1 --smoke   # 自检模式：隐藏窗口、到终态后自动退出
#
# 口径：三形态共用一套代码，差异全部走配置/环境变量；本脚本不写死任何本机 IP/绝对路径，
# 仓库根与 Electron 二进制均按脚本位置相对解析。凭据不由本脚本读取。
#
# 弹窗收口 ①：进 Electron 之前先完整 tsc 构建，并校验 dist 必需模块齐全；
# 缺任何一个都打印中文错误并退出，绝不带着半成品产物启动。

$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Resolve-Path (Join-Path $scriptDir '..\..')
$desktopDir = Join-Path $repoRoot 'packages\desktop'
$distDir = Join-Path $desktopDir 'dist'
$electron = Join-Path $desktopDir 'node_modules\electron\dist\electron.exe'
$entry = Join-Path $distDir 'main.js'

# 1) 完整构建
Push-Location $repoRoot
try {
  pnpm --filter @dsh/desktop build
  if ($LASTEXITCODE -ne 0) {
    Write-Host "[桌面壳] 构建失败，未启动 Electron。" -ForegroundColor Red
    exit 1
  }
} finally {
  Pop-Location
}

# 2) 产物齐全性校验（与 src/dist-check.ts 的清单保持一致）
$required = @(
  'config.js', 'health.js', 'core-manager.js', 'status-view.js', 'wait-page.js',
  'window-options.js', 'menu.js', 'logger.js', 'preload.js', 'shared.js', 'dist-check.js', 'main.js'
)
$missing = $required | Where-Object { -not (Test-Path (Join-Path $distDir $_)) }
if ($missing) {
  Write-Host "[桌面壳] 编译产物不完整，缺少模块：$($missing -join '、')。请先完整构建，未启动 Electron。" -ForegroundColor Red
  exit 1
}

if (-not (Test-Path $electron)) {
  Write-Host "[桌面壳] 未找到 Electron 二进制：$electron（请先安装依赖）。" -ForegroundColor Red
  exit 1
}

# vitest/临时文件落点统一到仓库 .tmp
$env:TMP = Join-Path $repoRoot '.tmp'
$env:TEMP = Join-Path $repoRoot '.tmp'

& $electron $entry @args
