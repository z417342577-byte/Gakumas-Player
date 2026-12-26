@echo off
setlocal
if "%~1"=="" exit /b 2
if "%~2"=="" exit /b 2
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"
if not exist "%~dp0logs" mkdir "%~dp0logs" >nul 2>&1
"D:\bot\Irodori-TTS\.venv\Scripts\python.exe" "%~dp0gakumas_lora_bridge.py" --host 127.0.0.1 --port %~2 --upstream-port %~1 --lora-root "D:\bot\Irodori-TTS\lora" --profile small >"%~dp0logs\bridge.log" 2>&1
exit /b %ERRORLEVEL%
