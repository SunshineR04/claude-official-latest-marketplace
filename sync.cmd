@echo off
cd /d "%~dp0"
node sync.mjs
echo.
echo Done. Now click "Refresh" in ZCode plugin marketplace.
pause