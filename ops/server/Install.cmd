@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0mediachat-server.ps1" install
set "result=%errorlevel%"
pause
exit /b %result%
