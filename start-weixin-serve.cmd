@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0" || exit /b 1
if not defined CODEXBRIDGE_STATE_DIR set "CODEXBRIDGE_STATE_DIR=%USERPROFILE%\.codexbridge"
if not defined CODEXBRIDGE_DEFAULT_CWD set "CODEXBRIDGE_DEFAULT_CWD=%USERPROFILE%\Documents"
if not exist "%CODEXBRIDGE_DEFAULT_CWD%\." (
  echo Working directory missing. Set CODEXBRIDGE_DEFAULT_CWD to an existing folder. 1>&2
  exit /b 1
)
if not defined NODE_EXE set "NODE_EXE=node.exe"
if not defined CODEX_APP_SERVER_TRANSPORT set "CODEX_APP_SERVER_TRANSPORT=stdio"
if not defined CODEXBRIDGE_LOCALE set "CODEXBRIDGE_LOCALE=zh-CN"
rem The bridge resolves CODEX_REAL_BIN or looks for codex.exe / codex.cmd on PATH.
"%NODE_EXE%" "node_modules\tsx\dist\cli.mjs" "src\cli.ts" weixin serve --state-dir "%CODEXBRIDGE_STATE_DIR%" --cwd "%CODEXBRIDGE_DEFAULT_CWD%"
