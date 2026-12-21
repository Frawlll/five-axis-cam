@echo off
setlocal
title Five-Axis CAM
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  Node.js is not installed. Install it from https://nodejs.org ^(the LTS version^),
  echo  then run this again.
  echo.
  pause
  exit /b 1
)

rem Already running? Then just open the browser.
powershell -NoProfile -Command "try { $c = New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1', 8080); $c.Close(); exit 0 } catch { exit 1 }" >nul 2>nul
if not errorlevel 1 (
  start "" "http://localhost:8080"
  exit /b 0
)

if not exist "bin\cam-gpu-engine.exe" (
  echo  bin\cam-gpu-engine.exe is missing, so the CPU engine will be used. It is slower.
  echo.
)

rem The first time only: let the other computers on the network reach this
rem one. Windows asks for permission for the firewall rule.
netsh advfirewall firewall show rule name="Five-Axis CAM" >nul 2>nul
if errorlevel 1 (
  echo  Allowing other computers on the network to open this page.
  echo  Windows will ask for permission ^(once only^).
  echo.
  powershell -NoProfile -Command "Start-Process netsh -ArgumentList 'advfirewall firewall add rule name=\"Five-Axis CAM\" dir=in action=allow protocol=TCP localport=8080' -Verb RunAs -Wait" >nul 2>nul
  netsh advfirewall firewall show rule name="Five-Axis CAM" >nul 2>nul
  if errorlevel 1 (
    echo  The rule was not added. This computer can use the program as it is; to open
    echo  the page from other computers, allow TCP port 8080 in Windows Firewall.
    echo.
  )
)

echo.
echo  Starting Five-Axis CAM. Keep this window open while you work; close it to stop.
echo  Options: --port 8081   --cpu   --threads 16
echo.
start "" /b node server\open-when-ready.mjs %*
node server\server.mjs %*
if errorlevel 1 pause
