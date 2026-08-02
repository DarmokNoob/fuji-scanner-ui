#!/bin/sh
# Run by scanbd when the ScanSnap's physical Scan button fires - see the
# "action scan" block in /etc/scanbd/scanbd.conf.
#
# Deliberately thin: all the real logic (profile lookup, paper/debounce
# gating, calling scanservjs) already lives in the button daemon, reached
# here the same way the Settings page's manual "Test fire" button does.
# scanbd's only job is reliable, low-cost detection - see button-daemon's
# README/daemon.js header for why that turned out to be much harder than it
# looked (our own scanimage-based polling wedged the scanner twice).
#
# Logs to /tmp, not the button-daemon's own directory: scanbd runs this
# script as user "saned" (global.user in scanbd.conf), which has no write
# access there - only /tmp is reliably writable regardless of user. The
# real record of what happened is the button daemon's own log
# (journalctl -u scanner-buttons), which now shows "hardware:scanbd" as the
# trigger source distinctly from a manual Settings-page test-fire.
LOG=/tmp/scanbd-trigger.log
echo "$(date -Iseconds) fired: device=$SCANBD_DEVICE action=$SCANBD_ACTION" >> "$LOG"

curl -s -m 10 -X POST "http://127.0.0.1:8081/api/profiles/scan/test?why=hardware:scanbd" \
  >> "$LOG" 2>&1
echo >> "$LOG"
