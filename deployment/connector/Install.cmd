@echo off
title Stockbridge Tally Connector - Install
echo Stockbridge Tally Connector - Install
echo.
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0Install.ps1" %*
set "result=%ERRORLEVEL%"
echo.
echo Press any key to close this window.
pause >nul
exit /b %result%
