@echo off
title Stockbridge Tally Connector - Logs
echo Stockbridge Tally Connector - Logs
echo.
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0Control.ps1" -Operation Logs
set "result=%ERRORLEVEL%"
echo.
echo Press any key to close this window.
pause >nul
exit /b %result%
