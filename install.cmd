@echo off
setlocal
set "TARGET=%USERPROFILE%\.agents\skills\dsh-github-publish"
echo Installing dsh-github-publish skill...
if not exist "%TARGET%" mkdir "%TARGET%"
xcopy "%~dp0*" "%TARGET%\" /E /I /Y /Q >nul
if errorlevel 1 (
  echo Failed to copy files to %TARGET%
  exit /b 1
)
echo.
echo Installed to: %TARGET%
echo Open a new DSH session to load the skill.
endlocal
