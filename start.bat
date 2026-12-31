@echo off
chcp 65001 >nul
cd /d "%~dp0"
title LyricStage 歌词舞台

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  [缺少 Node.js] 请先安装 Node.js 20 或更高版本：https://nodejs.org/
  echo  安装完成后重新双击本文件即可。
  echo.
  pause
  exit /b 1
)

if not exist "node_modules\express" (
  echo.
  echo  首次运行，正在安装依赖（约 1–3 分钟，需要网络）...
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo.
    echo  依赖安装失败，请检查网络后重试，或在终端手动执行：npm install
    echo.
    pause
    exit /b 1
  )
)

if not exist "public\fonts\noto-serif-sc" (
  call node scripts\prepare-fonts.mjs
)

echo.
echo  LyricStage 歌词舞台启动中，浏览器会自动打开控制台...
echo  关闭此窗口或按 Ctrl+C 即可停止服务。
echo.
node src\server.js
if errorlevel 1 (
  echo.
  echo  服务异常退出，请查看上方提示。
  pause
)
