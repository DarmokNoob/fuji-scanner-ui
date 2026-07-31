#!/bin/bash
# Deploy mini.html to the scanner Pi.
#
# Destination is where scanservjs serves statics from: express.static('client')
# resolves against the process working directory, which the systemd unit pins to
# /home/pi/scanservjs/app-server. No restart needed - static files are picked up
# per request.
set -euo pipefail

HOST="${SCANNER_HOST:-fuji-scanner}"
DEST="${SCANNER_DEST:-/home/pi/scanservjs/app-server/client}"

cd "$(dirname "$0")"

echo "deploying mini.html -> $HOST:$DEST/"
scp -o BatchMode=yes mini.html "$HOST:$DEST/mini.html"

echo "verifying over https…"
ssh -o BatchMode=yes "$HOST" \
  'curl -sk -o /dev/null -w "mini.html  status=%{http_code}  size=%{size_download}\n" https://127.0.0.1/mini.html'

echo "done — https://$HOST/mini.html"
