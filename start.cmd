@echo off
setlocal enabledelayedexpansion

rem Fullscreen control for Windows cmd:
rem   start.cmd fullscreen   enter Claude Code fullscreen/alternate-screen mode
rem   start.cmd windowed     use normal cmd scrollback
rem Without one of those first arguments, config.ini [ui].fullscreen is used.
if /I "%~1"=="fullscreen" (
  set "CLAUDE_CODE_NO_FLICKER=1"
  shift
  goto run_cli
)
if /I "%~1"=="fs" (
  set "CLAUDE_CODE_NO_FLICKER=1"
  shift
  goto run_cli
)
if /I "%~1"=="windowed" (
  set "CLAUDE_CODE_NO_FLICKER=0"
  shift
  goto run_cli
)
if /I "%~1"=="nofs" (
  set "CLAUDE_CODE_NO_FLICKER=0"
  shift
  goto run_cli
)
if /I "%~1"=="normal" (
  set "CLAUDE_CODE_NO_FLICKER=0"
  shift
  goto run_cli
)

:run_cli
set "ANTHROPIC_BASE_URL=http://127.0.0.1:3456"
set "ANTHROPIC_AUTH_TOKEN="
start "" /b cmd /c "node .\faia-anthropic-proxy.mjs >nul 2>nul"

rem Wait for FAIA proxy to be ready before launching Claude Code
echo Waiting for FAIA proxy...
:wait_proxy
powershell -Command "try {$r=Invoke-WebRequest -Uri 'http://127.0.0.1:3456/health' -TimeoutSec 1 -UseBasicParsing;exit 0}catch{exit 1}" >nul 2>nul
if %ERRORLEVEL% NEQ 0 (
  timeout /t 1 /nobreak >nul
  goto wait_proxy
)
echo FAIA proxy is ready.

node .\cli.js %*
