@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0RESTART-WORK.ps1"
if errorlevel 1 pause
