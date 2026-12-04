
@echo off
setlocal
powershell.exe -NoProfile -File "%~dp0scripts\start_gui.ps1"
if errorlevel 1 pause
