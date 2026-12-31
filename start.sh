#!/usr/bin/env sh
set -e
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "需要 Node.js 20+：https://nodejs.org/"
  exit 1
fi
if [ ! -d node_modules/express ]; then
  npm install --no-audit --no-fund
fi
if [ ! -d public/fonts/noto-serif-sc ]; then
  node scripts/prepare-fonts.mjs
fi
exec node src/server.js
