@echo off
title Integrate-RP PC Controller
cd /d "%~dp0pc-controller"

where node >nul 2>nul
if %errorlevel% neq 0 (
    echo =======================================================
    echo [ERROR] Node.js is not installed!
    echo Please download and install Node.js LTS from:
    echo https://nodejs.org
    echo =======================================================
    pause
    exit /b
)

if not exist node_modules (
    echo =======================================================
    echo [Integrate-RP] Installing required dependencies...
    echo =======================================================
    call npm install
)

set NO_BROWSER=1
start http://localhost:2018
node server.js
if %errorlevel% neq 0 (
    pause
)
