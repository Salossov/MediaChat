@echo off
setlocal
chcp 65001 >nul

set "SCRIPT_PATH=%~dp0Start-MediaChat.ps1"
if not exist "%SCRIPT_PATH%" (
    echo MediaChat launcher not found: "%SCRIPT_PATH%"
    exit /b 1
)

pwsh -NoProfile -Command "exit 0" >nul 2>nul
if %ERRORLEVEL%==0 goto :use_pwsh

powershell -NoProfile -File "%SCRIPT_PATH%" %*
exit /b %ERRORLEVEL%

:use_pwsh
pwsh -NoProfile -File "%SCRIPT_PATH%" %*
exit /b %ERRORLEVEL%
