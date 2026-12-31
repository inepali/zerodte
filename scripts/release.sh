#!/bin/sh
# Builds dist/zerodte-server.zip: only what the server needs. No tests, records or secrets.
set -e
cd "$(dirname "$0")/.."
rm -rf dist && mkdir -p dist/zerodte/src
cp Dockerfile docker-compose.yml .dockerignore .env.server.example package.json DEPLOY.md dist/zerodte/
for f in src/*.ts src/*.html; do case "$f" in src/demo.ts|src/try.ts|src/sim.ts) ;; *) cp "$f" dist/zerodte/src/ ;; esac; done
(cd dist && if command -v zip >/dev/null; then zip -qrX zerodte-server.zip zerodte; else python3 -m zipfile -c zerodte-server.zip zerodte; fi)
echo "dist/zerodte-server.zip"
