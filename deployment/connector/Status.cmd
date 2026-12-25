@echo off
title Stockbridge Tally Connector - Status
echo Stockbridge Tally Connector - Status
echo.
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0Control.ps1" -Operation Status
set "result=%ERRORLEVEL%"
echo.
echo Press any key to close this window.
pause >nul
exit /b %result%
