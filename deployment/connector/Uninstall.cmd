@echo off
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0Control.ps1" -Operation Uninstall
set "result=%ERRORLEVEL%"
pause
exit /b %result%
