@echo off
setlocal
chcp 65001 >nul
title Flow Studio - Install (Antigravity)

set "ROOT=%~dp0"
echo.
echo ============================================================
echo   Flow Studio - نصب برای Google Antigravity
echo   Flow Studio - Setup for Google Antigravity
echo ============================================================
echo.

REM --- 1) Node.js check -------------------------------------------------
node -v >nul 2>&1
if errorlevel 1 (
  echo [X] Node.js پیدا نشد. / Node.js was not found.
  echo     آن را از این آدرس نصب کنید و دوباره این فایل را اجرا کنید:
  echo     Please install it from: https://nodejs.org  ^(version 18 or newer^)
  echo.
  pause
  exit /b 1
)
for /f "tokens=*" %%v in ('node -v') do echo [OK] Node.js %%v

REM --- 2) Antigravity: merge MCP config + copy skill --------------------
set "AGDIR=%USERPROFILE%\.gemini\antigravity"
if exist "%AGDIR%" (
  echo.
  echo [..] در حال ثبت سرور MCP در Antigravity ...
  if exist "%AGDIR%\mcp_config.json" copy /y "%AGDIR%\mcp_config.json" "%AGDIR%\mcp_config.json.bak" >nul
  node "%ROOT%server\install-merge.js" "%AGDIR%\mcp_config.json" "%ROOT%server\mcp-server.js"
  if not exist "%AGDIR%\skills" mkdir "%AGDIR%\skills"
  xcopy /E /I /Y /Q "%ROOT%.agent\skills\flow-studio-director" "%AGDIR%\skills\flow-studio-director" >nul
  echo [OK] Antigravity آماده است: سرور MCP ثبت شد و اسکیل کپی شد.
  echo      اگر mcp_config.json از قبل وجود داشت، نسخه پشتیبان آن با نام
  echo      mcp_config.json.bak ذخیره شد.
) else (
  echo.
  echo [!] پوشه Antigravity پیدا نشد: %AGDIR%
  echo     اول Antigravity را یک بار اجرا کنید تا این پوشه ساخته شود،
  echo     بعد دوباره install.bat را اجرا کنید.
  echo     Antigravity folder not found. Run Antigravity once, then re-run this installer.
)

echo.
echo ------------------------------------------------------------
echo   اگر خواستید سرور را دستی در تنظیمات MCP ثبت کنید:
echo   Manual MCP entry (only if the automatic step above did not run):
echo ------------------------------------------------------------
echo   {
echo     "mcpServers": {
echo       "flow-studio": {
echo         "command": "node",
echo         "args": ["%ROOT%server\mcp-server.js"]
echo       }
echo     }
echo   }
echo.
echo ------------------------------------------------------------
echo   قدم‌های بعدی / Next steps:
echo ------------------------------------------------------------
echo   1) همین پوشه FlowStudio را در Antigravity به‌عنوان Workspace باز کنید.
echo      Open this FlowStudio folder as an Antigravity workspace.
echo   2) در Chrome: به chrome://extensions بروید، Developer mode را روشن
echo      کنید، Load unpacked را بزنید و پوشه extension همین فولدر را بدهید.
echo      Load the extension folder via chrome://extensions (Developer mode).
echo   3) یک گفتگوی تازه باز کنید، عکس محصول را بفرستید و فقط بنویسید:
echo      «با Flow Studio برای این محصول ویدیو بساز».
echo      Send a product photo and ask for a video. The agent does the rest.
echo.
echo   نکته: این پوشه را بعد از نصب جابه‌جا نکنید؛ مسیر سرور در تنظیمات
echo   MCP ثبت شده است. / Do not move this folder after installing.
echo.
pause
endlocal
