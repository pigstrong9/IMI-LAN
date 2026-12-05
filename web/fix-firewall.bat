@echo off
setlocal EnableExtensions

rem Request administrator rights
net session >nul 2>&1
if errorlevel 1 (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

rem The script may live in web\ (source tree / installed app) or web-app\public\ (source tree).
rem Resolve the engine path in both layouts; netsh mangles non-ASCII paths on some builds,
rem so write the rule with PowerShell (New-NetFirewallRule) instead.
set "ENGINE=%~dp0..\go2rtc.exe"
if not exist "%ENGINE%" set "ENGINE=%~dp0..\..\go2rtc.exe"
if not exist "%ENGINE%" (
  echo.
  echo Cannot find go2rtc.exe. Run this script from the IMI-LAN web folder.
  echo.
  pause
  exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference='Stop';" ^
  "$exe = '%ENGINE%';" ^
  "Get-NetFirewallRule -DisplayName 'IMI LAN go2rtc camera' -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue;" ^
  "New-NetFirewallRule -DisplayName 'IMI LAN go2rtc camera' -Direction Inbound -Action Allow -Program $exe -Profile Any -RemoteAddress LocalSubnet -Protocol Any | Out-Null;" ^
  "Write-Host ('Rule added for: ' + $exe)"

if errorlevel 1 (
  echo.
  echo Failed. Right-click this file and choose "Run as administrator".
) else (
  echo.
  echo You can close this window now.
)

echo.
pause
