#!/usr/bin/env bash
set -euo pipefail

# Deploy the server to vps3: verify, rsync to /var/www/<NAME>, run post_deploy.sh
# there. Same shape as default-app and Before the Board.
#
# Usage: ./deploy.sh [path-to-ssh-private-key]   (or SSH_PRIVATE_KEY env)
#
# .github/workflows/deploy.yml runs this on every push to main, with the
# SSH_PRIVATE_KEY Actions secret (a restricted key in root's authorized_keys).

cd "$(dirname "${BASH_SOURCE[0]}")"
./verify.sh

# shellcheck source=/dev/null
source app.config
[[ -n "${NAME:-}" ]] || { echo "ERROR: NAME not set in app.config"; exit 1; }

SSH_KEY="${1:-${SSH_PRIVATE_KEY:-}}"
[[ -n "$SSH_KEY" && -f "$SSH_KEY" ]] || { echo "ERROR: SSH key missing (arg 1 or SSH_PRIVATE_KEY)"; exit 1; }
SSH_OPTS=(-i "$SSH_KEY" -o StrictHostKeyChecking=accept-new)
DEST="root@$VPS_HOST:/var/www/$NAME"

echo "=== Deploying to $DEST ==="
# data/ (the live DB) and .env* live only on the server and must survive
# --delete. Key files (.p8, the GCS service-account JSON) belong in /etc/herald,
# outside this directory, so no rsync can touch them; *.p8 is excluded anyway as
# a second line of defence. apple/ is the iOS app, not the server.
# --chown: otherwise every file keeps the CI runner's uid (1001), which is no
# user on vps3 today but would be the next one created.
rsync -avz --delete --chown=root:root \
  -e "ssh ${SSH_OPTS[*]}" \
  --exclude node_modules \
  --exclude .git \
  --exclude .github \
  --exclude .claude \
  --exclude data \
  --exclude ".env*" \
  --exclude "*.p8" \
  --exclude "*.token" \
  --exclude "*.log" \
  --exclude mobile \
  --exclude apple \
  . "$DEST"

echo "=== Running post_deploy.sh ==="
ssh "${SSH_OPTS[@]}" "root@$VPS_HOST" "cd /var/www/$NAME && chmod +x post_deploy.sh && ./post_deploy.sh"
echo "=== Deploy finished ==="
