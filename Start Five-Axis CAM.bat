@echo off
title Five-axis CAM launcher
cd /d "%~dp0"

rem Already running on 8080? Then just open the browser again.
powershell -NoProfile -Command "try { $c = New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1', 8080); $c.Close(); exit 0 } catch { exit 1 }" >nul 2>nul
if %errorlevel%==0 goto open

rem Start the server minimized. The first run may download the package,
rem so wait until the port answers (up to ~20 s) before opening the browser.
start "Five-axis CAM server" /min cmd /c "npx -y http-server -p 8080 -c-1"
powershell -NoProfile -Command "$ok = $false; for ($i = 0; $i -lt 80; $i++) { try { $c = New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1', 8080); $c.Close(); $ok = $true; break } catch { Start-Sleep -m 250 } }; if (-not $ok) { exit 1 }" >nul 2>nul
if not %errorlevel%==0 (
  echo.
  echo  The server did not start within 20 seconds.
  echo  Check your internet connection ^(first run downloads http-server^)
  echo  or that port 8080 is not already in use.
  pause
  exit /b 1
)

:open
start "" "http://127.0.0.1:8080"
echo.
echo  Five-axis CAM is open in your browser.
echo.
echo  Keep the minimized "Five-axis CAM server" window running while you work.
echo  Close that window to stop the server.
echo.
ping -n 5 127.0.0.1 >nul
