@echo off
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0Install.ps1"
set "result=%ERRORLEVEL%"
pause
exit /b %result%
