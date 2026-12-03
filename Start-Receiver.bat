@echo off
chcp 65001 >nul
title SendTextOffline - Windows BLE Receiver
cd /d "%~dp0"

echo ====================================================
echo   SendTextOffline - Dang khoi dong Laptop Receiver
echo ====================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
    echo [LOI] Khong tim thay Node.js tren may tinh.
    pause
    exit /b 1
)

start "" "http://127.0.0.1:4789"
node receiver\server.js
pause
