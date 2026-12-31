@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
  echo [MISSING] Node.js 22.12 or newer was not found on PATH.
  echo           Setup: winget install OpenJS.NodeJS.LTS
  goto failed
)

node -e "const [M,m]=process.versions.node.split('.').map(Number); if(M<22||(M===22&&m<12)){console.error('[MISSING] Node.js '+process.versions.node+' is too old (need >= 22.12.0).');process.exit(1)}"
if errorlevel 1 (
  echo           Setup: winget install OpenJS.NodeJS.LTS
  goto failed
)

where npm >nul 2>&1
if errorlevel 1 (
  echo [MISSING] npm was not found on PATH.
  echo           Setup: Install Node.js LTS and reopen this terminal.
  goto failed
)

where cargo >nul 2>&1
if errorlevel 1 (
  echo [MISSING] Rust / Cargo was not found on PATH.
  echo           Setup: winget install Rustlang.Rustup
  echo           Also install Visual Studio Build Tools with "Desktop development with C++".
  goto failed
)

echo Checking optional Windows runtime dependencies...
node desktop\windows-deps.cjs --runtime-only

if not exist "node_modules\.bin\electron.cmd" (
  echo Installing locked npm dependencies and Electron...
  call npm ci --include=dev || goto failed
)

call npm start || goto failed
exit /b 0

:failed
echo.
echo ESP32 Bench could not start. See WINDOWS.md for setup and troubleshooting.
pause
exit /b 1
