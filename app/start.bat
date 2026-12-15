@echo off
cd /d "%~dp0"
echo Starting Nook...
node_modules\electron\dist\electron.exe .
pause
