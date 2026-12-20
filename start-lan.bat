@echo off
cd /d "%~dp0"
set HOST=0.0.0.0
start "" http://localhost:3000
node server.js
pause
