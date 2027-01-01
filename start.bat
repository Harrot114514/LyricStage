@echo off
setlocal
cd /d "%~dp0"
title LyricStage

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  [LyricStage] Node.js 20+ is required: https://nodejs.org/
  echo  Install it, then run start.bat again.
  echo.
  pause
  exit /b 1
)

if not exist "node_modules\express" (
  echo.
  echo  [LyricStage] First run: installing dependencies. This may take a few minutes...
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo.
    echo  [LyricStage] npm install failed. Check your network and try again.
    echo.
    pause
    exit /b 1
  )
)

if not exist "public\fonts\noto-serif-sc" (
  call node scripts\prepare-fonts.mjs
  if errorlevel 1 (
    echo.
    echo  [LyricStage] Failed to prepare fonts. Try: node scripts\prepare-fonts.mjs
    echo.
    pause
    exit /b 1
  )
)

echo.
echo  LyricStage starting... Press Ctrl+C to stop.
echo  Lite: http://127.0.0.1:4318/    Admin: http://127.0.0.1:4318/admin/
echo.
node src\server.js
if errorlevel 1 (
  echo.
  echo  [LyricStage] Server exited with an error.
  echo.
  pause
)
endlocal
