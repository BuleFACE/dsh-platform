@echo off
rem ===========================================================================
rem DSH desktop shell - main entry (works on Owner terminals without pwsh/node).
rem Runs the PowerShell script through Windows PowerShell 5.1 by absolute path,
rem passing all arguments through unchanged: -Smoke / -NoBuild / -TempCopy / -Direct
rem ===========================================================================
setlocal EnableExtensions

set "PS_EXE=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if not exist "%PS_EXE%" (
    echo [desktop-shell][ERROR] Windows PowerShell not found: "%PS_EXE%"
    exit /b 1
)

rem Switch the console to UTF-8 while running (so Chinese messages render correctly),
rem then restore the original code page before returning.
set "ORIG_CP="
for /f "tokens=2 delims=:" %%C in ('chcp') do set "ORIG_CP=%%C"
if defined ORIG_CP set "ORIG_CP=%ORIG_CP: =%"
chcp 65001 >nul 2>nul

"%PS_EXE%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-shell.ps1" %*
set "RC=%ERRORLEVEL%"

if defined ORIG_CP chcp %ORIG_CP% >nul 2>nul
exit /b %RC%
