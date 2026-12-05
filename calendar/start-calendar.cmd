@echo off
if not exist "%~dp0logs" mkdir "%~dp0logs"
rem Keeps the Client Work Calendar app running on 127.0.0.1:3003 (restarts it if it exits).
cd /d "%~dp0"
:loop
node "%~dp0server.js" >> "%~dp0logs\stdout.log" 2>&1
timeout /t 10 /nobreak >nul
goto loop
