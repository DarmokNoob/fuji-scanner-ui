#!/bin/bash
# Deploy scanservjs local config and the scanimage retry wrapper.
#
# config.local.js is upstream's supported override point, so none of this
# requires forking or re-applying patches on a version bump.
#
# config.local.js is a static file now - it has no placeholders to fill in.
# The actual SMB host/share/subdir live in a JSON file the settings page edits
# live via the button daemon's PUT /api/settings/smb, and config.local.js
# reads that file fresh on every scan. This script can optionally SEED that
# JSON on first deploy, without ever overwriting a value you've since changed
# in the browser:
#
#   SMB_HOST=192.0.2.50 SMB_SHARE=Scans SMB_SUBDIR=Fuji ./deploy.sh
#
# The credentials file at /home/pi/.smb-credentials is never touched here -
# see smb-credentials.example. Create it yourself once; this script only
# checks whether it exists.
set -euo pipefail

HOST="${SCANNER_HOST:-fuji-scanner}"
CFG="${SCANSERVJS_CONFIG:-/home/pi/scanservjs/app-server/config}"
SETTINGS_FILE="${SMB_SETTINGS_FILE:-/home/pi/scanner-buttons/settings/smb.json}"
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

echo "installing img2pdf (low-memory PDF assembly)…"
ssh -o BatchMode=yes "$HOST" '
  command -v img2pdf >/dev/null || sudo -n apt-get install -y -qq img2pdf
  img2pdf --version
'

echo "installing config.local.js…"
scp -q -o BatchMode=yes config.local.js "$HOST:$CFG/config.local.js"

if [ -n "$SMB_HOST" ] && [ -n "$SMB_SHARE" ]; then
  echo "installing smbclient…"
  ssh -o BatchMode=yes "$HOST" '
    command -v smbclient >/dev/null || sudo -n apt-get install -y -qq smbclient
    smbclient --version
  '

  echo "seeding SMB settings (only if $SETTINGS_FILE doesn't already exist)…"
  ssh -o BatchMode=yes "$HOST" "
    mkdir -p \"\$(dirname '$SETTINGS_FILE')\"
    if [ -f '$SETTINGS_FILE' ]; then
      echo '  already present - leaving whatever the Settings page last saved'
    else
      cat > '$SETTINGS_FILE' <<JSON
{
  \"host\": \"$SMB_HOST\",
  \"share\": \"$SMB_SHARE\",
  \"subdir\": \"$SMB_SUBDIR\"
}
JSON
      echo '  seeded //$SMB_HOST/$SMB_SHARE${SMB_SUBDIR:+/$SMB_SUBDIR}'
    fi
  "

  echo "checking for /home/pi/.smb-credentials…"
  if ssh -o BatchMode=yes "$HOST" 'test -f /home/pi/.smb-credentials'; then
    echo "  present"
  else
    echo "  MISSING. Scans will fall back to guest/anonymous access until you"
    echo "  create it - see smb-credentials.example for the exact steps."
  fi
else
  echo "SMB_HOST/SMB_SHARE not set - not touching $SETTINGS_FILE (edit via the Settings page instead)"
fi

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
fuji = next((d for d in c[\"devices\"] if \"fujitsu\" in d[\"id\"]), None)
print(\"   fujitsu resolution default:\", fuji[\"features\"][\"--resolution\"][\"default\"] if fuji else \"NOT FOUND\")
"
'
echo "done"
