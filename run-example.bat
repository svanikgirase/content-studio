@echo off
rem Runs the pipeline once and saves the post + trace into examples\
cd /d "%~dp0"
call npm start -- "How the Pomodoro Technique works" --audience "university students" --words 700 --save-example --demo-loop
echo.
pause
