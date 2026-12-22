#!/usr/bin/env bash
set -euo pipefail

# Deploy to VPS: upload this repo, then ask the server to build and release it.
# Usage: ./deploy.sh [path-to-ssh-private-key]
#   Or set SSH_PRIVATE_KEY (or DEPLOY_SSH_KEY) with the key path.
# Called by GitHub Action; key is typically passed as secret.

CONFIG_FILE="app.config"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

# The workflow verifies in a separate job, on another machine, and sets
# SKIP_VERIFY=1 here: verify.sh runs `npm ci`, and a dependency's install script
# could otherwise read the deploy secrets.
if [[ "${SKIP_VERIFY:-}" != "1" ]]; then
  echo "=== Verify before deploy ==="
  ./verify.sh
fi

if [[ ! -f "$CONFIG_FILE" ]]; then
  echo "ERROR: $CONFIG_FILE not found in $SCRIPT_DIR"
  exit 1
fi

# Remember any env-provided override before sourcing, since the file would
# otherwise clobber it.
VPS_HOST_OVERRIDE="${VPS_HOST:-}"

# shellcheck source=/dev/null
source "$CONFIG_FILE"

if [[ -z "${NAME:-}" ]]; then
  echo "ERROR: NAME not found in $CONFIG_FILE"
  exit 1
fi

# Target host comes from app.config so a project can be pointed at the dev box
# without editing this script; an env var wins, for one-off deploys.
VPS_HOST="root@${VPS_HOST_OVERRIDE:-${VPS_HOST:-vps3.marekventur.com}}"
echo "=== Target: $VPS_HOST ==="

# SSH key: first argument, or env SSH_PRIVATE_KEY, or DEPLOY_SSH_KEY
SSH_KEY="${1:-${SSH_PRIVATE_KEY:-${DEPLOY_SSH_KEY:-}}}"
if [[ -z "$SSH_KEY" ]]; then
  echo "ERROR: Pass SSH private key path as first argument or set SSH_PRIVATE_KEY / DEPLOY_SSH_KEY"
  exit 1
fi
if [[ ! -f "$SSH_KEY" ]]; then
  echo "ERROR: SSH key file not found: $SSH_KEY"
  exit 1
fi

SSH_OPTS=(-i "$SSH_KEY" -o IdentitiesOnly=yes)
# The server's host key is pinned in deploy_known_hosts, not trusted on first
# use: every CI runner is fresh, so accept-new would trust any server.
SSH_OPTS+=(-o StrictHostKeyChecking=yes -o "UserKnownHostsFile=${DEPLOY_KNOWN_HOSTS_FILE:-$SCRIPT_DIR/deploy_known_hosts}")
SSH_OPTS+=(-p "${DEPLOY_PORT:-22}")

# Only a key that the server limits to `app-deploy $NAME` (vps-setup, app-deploy/)
# may be used here. Ask first, and go on only if app-deploy itself answers, for
# this app: with an ordinary login the upload below would go to the real server.
reply="$(ssh "${SSH_OPTS[@]}" "$VPS_HOST" app-deploy-whoami)" || true
if [[ "$reply" != "app-deploy $NAME" ]]; then
  echo "ERROR: $VPS_HOST did not answer as app-deploy for $NAME, so nothing was uploaded."
  echo "       Use this app's own deploy key, not a normal login key."
  exit 1
fi

# The destination stands for this app's staging directory. It does not exist on
# any server, so even without the check above, rsync would only fail there.
# Never make it "/" or a real path: --delete would empty it.
echo "=== Uploading $NAME ==="
rsync -rlptz --delete \
  -e "ssh ${SSH_OPTS[*]}" \
  --exclude /node_modules \
  --exclude /.git \
  --exclude /data \
  --exclude ".env*" \
  --exclude "*.log" \
  --exclude /.github \
  --exclude /.claude \
  --exclude /apple \
  --exclude "*.p8" \
  --exclude "*.token" \
  . "$VPS_HOST:/app-deploy/$NAME/"

echo "=== Releasing $NAME ==="
ssh "${SSH_OPTS[@]}" "$VPS_HOST" release
echo "=== Deploy finished ==="
