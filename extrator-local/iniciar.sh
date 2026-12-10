#!/usr/bin/env bash
cd "$(dirname "$0")"
command -v node >/dev/null || { echo "Node.js não encontrado. Instale a versão LTS em https://nodejs.org"; exit 1; }
[ -d node_modules ] || { echo "Instalando dependências (só na primeira vez)..."; npm install --no-audit --no-fund || exit 1; }
exec node --experimental-strip-types servidor.mjs
