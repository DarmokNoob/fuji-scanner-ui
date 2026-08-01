#!/bin/bash
# Deploy scanservjs local config, the scanimage retry wrapper, and (if SMB
# details are set) SMB delivery.
#
# config.local.js is upstream's supported override point, so none of this
# requires forking or re-applying patches on a version bump.
#
# SMB is opt-in via environment variables so the placeholder values in
# config.local.js never get deployed by accident:
#
#   SMB_HOST=192.168.113.50 SMB_SHARE=Scans SMB_SUBDIR=Fuji ./deploy.sh
#
# The credentials file at /root/.smb-credentials is never touched here - see
# smb-credentials.example. Create it yourself once; this script only checks
# whether it exists.
set -euo pipefail

HOST="${SCANNER_HOST:-fuji-scanner}"
CFG="${SCANSERVJS_CONFIG:-/home/pi/scanservjs/app-server/config}"
SMB_HOST="${SMB_HOST:-}"
SMB_SHARE="${SMB_SHARE:-}"
SMB_SUBDIR="${SMB_SUBDIR:-}"

cd "$(dirname "$0")"

echo "installing scanimage-retry wrapper…"
scp -q -o BatchMode=yes scanimage-retry "$HOST:/tmp/scanimage-retry"
ssh -o BatchMode=yes "$HOST" '
  sudo -n install -m 755 -o root -g root /tmp/scanimage-retry /usr/local/bin/scanimage-retry
  rm -f /tmp/scanimage-retry
  ls -l /usr/local/bin/scanimage-retry
'

if [ -n "$SMB_HOST" ] && [ -n "$SMB_SHARE" ]; then
  echo "installing smbclient…"
  ssh -o BatchMode=yes "$HOST" '
    command -v smbclient >/dev/null || sudo -n apt-get install -y -qq smbclient
    smbclient --version
  '
  echo "checking for /root/.smb-credentials…"
  if ! ssh -o BatchMode=yes "$HOST" 'sudo -n test -f /root/.smb-credentials'; then
    echo "  MISSING. Scans will fail to upload (though they still succeed locally)"
    echo "  until you create it - see smb-credentials.example for the exact steps."
  else
    echo "  present"
  fi

  echo "templating SMB target into config.local.js: //$SMB_HOST/$SMB_SHARE${SMB_SUBDIR:+/$SMB_SUBDIR}"
  sed -e "s|__SMB_HOST__|$SMB_HOST|" \
      -e "s|__SMB_SHARE__|$SMB_SHARE|" \
      -e "s|__SMB_SUBDIR__|$SMB_SUBDIR|" \
      config.local.js > /tmp/config.local.js.rendered
else
  echo "SMB_HOST/SMB_SHARE not set - deploying config.local.js with SMB left as placeholders (afterScan will error harmlessly, scans are unaffected)"
  cp config.local.js /tmp/config.local.js.rendered
fi

echo "installing config.local.js…"
scp -q -o BatchMode=yes /tmp/config.local.js.rendered "$HOST:$CFG/config.local.js"
rm -f /tmp/config.local.js.rendered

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
