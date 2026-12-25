@echo off
title Stockbridge Tally Connector - Uninstall
echo Stockbridge Tally Connector - Uninstall
echo.
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0Control.ps1" -Operation Uninstall
set "result=%ERRORLEVEL%"
echo.
echo Press any key to close this window.
pause >nul
exit /b %result%
