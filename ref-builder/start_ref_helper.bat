@echo off
cd /d "%~dp0"
set "PY=%~dp0.venv\Scripts\python.exe"
if not exist "%PY%" set "PY=python"
title BiliKaraoke Ref Helper
echo Starting reference helper at http://127.0.0.1:8765 ...
echo Keep this window open while generating references. Close it to stop.
echo.
"%PY%" ref_server.py
echo.
echo Helper stopped.
pause
