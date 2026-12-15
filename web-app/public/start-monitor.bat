@echo off
setlocal
cd /d "%~dp0.."

rem Script lives in web/ (or web-app/public/); runtime root is the parent dir.
for %%i in ("%~dp0..") do set "PROJECT=%%~fi"
rem 源码树里从 web-app/public 双击时，向上再找一层含 go2rtc.exe 的根目录
if not exist "%PROJECT%\go2rtc.exe" if not exist "%PROJECT%\desktop\dist\IMI-LAN-win32-x64\go2rtc.exe" (
  if exist "%~dp0..\..\go2rtc.exe" for %%i in ("%~dp0..\..") do set "PROJECT=%%~fi"
)

rem One runtime for both launch methods: portable build first, project root fallback.
set "USING_PORTABLE=1"
set "RUNTIME=%PROJECT%\desktop\dist\IMI-LAN-win32-x64"
if not exist "%RUNTIME%\go2rtc.exe" set "USING_PORTABLE=0"
if not exist "%RUNTIME%\go2rtc.yaml" set "USING_PORTABLE=0"
if not exist "%RUNTIME%\qr-login.js" set "USING_PORTABLE=0"
if "%USING_PORTABLE%"=="0" set "RUNTIME=%PROJECT%"

set "ENGINE=%RUNTIME%\go2rtc.exe"
set "CONFIG=%RUNTIME%\go2rtc.yaml"
set "HELPER=%RUNTIME%\qr-login.js"

rem Keep the portable UI/helper equal to the source tree.
if "%USING_PORTABLE%"=="1" (
  if exist "%PROJECT%\web" xcopy /E /I /Y "%PROJECT%\web" "%RUNTIME%\web" >nul
  if exist "%PROJECT%\qr-login.js" copy /Y "%PROJECT%\qr-login.js" "%RUNTIME%\qr-login.js" >nul
)

set "URL=http://127.0.0.1:19840/?t=%RANDOM%"

rem Pass paths through environment variables: quotes/apostrophes in the install
rem path would otherwise break (or inject into) the PowerShell command line.
set "IMI_RUNTIME=%RUNTIME%"
set "IMI_PROJECT=%PROJECT%"
set "IMI_HELPER=%HELPER%"
set "IMI_ENGINE=%ENGINE%"
set "IMI_CONFIG=%CONFIG%"

rem Start the shared QR helper first: it migrates the legacy 1984 config to 19840.
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "if (-not (Get-NetTCPConnection -LocalPort 19841 -State Listen -ErrorAction SilentlyContinue)) { $runner = Join-Path $env:IMI_RUNTIME 'IMI-LAN.exe'; if (-not (Test-Path $runner)) { $runner = Join-Path $env:IMI_PROJECT 'desktop\node_modules\electron\dist\electron.exe' }; if (Test-Path $runner) { $env:ELECTRON_RUN_AS_NODE = '1'; Start-Process -FilePath $runner -ArgumentList ('\"' + $env:IMI_HELPER + '\"') -WorkingDirectory $env:IMI_RUNTIME -WindowStyle Hidden } else { $node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source; if ($node) { Start-Process -FilePath $node -ArgumentList ('\"' + $env:IMI_HELPER + '\"') -WorkingDirectory $env:IMI_RUNTIME -WindowStyle Hidden } } }"

rem Wait until the helper is listening, about 10 seconds max.
for /l %%i in (1,1,10) do (
  powershell -NoProfile -Command "try { $c=New-Object Net.Sockets.TcpClient('127.0.0.1',19841); $c.Close(); exit 0 } catch { exit 1 }" >nul 2>nul
  if not errorlevel 1 goto helper_ready
  ping -n 2 127.0.0.1 >nul
)

:helper_ready
rem Start the shared go2rtc engine.
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "if (-not (Get-NetTCPConnection -LocalPort 19840 -State Listen -ErrorAction SilentlyContinue)) { Start-Process -FilePath $env:IMI_ENGINE -ArgumentList '-config', $env:IMI_CONFIG -WorkingDirectory $env:IMI_RUNTIME -WindowStyle Hidden }"

rem Wait until the engine accepts connections, about 8 seconds max.
for /l %%i in (1,1,20) do (
  powershell -NoProfile -Command "try { $c=New-Object Net.Sockets.TcpClient('127.0.0.1',19840); $c.Close(); exit 0 } catch { exit 1 }" >nul 2>nul
  if not errorlevel 1 goto ready
  ping -n 2 127.0.0.1 >nul
)

echo.
echo [IMI-LAN] go2rtc did not start in time; the browser page may be unreachable.
echo           Check %RUNTIME%\engine.log or run fix-firewall.bat as administrator.

:ready
if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" (
  start "" "%ProgramFiles%\Google\Chrome\Application\chrome.exe" --app=%URL% --window-size=1440,900
) else if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" (
  start "" "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" --app=%URL% --window-size=1440,900
) else if exist "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" (
  start "" "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" --app=%URL% --window-size=1440,900
) else (
  start "" %URL%
)

endlocal
