@echo off
cd /d "%~dp0"
set "EXE=%~dp0tauri\src-tauri\target\debug\imi-lan.exe"
if not exist "%EXE%" goto NOBUILD
echo Starting IMI-LAN (Tauri)...
start "" "%EXE%"
exit /b 0
:NOBUILD
echo Build first: cd tauri\src-tauri ^&^& cargo build
pause
exit /b 1
