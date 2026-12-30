@echo off
REM Double-click to deploy the API. deploy.sh asks which server and does the work.
cd /d "%~dp0.."
set "BASH_EXE=%ProgramFiles%\Git\bin\bash.exe"
if not exist "%BASH_EXE%" set "BASH_EXE=%LOCALAPPDATA%\Programs\Git\bin\bash.exe"
if not exist "%BASH_EXE%" (echo Git Bash was not found. Install Git for Windows. & pause & exit /b 1)
"%BASH_EXE%" scripts/deploy.sh %*
set "RESULT=%errorlevel%"
echo.
if %RESULT% neq 0 (echo The deploy did not finish. Read the messages above.) else (echo Finished.)
pause
exit /b %RESULT%
