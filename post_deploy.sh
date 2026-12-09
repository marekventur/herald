#!/usr/bin/env bash
set -euo pipefail

# Runs on the server from /var/www/<NAME>: install, (re)start under pm2, save.

cd "$(dirname "${BASH_SOURCE[0]}")"
# shellcheck source=/dev/null
source app.config
export NAME PORT
echo "=== Post-deploy: $NAME (port $PORT) ==="

npm ci --omit=dev
mkdir -p data

# The app runs as the system user `herald` (see ecosystem.config.cjs): code is
# root's and read-only to it; it owns data/ alone; it can read, not write, its
# env and key files. This repo creates the user, so no vps-setup deploy has to
# land first.
if [[ $EUID -eq 0 ]]; then
  id -u herald >/dev/null 2>&1 \
    || useradd --system --user-group --no-create-home --home-dir "$PWD/data" --shell /usr/sbin/nologin herald
  # -R: the existing app.db, -wal and -shm were created by root.
  chown -R herald:herald data
  chmod 700 data
  # .env* hold APNs and backup settings (the key files live in /etc/herald).
  for f in .env* ; do
    if [[ -f "$f" ]]; then chown root:herald "$f"; chmod 640 "$f"; fi
  done
  if [[ -d /etc/herald ]]; then
    chgrp -R herald /etc/herald
    find /etc/herald -type d -exec chmod 750 {} +
    find /etc/herald -type f -exec chmod 640 {} +
  fi
else
  for f in .env* ; do [[ -f "$f" ]] && chmod 600 "$f"; done
fi

# startOrReload re-reads ecosystem.config.cjs, so changes to its env block take
# effect on every deploy (`pm2 restart --update-env` would not re-read it).
npx pm2 startOrReload ecosystem.config.cjs --update-env

# A process first started as root should move to `herald` on reload (tested with
# pm2 5.4.3). If it didn't, delete and start it once, so it never stays root.
if [[ $EUID -eq 0 ]]; then
  pid=$(npx pm2 pid "$NAME" | tail -1)
  owner=$(ps -o user= -p "$pid" 2>/dev/null | tr -d ' ' || true)
  if [[ "$owner" != "herald" ]]; then
    echo "pm2 kept $NAME as '${owner:-?}'; restarting it as herald"
    npx pm2 delete "$NAME"
    npx pm2 start ecosystem.config.cjs
    pid=$(npx pm2 pid "$NAME" | tail -1)
    owner=$(ps -o user= -p "$pid" 2>/dev/null | tr -d ' ' || true)
  fi
  [[ "$owner" == "herald" ]] || { echo "ERROR: $NAME runs as '${owner:-?}', not herald"; exit 1; }
  echo "$NAME runs as herald (pid $pid)"
fi
npx pm2 save

# A crash-looping app still shows as online to pm2 for a moment: fail the
# deploy unless it actually answers. Any HTTP status counts (/healthz is 503
# while APNs refuses our key or the disk is nearly full, and neither is a
# reason to fail the deploy that might fix it).
command -v curl >/dev/null || { echo "ERROR: curl is needed for the health check"; exit 1; }
for i in $(seq 1 15); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/healthz" || true)
  if [[ "$code" =~ ^[1-5][0-9]{2}$ ]]; then echo "/healthz answered $code"; break; fi
  if [[ $i -eq 15 ]]; then echo "ERROR: $NAME is not answering on port $PORT"; npx pm2 logs "$NAME" --lines 30 --nostream || true; exit 1; fi
  sleep 2
done
echo "=== Done ==="
