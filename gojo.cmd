@echo off
rem gojo - host CLI for the gojo Docker bundle. Requires Node 18+.
where node >nul 2>nul
if errorlevel 1 (
  echo error: Node 18+ is required. Install it with: winget install OpenJS.NodeJS
  exit /b 1
)
node "%~dp0gojo.mjs" %*
exit /b %ERRORLEVEL%
