#!/usr/bin/env bash
# Puts the pushed branch on the server: pull, install, build, restart, health check.
#   ./scripts/deploy.sh                       asks which server
#   ./scripts/deploy.sh --env dev             deploys. Stops if the database needs a migration.
#   ./scripts/deploy.sh --env prod --yes      without asking to confirm
#   ./scripts/deploy.sh --env dev --branch x  another branch, this time only. Not for prod.
#   ./scripts/deploy.sh --env dev --migrate   applies waiting migrations too. Only when the owner has agreed to it.
#   ./scripts/deploy.sh --env dev --check     shows what is live and what is waiting. Changes nothing.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONFIG="$ROOT/scripts/deploy.config.sh"
[[ -f "$CONFIG" ]] || cp "$ROOT/scripts/deploy.config.example.sh" "$CONFIG"
source "$CONFIG"
die() { echo "ERROR: $*" >&2; exit 1; }
MIGRATE=0; CHECK=0; YES=0; ENV_NAME=""; OTHER_BRANCH=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --env) ENV_NAME="${2:-}"; shift 2 || die "--env needs dev or prod" ;;
    --branch) OTHER_BRANCH="${2:-}"; shift 2 || die "--branch needs a name" ;;
    --migrate) MIGRATE=1; shift ;; --check) CHECK=1; shift ;; --yes) YES=1; shift ;;
    *) die "Unknown option: $1" ;;
  esac
done
if [[ -z "$ENV_NAME" ]]; then
  [[ -t 0 ]] || die "Pass --env dev or --env prod."
  read -r -p "Which server? 1) dev  2) prod  [1]: " choice
  case "${choice:-1}" in 1|dev) ENV_NAME=dev ;; 2|prod) ENV_NAME=prod ;; *) die "Not a choice: $choice" ;; esac
fi
case "$ENV_NAME" in
  dev) APP_DIR="${DEV_APP_DIR:-}"; PM2_NAME="${DEV_PM2_NAME:-expense-api-dev}"; PORT="${DEV_PORT:-4004}" ;;
  prod) APP_DIR="${PROD_APP_DIR:-}"; PM2_NAME="${PROD_PM2_NAME:-expense-api-prod}"; PORT="${PROD_PORT:-4003}" ;;
  *) die "--env must be dev or prod." ;;
esac
[[ -z "$OTHER_BRANCH" || "$ENV_NAME" == dev ]] || die "prod only takes the $BRANCH branch."
BRANCH="${OTHER_BRANCH:-$BRANCH}"
[[ -n "$APP_DIR" ]] || die "Set ${ENV_NAME^^}_APP_DIR in scripts/deploy.config.sh first."
HEALTH_URL="http://127.0.0.1:$PORT/health"
remote() { ssh -o BatchMode=yes "$DEPLOY_SSH_HOST" "$(printf 'sudo -u %q -H bash -lc %q' "$APP_USER" "${NODE_DIR:+export PATH='$NODE_DIR':\$PATH; }$1")"; }

if [[ $CHECK -eq 1 ]]; then
  remote "cd '$APP_DIR' && git log -1 --oneline && (APP_ENV=$ENV_NAME node dist/migrate.js --check || true) && pm2 describe '$PM2_NAME' | grep -E 'status|uptime|restarts'; curl -fsS '$HEALTH_URL'"
  exit 0
fi
[[ -z "$(git -C "$ROOT" status --porcelain)" ]] || die "There are local changes that are not committed, so they would not be deployed."
git -C "$ROOT" fetch --quiet origin "$BRANCH"
[[ "$(git -C "$ROOT" rev-parse HEAD)" == "$(git -C "$ROOT" rev-parse "origin/$BRANCH")" ]] || die "Push your commits to origin/$BRANCH first."
if [[ "$ENV_NAME" == prod && $YES -eq 0 ]]; then
  [[ -t 0 ]] || die "Pass --yes to deploy to prod without a question."
  read -r -p "This is the REAL server. Type 'deploy' to continue: " answer
  [[ "$answer" == deploy ]] || die "Stopped. Nothing was changed."
fi

remote "set -euo pipefail
cd '$APP_DIR'
test -f .env || { echo 'ERROR: .env is missing on the server'; exit 1; }
grep -q '^APP_ENV=$ENV_NAME\$' .env && grep -q '^PORT=$PORT\$' .env || { echo 'ERROR: .env in $APP_DIR must have APP_ENV=$ENV_NAME and PORT=$PORT'; exit 1; }
before=\$(git rev-parse HEAD)
git fetch --quiet origin '$BRANCH' && git checkout --quiet --force -B '$BRANCH' 'origin/$BRANCH'
npm ci --no-audit --no-fund && npm run build
if ! NODE_ENV=production APP_ENV=$ENV_NAME node dist/migrate.js --check; then
  if [ $MIGRATE -eq 1 ]; then NODE_ENV=production APP_ENV=$ENV_NAME node dist/migrate.js
  else git reset --hard --quiet \"\$before\"; npm ci --no-audit --no-fund; npm run build; echo 'STOPPED: the database needs a migration. Nothing was restarted. Run again with --env $ENV_NAME --migrate once that is agreed.'; exit 1; fi
fi
APP_ENV='$ENV_NAME' PM2_NAME='$PM2_NAME' pm2 startOrReload ecosystem.config.cjs --update-env && pm2 save >/dev/null
for i in 1 2 3 4 5 6 7 8 9 10; do sleep 1; curl -fsS '$HEALTH_URL' && { echo; echo \"Live on $ENV_NAME: \$(git log -1 --oneline)\"; set +e; exit 0; }; done
echo 'ERROR: the API is not healthy.'; pm2 logs '$PM2_NAME' --lines 40 --nostream; exit 1"
