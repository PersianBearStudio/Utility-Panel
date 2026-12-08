#!/usr/bin/env bash
# Teardown for scripts/e2e-boot.sh: stop the E2E dev server + mock and delete
# the throwaway workspace. Safe to run repeatedly.
set -u
[ -f /tmp/e2e-env ] || { echo "no e2e environment running"; exit 0; }
TMP=$(cat /tmp/e2e-env)
for pidfile in "$TMP/dev.pid" "$TMP/mock.pid"; do
  if [ -f "$pidfile" ]; then
    kill "$(cat "$pidfile")" 2>/dev/null || true
  fi
done
sleep 1
rm -rf "$TMP" /tmp/e2e-env /tmp/e2e-port /tmp/e2e-mock-port 2>/dev/null || true
echo "e2e environment torn down"
