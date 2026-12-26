@echo off
setlocal
if "%~1"=="" exit /b 2
set "IRODORI_HOST=127.0.0.1"
set "IRODORI_PORT=%~1"
set "IRODORI_MODEL_NAME=irodori-tts"
set "PYTHONPATH=D:\bot\Irodori-TTS;D:\bot\Irodori-TTS\Irodori-TTS-Server\src"
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"
set "HF_HUB_OFFLINE=1"
set "TRANSFORMERS_OFFLINE=1"
set "IRODORI_CHECKPOINT=D:\bot\Irodori-TTS\model_cache\hub\models--Aratako--Irodori-TTS-v4.1-Small\snapshots\2b28324dc263ed5e6638b3cf3dd94c82ead07b4b\model.safetensors"
set "IRODORI_CODEC_REPO=D:\bot\Irodori-TTS\model_cache\hub\models--Aratako--Semantic-DACVAE-Japanese-32dim\snapshots\47376ee24834d7a05a48ebabfe3cde29b3c5e214\weights.pth"
set "IRODORI_MODEL_DEVICE=cuda"
set "IRODORI_CODEC_DEVICE=cuda"
set "IRODORI_MODEL_PRECISION=fp32"
set "IRODORI_CODEC_PRECISION=fp32"
set "IRODORI_COMPILE_MODEL=false"
set "IRODORI_PRELOAD=true"
set "IRODORI_MAX_CONCURRENT_SYNTHESIS=1"
set "IRODORI_EMPTY_CACHE_INTERVAL=10"
set "IRODORI_ALLOW_NO_REF_VOICE=true"
set "IRODORI_VOICES_DIR=%~dp0voices"
if not exist "%~dp0logs" mkdir "%~dp0logs" >nul 2>&1
"D:\bot\Irodori-TTS\.venv\Scripts\python.exe" -m irodori_openai_tts --host 127.0.0.1 --port %~1 >"%~dp0logs\irodori-server.log" 2>&1
exit /b %ERRORLEVEL%
