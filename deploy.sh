#!/bin/bash
# Deploy the static UI pages to the scanner Pi.
#
# Destination is where scanservjs serves statics from: express.static('client')
# resolves against the process working directory, which the systemd unit pins to
# /home/pi/scanservjs/app-server. No restart needed - static files are picked up
# per request.
set -euo pipefail

HOST="${SCANNER_HOST:-fuji-scanner}"
DEST="${SCANNER_DEST:-/home/pi/scanservjs/app-server/client}"

cd "$(dirname "$0")"

# files.html / health.html join this list once they exist.
CANDIDATES=(mini.html settings.html nav.js files.html health.html)
PRESENT=()
for f in "${CANDIDATES[@]}"; do
  [ -f "$f" ] && PRESENT+=("$f")
done

echo "deploying ${PRESENT[*]} -> $HOST:$DEST/"
scp -o BatchMode=yes "${PRESENT[@]}" "$HOST:$DEST/"

echo "verifying over https…"
for f in "${PRESENT[@]}"; do
  ssh -o BatchMode=yes "$HOST" \
    "curl -sk -o /dev/null -w '  $f  status=%{http_code}  size=%{size_download}\n' https://127.0.0.1/$f"
done

echo "done — https://$HOST/mini.html"
