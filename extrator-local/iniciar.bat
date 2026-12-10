@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js nao encontrado. Instale a versao LTS em https://nodejs.org e rode de novo. & pause & exit /b 1)
if not exist node_modules (
  echo Instalando dependencias ^(so na primeira vez, ~1 minuto^)...
  call npm install --no-audit --no-fund || (echo Falha no npm install. & pause & exit /b 1)
)
node --experimental-strip-types servidor.mjs
pause
