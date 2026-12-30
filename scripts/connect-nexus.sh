#!/usr/bin/env bash
# Registers this app in Nexus, or updates it, so Nexus can read its users and the app gets its SDK key. Run it ON THE
# SERVER, as the user that owns both checkouts. The service token is made here and never shown.
#   NEXUS_DIR=/path/to/nexus-backend ./scripts/connect-nexus.sh
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
: "${NEXUS_DIR:?Set NEXUS_DIR to the nexus-backend folder on this server}"
[[ -f .env ]] || { echo "ERROR: .env is missing" >&2; exit 1; }
[[ -f "$NEXUS_DIR/scripts/connect-app-backend.js" ]] || { echo "ERROR: $NEXUS_DIR has no scripts/connect-app-backend.js" >&2; exit 1; }
value() { sed -n "s/^$1=//p" .env | tail -1 | tr -d '"'; }
put() { umask 077; { grep -v "^$1=" .env || true; echo "$1=$2"; } > .env.new; cat .env.new > .env; rm -f .env.new; }

TOKEN="$(value ADMIN_SERVICE_TOKEN)"
[[ -n "$TOKEN" ]] || { TOKEN="$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")"; put ADMIN_SERVICE_TOKEN "$TOKEN"; echo "Made a new service token."; }
PORT="$(value PORT)"
OUT="$(cd "$NEXUS_DIR" && APP_PACKAGE="${APP_PACKAGE:-com.codeimplants.expensemanager}" APP_NAME="${APP_NAME:-Expense Manager}" \
  BACKEND_URL="${BACKEND_URL:-http://127.0.0.1:${PORT:-4003}/admin/v1}" SERVICE_TOKEN="$TOKEN" node scripts/connect-app-backend.js)"
grep -v 'SDK API key' <<<"$OUT"
KEY="$(sed -n 's/^SDK API key: //p' <<<"$OUT")"
[[ -n "$KEY" ]] || { echo "ERROR: Nexus returned no SDK key" >&2; exit 1; }
put NEXUS_APP_API_KEY "$KEY"
echo "Saved the SDK key in .env. Restart the API to use it."
echo "In Nexus, open the app's Backend Integration and set: users path /users, deleted users path /users/deleted, delete path /users."
