#!/usr/bin/env bash
# Boot a throwaway E2E environment: mock Cloudflare API (:9401) + next dev
# (:3230) with a temp DB and the wizard pointed at the mock.
# Leaves both servers running in the background; writes workspace paths to
# /tmp/e2e-env for teardown (scripts/e2e-teardown.sh).
set -u

PORT=3230
MOCK_PORT=9401
# workspace under the PROJECT's tmp/ dir: Next joins an absolute distDir
# onto the project root, so an OS-tmpdir .next tree would leak into the repo
TMP="$(mktemp -d "$PWD/tmp/panel-e2e-XXXXXX")"
echo "$TMP" > /tmp/e2e-env
echo "$PORT" > /tmp/e2e-port
echo "$MOCK_PORT" > /tmp/e2e-mock-port

echo "workspace: $TMP"

# 1. database schema in the throwaway DB
DATABASE_URL="file:$TMP/test.db" bunx prisma db push --accept-data-loss --skip-generate \
  --schema "$PWD/prisma/schema.prisma" >"$TMP/prisma.log" 2>&1 || {
    echo "prisma db push failed:"; tail -5 "$TMP/prisma.log"; exit 1
  }
echo "schema pushed"

# 2. mock cloudflare api
nohup node scripts/test/mock-cloudflare.mjs >"$TMP/mock.log" 2>&1 &
echo $! > "$TMP/mock.pid"

# 3. throwaway dev server with wizard env pointing at the mock
DATABASE_URL="file:$TMP/test.db" \
DATA_DIR="$TMP/data" \
NEXT_DIST_DIR="tmp/$(basename "$TMP")/.next" \
CF_API_BASE="http://127.0.0.1:$MOCK_PORT/client/v4" \
CF_PANEL_URL_OVERRIDE="http://127.0.0.1:$MOCK_PORT" \
CF_VERIFY_ATTEMPTS=3 \
CF_VERIFY_RETRY_MS=300 \
CF_VERIFY_TIMEOUT_MS=3000 \
nohup node node_modules/.bin/next dev -p "$PORT" >"$TMP/dev.log" 2>&1 &
echo $! > "$TMP/dev.pid"

# 4. wait for both to answer
for i in $(seq 1 90); do
  curl -s -m 2 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1 && break
  sleep 2
done
for i in $(seq 1 10); do
  curl -s -m 2 "http://127.0.0.1:$MOCK_PORT/api/health" >/dev/null 2>&1 && break
  sleep 1
done

echo "--- dev :$PORT"
curl -s -m 3 "http://127.0.0.1:$PORT/api/health"
echo
echo "--- mock :$MOCK_PORT"
curl -s -m 3 "http://127.0.0.1:$MOCK_PORT/api/health"
echo
