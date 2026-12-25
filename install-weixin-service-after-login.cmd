@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0" || exit /b 1
if not defined CODEXBRIDGE_STATE_DIR set "CODEXBRIDGE_STATE_DIR=%USERPROFILE%\.codexbridge"
if not defined CODEXBRIDGE_DEFAULT_CWD set "CODEXBRIDGE_DEFAULT_CWD=%USERPROFILE%\Documents"
if not exist "%CODEXBRIDGE_DEFAULT_CWD%\." (
  echo Working directory missing. Set CODEXBRIDGE_DEFAULT_CWD to an existing folder. 1>&2
  exit /b 1
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File ".\scripts\service\install-windows-task.ps1" -DefaultCwd "%CODEXBRIDGE_DEFAULT_CWD%" -StateDir "%CODEXBRIDGE_STATE_DIR%"
if errorlevel 1 exit /b 1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File ".\scripts\service\status-windows-task.ps1"
