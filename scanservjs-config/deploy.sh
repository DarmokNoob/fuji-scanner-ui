#!/bin/bash
# Deploy scanservjs local config and the scanimage retry wrapper.
#
# config.local.js is upstream's supported override point, so none of this
# requires forking or re-applying patches on a version bump.
set -euo pipefail

HOST="${SCANNER_HOST:-fuji-scanner}"
CFG="${SCANSERVJS_CONFIG:-/home/pi/scanservjs/app-server/config}"

cd "$(dirname "$0")"

echo "installing scanimage-retry wrapper…"
scp -q -o BatchMode=yes scanimage-retry "$HOST:/tmp/scanimage-retry"
ssh -o BatchMode=yes "$HOST" '
  sudo -n install -m 755 -o root -g root /tmp/scanimage-retry /usr/local/bin/scanimage-retry
  rm -f /tmp/scanimage-retry
  ls -l /usr/local/bin/scanimage-retry
'

echo "installing config.local.js…"
scp -q -o BatchMode=yes config.local.js "$HOST:$CFG/config.local.js"

echo "restarting scanservjs…"
# Boot takes ~21s on a Pi Zero W (SANE enumeration). Poll for readiness rather
# than guessing a sleep.
ssh -o BatchMode=yes "$HOST" '
  sudo -n systemctl restart scanservjs
  for i in $(seq 1 60); do
    if curl -sf -o /dev/null http://127.0.0.1:8080/api/v1/context; then
      echo "  ready after ${i}s"; exit 0
    fi
    sleep 1
  done
  echo "  did not come up in 60s"; sudo -n journalctl -u scanservjs -n 20 --no-pager; exit 1
'

echo "verifying config took effect…"
ssh -o BatchMode=yes "$HOST" '
  curl -s http://127.0.0.1:8080/api/v1/context | python3 -c "
import json,sys
c = json.load(sys.stdin)
for d in c[\"diagnostics\"]:
    print(\"  \", \"OK \" if d[\"success\"] else \"BAD\", d[\"message\"])
print(\"   resolution default:\", c[\"devices\"][0][\"features\"][\"--resolution\"][\"default\"])
"
'
echo "done"
