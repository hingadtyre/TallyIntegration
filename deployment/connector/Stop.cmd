@echo off
title Stockbridge Tally Connector - Stop
echo Stockbridge Tally Connector - Stop
echo.
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0Control.ps1" -Operation Stop
set "result=%ERRORLEVEL%"
echo.
echo Press any key to close this window.
pause >nul
exit /b %result%
