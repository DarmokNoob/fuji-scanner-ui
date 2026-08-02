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

echo "installing scanbd trigger script…"
# NOT under $DEST (/home/pi/...): scanbd runs this script as user "saned"
# (global.user in scanbd.conf), and /home/pi is mode 0700 - saned can't even
# traverse into it, regardless of the script's own permissions. Found this
# empirically after hitting the identical class of bug with the SMB
# credentials file living under /root. /etc/scanbd/scripts is scanbd's own
# dedicated, world-readable location for exactly this reason.
scp -q -o BatchMode=yes scanbd-trigger.sh "$HOST:/tmp/scanbd-trigger.sh"
ssh -o BatchMode=yes "$HOST" '
  sudo -n mkdir -p /etc/scanbd/scripts
  sudo -n chmod 755 /etc/scanbd/scripts
  sudo -n install -m 755 -o root -g root /tmp/scanbd-trigger.sh /etc/scanbd/scripts/scanbd-trigger.sh
  rm -f /tmp/scanbd-trigger.sh
  ls -l /etc/scanbd/scripts/scanbd-trigger.sh
'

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
