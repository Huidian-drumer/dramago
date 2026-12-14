@echo off
setlocal
cd /d "%~dp0"
set "DG_NODE=node.exe"
if exist "runtime\node.exe" set "DG_NODE=%~dp0runtime\node.exe"
"%DG_NODE%" -e "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)" >nul 2>nul
if errorlevel 1 (
  echo Download the complete DramaGo-Windows-x64.zip from GitHub Releases, or install Node.js 24.
  pause
  exit /b 1
)
set "DRAMAGO_KLING_LOCAL_GENERATION="
set "DRAMAGO_PRODUCTION_GENERATION="
if not defined DRAMAGO_FFMPEG if exist "%LOCALAPPDATA%\DramaGo\media-tools\imageio_ffmpeg\binaries\ffmpeg-win-x86_64-v9.0.2.exe" set "DRAMAGO_FFMPEG=%LOCALAPPDATA%\DramaGo\media-tools\imageio_ffmpeg\binaries\ffmpeg-win-x86_64-v9.0.2.exe"
"%DG_NODE%" scripts\build-browser-local.mjs || goto failed
echo Keep this window open while using DramaGo. Press Ctrl+C to stop.
set "DG_OPEN=--open"
if /i "%~1"=="--no-open" set "DG_OPEN="
"%DG_NODE%" scripts\preview-production-workbench.mjs 8796 --desktop-owner %DG_OPEN%
if errorlevel 1 goto failed
exit /b 0
:failed
echo Cannot start DramaGo. Make sure the ZIP is fully extracted and port 8796 is available.
pause
exit /b 1
