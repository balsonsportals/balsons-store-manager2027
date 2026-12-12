@echo off
title BALSONS Store Manager 2027
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Install the LTS version from https://nodejs.org and run this file again.
  pause
  exit /b 1
)
for /f "tokens=1 delims=v." %%a in ('node -v') do set NODEMAJOR=%%a
if %NODEMAJOR% LSS 22 (
  echo Node.js 22.13 or newer is needed. Please install the current LTS from https://nodejs.org
  pause
  exit /b 1
)
if not exist node_modules (
  echo Installing for the first time...
  call npm install --omit=dev
)
if not exist .env copy .env.example .env >nul
echo.
echo Starting... open  http://localhost:3000  in your browser.
echo Keep this window open while the store portal is in use. Press Ctrl+C to stop.
echo.
call npm start
pause
