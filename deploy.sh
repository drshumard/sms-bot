#!/usr/bin/env bash
#
# deploy.sh — pull the latest code and (re)start the app. Run this ON THE
# SERVER after pushing to GitHub. It is safe to run repeatedly.
#
#   From the server:   cd /opt/ghl-sms-bot && ./deploy.sh
#   From your laptop:  git push && ssh ubuntu@sms.drshumard.com 'cd /opt/ghl-sms-bot && ./deploy.sh'
#
# What it does: fast-forwards the checkout to origin, installs prod deps only
# when the lockfile changed, reloads the app under PM2 (zero-downtime), then
# health-checks it. It NEVER touches .env (gitignored) and does NOT run DB
# migrations — those live in Supabase and are applied by hand (see deploy.md).

set -euo pipefail

APP_NAME="ghl-sms-bot"

# Always operate from the repo root (this script's own directory), no matter
# where it was invoked from.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

echo "==> Deploying ${APP_NAME} from ${SCRIPT_DIR}"

# 1. Refuse to deploy without a .env — the app would start misconfigured.
if [[ ! -f .env ]]; then
  echo "ERROR: no .env in ${SCRIPT_DIR}. Create it first (see deploy.md step A5)." >&2
  exit 1
fi

# 2. Sync the checkout to the latest commit on the tracked branch.
BRANCH="$(git rev-parse --abbrev-ref HEAD)"
if [[ "$BRANCH" == "HEAD" ]]; then
  echo "ERROR: detached HEAD. Run 'git checkout main' first." >&2
  exit 1
fi

echo "==> Fetching origin/${BRANCH} ..."
git fetch --prune origin
OLD_REV="$(git rev-parse HEAD)"
git reset --hard "origin/${BRANCH}"   # safe for .env: it's untracked/ignored
NEW_REV="$(git rev-parse HEAD)"

if [[ "$OLD_REV" == "$NEW_REV" ]]; then
  echo "==> Already at latest (${NEW_REV:0:8}); reloading anyway."
else
  echo "==> ${OLD_REV:0:8} -> ${NEW_REV:0:8}"
fi

# 3. Install production deps only when package-lock/package.json changed
#    (or node_modules is missing). Clean & deterministic via npm ci.
if [[ ! -d node_modules ]] || ! git diff --quiet "$OLD_REV" "$NEW_REV" -- package-lock.json package.json; then
  echo "==> Installing dependencies (npm ci --omit=dev) ..."
  npm ci --omit=dev
else
  echo "==> Dependencies unchanged; skipping npm ci."
fi

# 4. Reload (or first-time start) under PM2, then persist the process list.
if pm2 describe "$APP_NAME" >/dev/null 2>&1; then
  echo "==> Reloading PM2 process ..."
  pm2 reload ecosystem.config.js --update-env
else
  echo "==> Starting PM2 process (first run) ..."
  pm2 start ecosystem.config.js
fi
pm2 save >/dev/null

# 5. Health check against the actual configured port (read from .env).
PORT_LINE="$(grep -E '^PORT=' .env | tail -n1 || true)"
PORT="${PORT_LINE#PORT=}"
PORT="${PORT//\"/}"; PORT="${PORT//\'/}"
PORT="$(tr -d '[:space:]' <<<"$PORT")"
PORT="${PORT:-3000}"
HEALTH_URL="http://127.0.0.1:${PORT}/healthz"

echo "==> Health check ${HEALTH_URL} ..."
code=""
for _ in $(seq 1 10); do
  code="$(curl -s -o /tmp/ghl_health.json -w '%{http_code}' --max-time 5 "$HEALTH_URL" || true)"
  if [[ "$code" == "200" ]]; then
    echo "OK: healthy — $(cat /tmp/ghl_health.json)"
    echo "OK: deploy complete (${NEW_REV:0:8})."
    exit 0
  fi
  sleep 2
done

echo "ERROR: health check failed (last HTTP ${code:-none}). Recent logs:" >&2
pm2 logs "$APP_NAME" --lines 30 --nostream || true
exit 1
