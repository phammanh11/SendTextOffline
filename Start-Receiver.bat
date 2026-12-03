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
    echo Hay cai dat Node.js (v18 tro len) tai https://nodejs.org
    pause
    exit /b 1
)

node receiver\server.js --open
if errorlevel 1 (
    echo.
    echo [LOI] Server dung dot ngot. Nhan phim bat ky de dong...
    pause
    exit /b 1
)
