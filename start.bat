@echo off
title mc-panel
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Get the LTS version from https://nodejs.org and run this again.
  pause
  exit /b 1
)
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)"
if errorlevel 1 (
  echo This Node.js is too old. Get the LTS version from https://nodejs.org and run this again.
  pause
  exit /b 1
)

echo Getting ready...
call npm install --prefer-offline --no-audit --no-fund --loglevel=error
if not exist node_modules\fastify (
  echo The needed files could not be downloaded. Check the internet connection and try again.
  pause
  exit /b 1
)
call npm run build --silent
if errorlevel 1 (
  echo The website could not be built. The lines above show why.
  pause
  exit /b 1
)

start "" /min cmd /c "timeout /t 3 >nul & start http://localhost:3000"
node --disable-warning=ExperimentalWarning server\index.ts
pause
