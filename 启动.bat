@echo off
cd /d "%~dp0"

where python >nul 2>nul
if errorlevel 1 (
  set PY=py
) else (
  set PY=python
)

echo Starting local server at http://127.0.0.1:8765/ ...
start "" /min cmd /c "%PY% -m http.server 8765 --bind 127.0.0.1"
timeout /t 2 >nul
start "" "http://127.0.0.1:8765/"

echo.
echo Page opened. Close the minimized console window to stop the server.
timeout /t 3 >nul
