#!/usr/bin/env bash
# Boot the PRODUCTION standalone build on port 3230 with a throwaway
# database + data dir (for smoke/e2e tests against a production build).
# Works from any checkout: everything is relative to the repo root.
#
# Usage:  bash scripts/prod-e2e-boot.sh
# Stop :  kill "$(cat /tmp/panel-prod-e2e.pid)" && rm -rf "$(cat /tmp/panel-prod-e2e-workdir)"
set -euo pipefail
cd "$(dirname "$0")/.."

PORT=3230
WORK=$(mktemp -d -t panel-prod-e2e-XXXXXX)
echo "$WORK" > /tmp/panel-prod-e2e-workdir
DATABASE_URL="file:$WORK/custom.db"
DATA_DIR="$WORK/data"
export DATABASE_URL DATA_DIR PORT

node_modules/.bin/prisma db push --accept-data-loss --skip-generate >/dev/null

# the standalone output is produced by `npm run build`
test -f .next/standalone/server.js || { echo "run 'npm run build' first"; exit 1; }

NODE_ENV=production PORT=3230 nohup node .next/standalone/server.js >"$WORK/server.log" 2>&1 &
echo $! > /tmp/panel-prod-e2e.pid

for i in $(seq 1 60); do
  if curl -fsS "http://localhost:$PORT/api/health" >/dev/null 2>&1; then
    echo "server ready (pid $(cat /tmp/panel-prod-e2e.pid), workdir $WORK)"
    echo "test with: node scripts/smoke-test.mjs http://localhost:$PORT --skip-video"
    exit 0
  fi
  sleep 0.5
done
echo "server failed to boot"; cat "$WORK/server.log"; exit 1
