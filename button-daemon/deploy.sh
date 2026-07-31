#!/bin/bash
# Deploy the button daemon to the scanner Pi and (re)start it.
#
# Profiles are NOT overwritten once they exist - they are user data, edited
# through the settings UI. Only new profiles are seeded.
set -euo pipefail

HOST="${SCANNER_HOST:-fuji-scanner}"
DEST="${BUTTON_DEST:-/home/pi/scanner-buttons}"

cd "$(dirname "$0")"

echo "deploying button daemon -> $HOST:$DEST/"
ssh -o BatchMode=yes "$HOST" "mkdir -p '$DEST/profiles'"
scp -o BatchMode=yes daemon.js "$HOST:$DEST/daemon.js"

echo "seeding any missing profiles (existing ones left alone)…"
for f in profiles/*.json; do
  name=$(basename "$f")
  if ssh -o BatchMode=yes "$HOST" "test -f '$DEST/profiles/$name'"; then
    echo "  keep   $name (already present)"
  else
    scp -q -o BatchMode=yes "$f" "$HOST:$DEST/profiles/$name"
    echo "  seed   $name"
  fi
done

echo "installing systemd unit…"
scp -q -o BatchMode=yes scanner-buttons.service "$HOST:/tmp/scanner-buttons.service"
ssh -o BatchMode=yes "$HOST" '
  sudo -n mv /tmp/scanner-buttons.service /etc/systemd/system/scanner-buttons.service
  sudo -n systemctl daemon-reload
  sudo -n systemctl restart scanner-buttons
  sudo -n systemctl enable -q scanner-buttons
  systemctl is-active scanner-buttons
'

# Startup takes a few seconds on this hardware (SANE enumeration); poll for the
# port rather than guessing a sleep.
echo "waiting for the API…"
ssh -o BatchMode=yes "$HOST" '
  for i in $(seq 1 30); do
    if curl -sf -o /dev/null http://127.0.0.1:8081/api/status; then
      echo "up after ${i}s"; curl -s http://127.0.0.1:8081/api/status; exit 0
    fi
    sleep 1
  done
  echo "API did not come up in 30s"; sudo -n journalctl -u scanner-buttons -n 20 --no-pager; exit 1
'
echo
echo "done"
