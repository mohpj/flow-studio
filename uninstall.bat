@echo off
setlocal
chcp 65001 >nul
title Flow Studio - Uninstall

set "ROOT=%~dp0"
set "AGDIR=%USERPROFILE%\.gemini\antigravity"

echo.
echo ============================================================
echo   Flow Studio - حذف از Antigravity / Uninstall
echo ============================================================
echo.

if exist "%AGDIR%\skills\flow-studio-director" (
  rmdir /S /Q "%AGDIR%\skills\flow-studio-director"
  echo [OK] اسکیل از Antigravity حذف شد. / Skill folder removed.
) else (
  echo [-] پوشه اسکیل پیدا نشد. / Skill folder not present.
)

if exist "%AGDIR%\mcp_config.json" (
  node -v >nul 2>&1
  if errorlevel 1 (
    echo [!] Node.js پیدا نشد؛ ورودی "flow-studio" را از این فایل دستی پاک کنید:
    echo     %AGDIR%\mcp_config.json
    echo     Node.js not found; please remove the "flow-studio" entry manually.
  ) else (
    node "%ROOT%server\install-merge.js" "%AGDIR%\mcp_config.json" --remove
    echo [OK] ورودی MCP حذف شد. نسخه پشتیبان: mcp_config.json.bak
    echo      MCP entry removed. A backup was kept as mcp_config.json.bak.
  )
) else (
  echo [-] فایل mcp_config.json پیدا نشد. / No mcp_config.json found.
)

echo.
echo حذف کامل شد. اکستنشن کروم را هم می‌توانید از chrome://extensions بردارید.
echo Done. You can also remove the Chrome extension from chrome://extensions.
echo.
pause
endlocal
