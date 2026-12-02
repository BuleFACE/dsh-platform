# render.ps1 - thin wrapper: delegates to render.py (avoids PS 5.1 UTF-8 BOM issues)
$dir = Split-Path -Parent $MyInvocation.MyCommand.Definition
py (Join-Path $dir "render.py")
