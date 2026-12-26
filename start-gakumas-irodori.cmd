@echo off
setlocal
set "SCRIPT=%~dp0irodori-lora\start-gakumas-irodori.ps1"
if not exist "%SCRIPT%" (
  echo Missing launcher: %SCRIPT%
  pause
  exit /b 1
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT%" %*
if errorlevel 1 pause
