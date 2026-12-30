# Copied to scripts/deploy.config.sh, which is not in git. Holds addresses only, never secrets.
DEPLOY_SSH_HOST="hostinger-vps"
APP_USER="aniketpotdar"
BRANCH="main"
# The folder with Node 22.13 or later, when the server's own Node is older. Empty uses the server's own.
NODE_DIR="/home/aniketpotdar/.local/node24/bin"

# Each server has its own checkout, .env, database and port.
DEV_APP_DIR="/home/aniketpotdar/expense-tracker/dev"
DEV_PM2_NAME="expense-api-dev"
DEV_PORT="4004"

PROD_APP_DIR="/home/aniketpotdar/expense-tracker/prod"
PROD_PM2_NAME="expense-api-prod"
PROD_PORT="4003"
