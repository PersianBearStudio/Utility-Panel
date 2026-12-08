#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# Utility Panel - server installer / non-destructive updater / diagnostics
#
# Usage (from inside the project checkout, or with --dir):
#   bash scripts/server-install.sh install    [--dir PATH] [--port N]
#   bash scripts/server-install.sh update      [--dir PATH]
#   bash scripts/server-install.sh diagnose     [--dir PATH]
#
# Commands
#   install   : prepare .env (never overwrite an existing one), install deps,
#               create/keep the SQLite schema, build, install the systemd
#               service (unless PANEL_SKIP_SERVICE=1 or no systemd), start it
#               and health-check it. Safe to re-run on an existing install.
#   update    : NON-DESTRUCTIVE update of an existing installation:
#               backs up the database, keeps .env and data/ untouched, pulls
#               code (git, optional), applies schema changes SAFELY (refuses
#               destructive ones), rebuilds, restarts, health-checks, and
#               prints rollback instructions on failure.
#   diagnose  : print the environment report (Node, disk, DB, binaries,
#               service, health) - same checks the panel's Deployment Center
#               tab shows, for the command line.
#
# Relevant environment overrides (all optional):
#   PANEL_SKIP_SERVICE=1   do not touch systemd (containers, testing)
#   PANEL_SKIP_GIT=1       update without git pull (offline/local code)
#   PANEL_SERVICE_NAME     systemd unit name (default: utility-panel)
#   PANEL_PORT             port for health checks / unit file (default: 3000
#                          or PORT from .env)
# ---------------------------------------------------------------------------
set -u

SERVICE_NAME="${PANEL_SERVICE_NAME:-utility-panel}"
COMMAND="${1:-}"
shift || true

# ---- arg parsing ------------------------------------------------------------
PANEL_DIR="${PANEL_DIR:-}"
while [ $# -gt 0 ]; do
  case "$1" in
    --dir) PANEL_DIR="$2"; shift 2 ;;
    --port) PANEL_PORT="$2"; shift 2 ;;
    *) echo "Unknown option: $1"; exit 1 ;;
  esac
done

# resolve the project directory: --dir, else the repo this script lives in
if [ -z "$PANEL_DIR" ]; then
  SCRIPT_SOURCE="${BASH_SOURCE[0]}"
  # resolve symlinks without readlink -f dependence
  while [ -L "$SCRIPT_SOURCE" ]; do
    DIR=$(cd -P "$(dirname "$SCRIPT_SOURCE")" >/dev/null 2>&1 && pwd)
    SCRIPT_SOURCE=$(readlink "$SCRIPT_SOURCE")
    [[ $SCRIPT_SOURCE != /* ]] && SCRIPT_SOURCE="$DIR/$SCRIPT_SOURCE"
  done
  PANEL_DIR=$(cd -P "$(dirname "$SCRIPT_SOURCE")/.." >/dev/null 2>&1 && pwd)
fi

bold()  { printf '\033[1m%s\033[0m\n' "$1"; }
step()  { printf '\n\033[1m==> %s\033[0m\n' "$1"; }
ok()    { printf '  \033[32mOK\033[0m %s\n' "$1"; }
warn()  { printf '  \033[33m!!\033[0m %s\n' "$1"; }
fail()  { printf '  \033[31mXX\033[0m %s\n' "$1"; }
die()   { fail "$1"; exit 1; }

# ---- helpers ------------------------------------------------------------------

require_project() {
  [ -f "$PANEL_DIR/package.json" ] || die "'$PANEL_DIR' is not a Utility Panel checkout (package.json missing)."
  grep -q '"utility-panel"' "$PANEL_DIR/package.json" || die "package.json in '$PANEL_DIR' is not the Utility Panel."
}

node_major() {
  command -v node >/dev/null 2>&1 || { echo 0; return; }
  node -v | sed 's/v\([0-9]*\).*/\1/'
}

check_node() {
  local major
  major=$(node_major)
  if [ "$major" -lt 20 ]; then
    fail "Node.js 20+ is required (found: $(node -v 2>/dev/null || echo 'not installed'))."
    cat <<'EOF'
  Install Node.js 20+ with ONE of:
    # Debian/Ubuntu (NodeSource, Node 24):
      curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
      sudo apt-get install -y nodejs
    # RHEL/Fedora:
      sudo dnf module install nodejs:24
    # any distro (nvm):
      curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
      . ~/.bashrc && nvm install 24
  Then re-run this script. Nothing was changed yet.
EOF
    exit 1
  fi
  ok "Node.js $(node -v)"
}

detect_pm() {
  if command -v bun >/dev/null 2>&1; then PM="bun"; else PM="npm"; fi
}

# reads KEY=VALUE from .env if present (no eval of arbitrary shell)
env_value() {
  local key="$1" file="$PANEL_DIR/.env" value=""
  [ -f "$file" ] || { echo ""; return; }
  value=$(grep -E "^\s*${key}\s*=" "$file" 2>/dev/null | tail -1 | sed -E "s/^\s*${key}\s*=\s*//; s/^['\"]|['\"]$//g")
  echo "$value"
}

db_file() {
  local url
  url=$(env_value DATABASE_URL)
  [ -z "$url" ] && url="file:db/custom.db"
  local file="${url#file:}"
  case "$file" in
    /*) echo "$file" ;;
    *) echo "$PANEL_DIR/$file" ;;
  esac
}

panel_port() {
  if [ -n "${PANEL_PORT:-}" ]; then echo "$PANEL_PORT"; return; fi
  local p
  p=$(env_value PORT)
  [ -z "$p" ] && p=3000
  echo "$p"
}

have_systemd() {
  [ "${PANEL_SKIP_SERVICE:-0}" = "1" ] && return 1
  [ "$(ps -p 1 -o comm= 2>/dev/null)" = "systemd" ] || [ -d /run/systemd/system ]
}

service_active() { systemctl is-active --quiet "$SERVICE_NAME" 2>/dev/null; }

health_check() {
  local port="$1" i body
  for i in $(seq 1 30); do
    body=$(curl -s -m 3 "http://127.0.0.1:${port}/api/health" 2>/dev/null || true)
    if echo "$body" | grep -q '"ok":true'; then
      ok "health check passed on port $port: $body"
      return 0
    fi
    sleep 2
  done
  fail "health check on http://127.0.0.1:${port}/api/health did not pass within ~60s"
  return 1
}

db_backup() {
  local db; db=$(db_file)
  if [ -f "$db" ]; then
    local backup="${db}.backup-$(date +%Y%m%d-%H%M%S)"
    cp "$db" "$backup" || die "Could not back up the database - aborting BEFORE touching anything."
    ok "database backed up: $backup"
    # keep the 5 most recent backups
    ls -1t "${db}.backup-"* 2>/dev/null | tail -n +6 | xargs -r rm -f --
    echo "$backup"
  else
    echo ""
  fi
}

rollback_hint() {
  local db; db=$(db_file)
  cat <<EOF

  ---------------- ROLLBACK (if needed) ----------------
  The update was designed so nothing user-owned is lost:
    .env, data/ and the database were preserved; a DB
    backup was made before any change.
  To roll back the CODE and rebuild the previous version:
    cd "$PANEL_DIR"
    git log --oneline -5            # find the previous commit
    git checkout <previous-commit-or-tag>
    npm install && npm run build
    sudo systemctl restart $SERVICE_NAME
  To also restore the DATABASE backup:
    systemctl stop $SERVICE_NAME
    cp <chosen-backup> "$db"
    systemctl start $SERVICE_NAME
  ------------------------------------------------------
EOF
}

# ---- install -------------------------------------------------------------------

cmd_install() {
  bold "Utility Panel - install"
  require_project
  check_node
  detect_pm
  cd "$PANEL_DIR" || exit 1
  local port; port=$(panel_port)
  step "Environment"
  echo "  project dir : $PANEL_DIR"
  echo "  package mgr : $PM"
  echo "  port        : $port"

  # .env: never overwrite an existing one
  step "Configuration"
  if [ -f .env ]; then
    ok "existing .env kept (edit it freely, then re-run 'update')"
  else
    cp .env.example .env && chmod 600 .env
    # Production runs the standalone build, whose server re-anchors relative
    # paths - pin the database and data dir to ABSOLUTE locations so dev,
    # CLI and the production server all open the same files.
    sed -i.bak \
      -e "s#^DATABASE_URL=.*#DATABASE_URL=file:${PANEL_DIR}/db/custom.db#" \
      -e "s#^DATA_DIR=.*#DATA_DIR=${PANEL_DIR}/data#" .env
    rm -f .env.bak
    ok ".env created: DATABASE_URL + DATA_DIR pinned to this directory (absolute)"
    warn "edit .env now if you need custom locations, then re-run install"
  fi

  step "Dependencies"
  if [ "$PM" = "bun" ]; then bun install || die "bun install failed."; else npm install || die "npm install failed."; fi
  ok "dependencies installed"

  step "Database schema (SQLite - your data is never reset)"
  node scripts/db.mjs db push --skip-generate || die "prisma db push failed - check DATABASE_URL in .env."
  ok "schema present (idempotent)"

  step "Build"
  npm run build || die "build failed - see the compiler output above."
  ok "production build ready (.next/standalone)"

  step "Service"
  if have_systemd; then
    install_service "$port"
  else
    warn "systemd not available (or PANEL_SKIP_SERVICE=1) - start manually:"
    echo "      cd $PANEL_DIR && PORT=$port npm start"
    echo "    For a reboot-proof setup, see docs/DEPLOY-SERVER.md (Docker / nohup notes)."
  fi

  step "Health"
  if service_active; then
    health_check "$port" || { rollback_hint; exit 1; }
  else
    # start the standalone server briefly to verify the build boots, then stop it
    warn "service not active - verifying the build boots directly:"
    local db_url db_data
    db_url=$(env_value DATABASE_URL)
    db_data=$(env_value DATA_DIR)
    local -a boot_env=(PORT="$port" HOSTNAME=127.0.0.1 NODE_ENV=production)
    [ -n "$db_url" ] && boot_env+=(DATABASE_URL="$db_url")
    [ -n "$db_data" ] && boot_env+=(DATA_DIR="$db_data")
    ( env "${boot_env[@]}" node .next/standalone/server.js >/tmp/panel-install-check.log 2>&1 & echo $! > /tmp/panel-install-check.pid )
    if health_check "$port"; then
      kill "$(cat /tmp/panel-install-check.pid)" 2>/dev/null || true
      ok "the production build boots and answers /api/health"
    else
      kill "$(cat /tmp/panel-install-check.pid)" 2>/dev/null || true
      cat /tmp/panel-install-check.log 2>/dev/null | tail -20
      die "the production build did not become healthy - see the log above."
    fi
  fi

  bold "Install finished."
  cat <<EOF

  Open the panel:  http://127.0.0.1:${port}
  First visit:     the one-time setup screen to create the administrator
  Behind a proxy?  docs/DEPLOY-SERVER.md has nginx/caddy examples
  Manage:          systemctl status ${SERVICE_NAME} / journalctl -u ${SERVICE_NAME} -f
EOF
}

install_service() {
  local port="$1" unit="/etc/systemd/system/${SERVICE_NAME}.service"
  if [ -f "$unit" ]; then
    ok "unit ${SERVICE_NAME}.service already installed (kept as-is)"
  else
    sed "s#/srv/utility-panel#${PANEL_DIR}#g; s#^Environment=PORT=.*#Environment=PORT=${port}#" \
      "$PANEL_DIR/scripts/utility-panel.service" > "$unit" 2>/dev/null \
      || die "could not write $unit (run with sudo)."
    ok "unit installed: $unit (WorkingDirectory=$PANEL_DIR, PORT=$port)"
    warn "review the User= line in $unit (default: a dedicated 'utility-panel' user)"
  fi
  systemctl daemon-reload
  if service_active; then
    systemctl restart "$SERVICE_NAME" || die "service restart failed."
    ok "service restarted"
  else
    systemctl enable --now "$SERVICE_NAME" >/dev/null 2>&1 || die "systemctl enable --now failed."
    ok "service enabled and started"
  fi
}

# ---- update (non-destructive) ---------------------------------------------------

cmd_update() {
  bold "Utility Panel - update (non-destructive)"
  require_project
  check_node
  detect_pm
  cd "$PANEL_DIR" || exit 1
  local port; port=$(panel_port)

  step "Pre-flight - user data must survive this update"
  local db; db=$(db_file)
  echo "  database    : $db"
  local data_dir; data_dir="$(env_value DATA_DIR)"; [ -z "$data_dir" ] && data_dir="data (default)"
  echo "  data dir    : $data_dir (inside $PANEL_DIR)"
  local backup
  backup=$(db_backup)
  [ -f .env ] && ok ".env present and will NOT be touched" || warn "no .env found (defaults will apply)"

  local was_active=0
  if service_active; then was_active=1; fi

  step "Stopping the service"
  if [ "$was_active" = "1" ]; then
    systemctl stop "$SERVICE_NAME" || die "could not stop $SERVICE_NAME."
    ok "stopped"
  elif have_systemd; then
    echo "  (service not running)"
  else
    echo "  (no systemd service / PANEL_SKIP_SERVICE=1 - restart the panel yourself after this update)"
  fi

  step "Updating code"
  if [ "${PANEL_SKIP_GIT:-0}" = "1" ]; then
    warn "PANEL_SKIP_GIT=1 - using the code as-is"
  elif [ -d .git ]; then
    if ! git pull --ff-only; then
      systemctl start "$SERVICE_NAME" 2>/dev/null || true
      die "git pull failed (diverged history or no network). Fix git manually or re-run with PANEL_SKIP_GIT=1. Nothing was changed."
    fi
    ok "code updated (git pull --ff-only)"
  else
    warn "not a git checkout - continuing with the current code (PANEL_SKIP_GIT=1 skips this notice)"
  fi

  step "Dependencies"
  if [ "$PM" = "bun" ]; then bun install || { rollback_hint; die "bun install failed."; }
  else npm install || { rollback_hint; die "npm install failed."; }; fi
  ok "dependencies updated"

  step "Database schema - SAFELY (refuses destructive changes)"
  if ! node scripts/db.mjs db push --skip-generate; then
    rollback_hint
    die "prisma db push refused (the schema change would lose data). Review the migration manually - your database is UNTOUCHED."
  fi
  ok "schema up to date (no data lost)"

  step "Build"
  npm run build || { rollback_hint; die "build failed - the previous .next/standalone build still works."; }
  ok "rebuilt"

  step "Starting the service"
  if [ "$was_active" = "1" ]; then
    systemctl start "$SERVICE_NAME" || { rollback_hint; die "service did not start."; }
    health_check "$port" || { rollback_hint; exit 1; }
    ok "service is back and healthy"
  else
    warn "the service was not running before the update - start it when ready:"
    echo "      systemctl start $SERVICE_NAME   (or: PORT=$port npm start)"
  fi

  bold "Update finished - user data intact."
  [ -n "$backup" ] && echo "  DB backup from before the update: $backup"
  rollback_hint
}

# ---- diagnose -------------------------------------------------------------------

cmd_diagnose() {
  bold "Utility Panel - diagnostics"
  require_project || true
  local port; port=$(panel_port)
  local problems=0

  step "Runtime"
  local major; major=$(node_major)
  if [ "$major" -ge 20 ]; then ok "Node.js $(node -v)"; else fail "Node.js too old/missing (need 20+)"; problems=$((problems+1)); fi
  command -v npm >/dev/null 2>&1 && ok "npm $(npm -v)" || warn "npm not found (bun?)"
  command -v bun >/dev/null 2>&1 && ok "bun $(bun --version)" || true
  echo "  OS: $(uname -sr) ($(uname -m))"

  step "Project"
  echo "  dir        : $PANEL_DIR"
  [ -f "$PANEL_DIR/.env" ] && ok ".env present ($(stat -c '%a' "$PANEL_DIR/.env" 2>/dev/null) - should be 600)" \
    || warn ".env missing (defaults apply)"
  local db; db=$(db_file)
  if [ -f "$db" ]; then
    ok "database: $db ($(du -h "$db" | cut -f1))"
  else
    warn "database not created yet: $db (run 'install' or 'npm run db:push')"
  fi
  local data_dir; data_dir="$(env_value DATA_DIR)"
  [ -z "$data_dir" ] && data_dir="data"
  case "$data_dir" in /*) ;; *) data_dir="$PANEL_DIR/$data_dir" ;; esac
  if [ -d "$data_dir" ]; then
    ok "data dir: $data_dir ($(du -sh "$data_dir" 2>/dev/null | cut -f1), $(df -h "$data_dir" | awk 'NR==2{print $4}') free on its volume)"
  else
    echo "  data dir (not yet created): $data_dir"
  fi

  step "Optional binaries (missing ones just disable their feature)"
  if command -v yt-dlp >/dev/null 2>&1; then ok "yt-dlp $(yt-dlp --version 2>/dev/null | head -1)"
  else warn "yt-dlp missing - video downloader disabled (pip3 install yt-dlp)"; fi
  if command -v ffmpeg >/dev/null 2>&1; then ok "ffmpeg present"; else warn "ffmpeg missing - video merging unavailable (apt install ffmpeg)"; fi
  if [ -n "$(env_value PLAYWRIGHT_CHROMIUM_PATH)" ] && [ -x "$(env_value PLAYWRIGHT_CHROMIUM_PATH)" ]; then
    ok "Chromium (PLAYWRIGHT_CHROMIUM_PATH)"
  elif [ -d "$PANEL_DIR/node_modules/playwright-core" ] || command -v chromium >/dev/null 2>&1; then
    ok "Chromium/Playwright available"
  else
    warn "Chromium missing - inspector disabled (npx playwright install chromium)"
  fi

  step "Service"
  if have_systemd; then
    if systemctl cat "$SERVICE_NAME" >/dev/null 2>&1; then
      if service_active; then ok "systemd service $SERVICE_NAME: active"
      else fail "systemd service $SERVICE_NAME: $(systemctl is-active "$SERVICE_NAME" 2>/dev/null)"; problems=$((problems+1)); fi
    else
      warn "no systemd unit installed for $SERVICE_NAME (run 'install')"
    fi
  else
    echo "  systemd not available (container?) - expect a manual/Docker start"
  fi

  step "Health"
  local body
  body=$(curl -s -m 3 "http://127.0.0.1:${port}/api/health" 2>/dev/null || true)
  if echo "$body" | grep -q '"ok":true'; then
    ok "$body"
  else
    warn "no healthy panel on port $port (is it running?)"
  fi

  bold "Result: $problems critical problem(s)"
  echo "  In-panel equivalent: Deployment Center -> Self-hosted server tab."
  exit "$problems"
}

# ---- entry ----------------------------------------------------------------------

case "$COMMAND" in
  install)   cmd_install ;;
  update)    cmd_update ;;
  diagnose)  cmd_diagnose ;;
  *) cat <<'EOF'
Utility Panel server tool

Usage:
  bash scripts/server-install.sh install  [--dir PATH] [--port N]
  bash scripts/server-install.sh update   [--dir PATH]
  bash scripts/server-install.sh diagnose [--dir PATH]

Environment overrides:
  PANEL_SKIP_SERVICE=1   don't touch systemd (containers/testing)
  PANEL_SKIP_GIT=1       update without git pull
  PANEL_SERVICE_NAME     systemd unit name (default: utility-panel)
EOF
  exit 1 ;;
esac
