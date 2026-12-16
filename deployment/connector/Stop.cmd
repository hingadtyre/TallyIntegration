@echo off
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0Control.ps1" -Operation Stop
set "result=%ERRORLEVEL%"
pause
exit /b %result%
