@echo off
rem FLAI: установка в один клик. Параметры пробрасываются в install.ps1.
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
set "CODE=%ERRORLEVEL%"
if not "%CODE%"=="0" (
  echo.
  echo Установка завершилась с кодом %CODE%.
  pause
)
endlocal & exit /b %CODE%
