#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -d node_modules ]; then
  echo "首次运行：安装依赖…"
  npm ci --no-audit --no-fund
fi

if [ ! -f web/dist/index.html ]; then
  echo "构建前端…"
  npm run build
fi

echo "课序启动中： http://${HOST:-127.0.0.1}:${PORT:-8787}"
exec npm run start -w server
