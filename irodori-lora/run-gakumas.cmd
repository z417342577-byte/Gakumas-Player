@echo off
setlocal
if "%~1"=="" exit /b 2
if "%~2"=="" exit /b 2
set "PORT=%~1"
set "IRODORI_PORT=%~2"
set "IRODORI_PROTOCOL=openai"
set "IRODORI_MODEL_NAME=irodori-tts"
if not exist "%~dp0logs" mkdir "%~dp0logs" >nul 2>&1
cd /d "D:\gakumas"
"D:\gakumas\.runtime\node\node.exe" server.mjs >"%~dp0logs\gakumas-player.log" 2>&1
exit /b %ERRORLEVEL%
