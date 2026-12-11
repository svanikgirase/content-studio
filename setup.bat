@echo off
rem One-click setup: install packages, run tests, create .env, list Gemini models.
cd /d "%~dp0"

echo.
echo ===== 1. npm install =====
call npm install

echo.
echo ===== 2. npm test =====
call npm test

echo.
echo ===== 3. .env =====
if exist .env (
  echo .env already exists, not changed.
) else (
  if exist "..\travel-planner-agent\.env" (
    copy "..\travel-planner-agent\.env" .env >nul
    >>.env echo.
    >>.env echo LANGSMITH_TRACING=false
    >>.env echo LANGSMITH_API_KEY=
    >>.env echo LANGSMITH_PROJECT=content-studio
    >>.env echo LLM_DELAY_MS=4000
    >>.env echo MAX_REVISIONS=2
    echo .env created. Gemini key copied from travel-planner-agent.
  ) else (
    copy .env.example .env >nul
    echo .env created from .env.example. Put your GEMINI_API_KEY in it.
  )
)

echo.
echo ===== 4. Gemini models your key can use =====
call npm run models

echo.
echo ===== SETUP DONE =====
pause
