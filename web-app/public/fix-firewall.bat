@echo off
setlocal EnableExtensions

rem Request administrator rights
net session >nul 2>&1
if errorlevel 1 (
  rem 经环境变量传路径：安装路径含撇号/引号时不会破坏 PowerShell 命令行
  set "IMI_SELF=%~f0"
  powershell -NoProfile -Command "Start-Process -FilePath $env:IMI_SELF -Verb RunAs"
  exit /b
)

rem The script may live in web\ (source tree / installed app) or web-app\public\ (source tree).
rem Resolve both executables; netsh mangles non-ASCII paths on some builds, so
rem write the rules with PowerShell (New-NetFirewallRule) instead.
set "ENGINE=%~dp0..\go2rtc.exe"
if not exist "%ENGINE%" set "ENGINE=%~dp0..\..\go2rtc.exe"
if not exist "%ENGINE%" (
  echo.
  echo Cannot find go2rtc.exe. Run this script from the IMI-LAN web folder.
  echo.
  pause
  exit /b 1
)
set "APP=%~dp0..\IMI-LAN.exe"
if not exist "%APP%" set "APP=%~dp0..\..\IMI-LAN.exe"
if not exist "%APP%" set "APP="

rem Normalize ..\ so the rule path matches the app's process.execPath exactly;
rem otherwise the app's self-check treats the manually added rule as stale.
for %%I in ("%ENGINE%") do set "ENGINE=%%~fI"
if defined APP for %%I in ("%APP%") do set "APP=%%~fI"

rem Pass paths through environment variables so quotes/apostrophes in the
rem install path cannot break the PowerShell command line.
set "IMI_FW_ENGINE=%ENGINE%"
set "IMI_FW_APP=%APP%"

rem Same rule names as desktop/firewall.js: IMI-LAN-engine / IMI-LAN-app.
rem Remove the legacy name, clear rules created by the Windows security alert
rem (including Block rules, which win over Allow), then add LAN-only rules.
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference='Stop';" ^
  "$engine = $env:IMI_FW_ENGINE;" ^
  "$app = $env:IMI_FW_APP;" ^
  "$names = @('IMI-LAN-engine','IMI-LAN-app','IMI LAN go2rtc camera');" ^
  "$programs = @($engine); if ($app) { $programs += $app };" ^
  "Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object { $names -contains $_.DisplayName } | Remove-NetFirewallRule -ErrorAction SilentlyContinue;" ^
  "Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue | Where-Object { $programs -contains ([string]$_.Program).Trim([char]34) } | Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object { [string]$_.Direction -eq 'Inbound' } | Remove-NetFirewallRule -ErrorAction SilentlyContinue;" ^
  "New-NetFirewallRule -DisplayName 'IMI-LAN-engine' -Direction Inbound -Action Allow -Enabled True -Profile Any -RemoteAddress LocalSubnet -Protocol Any -Program $engine | Out-Null;" ^
  "if ($app) { New-NetFirewallRule -DisplayName 'IMI-LAN-app' -Direction Inbound -Action Allow -Enabled True -Profile Any -RemoteAddress LocalSubnet -Protocol Any -Program $app | Out-Null };" ^
  "Write-Host ('Rule added for: ' + $engine);" ^
  "if ($app) { Write-Host ('Rule added for: ' + $app) }"

if errorlevel 1 (
  echo.
  echo Failed. Right-click this file and choose "Run as administrator".
) else (
  echo.
  echo You can close this window now.
)

echo.
pause
