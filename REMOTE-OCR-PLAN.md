# Remote OCR — design notes for later

Not built yet. Written up so the reasoning survives until there's time to build it.

## The problem

The button's default profile runs scanservjs's built-in OCR pipeline
(`tesseract` over each page, assembled into one PDF) directly on the Pi. A real
8-page test batch took **12.5 minutes** — about 94s/page, driven by the Pi
Zero W's single 1GHz core plus severe memory pressure (426MB total RAM, down
to ~25MB free with swap active mid-run). A genuinely "fat" stack — 30-50
sheets, the actual goal — would take 45 minutes to well over an hour, likely
worse than linearly as swap pressure compounds.

## The goal

Colin's actual end use: fast, reliable archiving of paper into storage, later
organized or used for training by an LLM. Scanning speed matters far more than
getting a searchable PDF *immediately* — the OCR pass can happen later,
elsewhere, on hardware that isn't a Pi Zero W.

Also stated directly: **the Pi isn't meant to store anything** — it's a
scan-and-forward mechanism only. Everything should leave the Pi promptly
regardless of where OCR eventually happens.

## The shape of it

1. **Pi**: button's default profile scans fast, no OCR — plain PDF or
   TIF/JPG assembly only (the existing non-OCR pipelines already do this,
   ~4.5s/page measured earlier, no tesseract involved).
2. **Delivery**: unchanged. SMB push to the archive share happens exactly as
   it does today, immediately after each scan.
3. **New**: a small watcher service, on a dedicated LXC Colin will provision
   (not built yet, no target host chosen), watches the archive location for
   new arrivals and runs OCR there — decoupled entirely from the Pi, on
   hardware that can actually absorb the cost.
4. **Local OCR stays available**, just not the default. The Settings
   page's existing pipeline dropdown already lists both OCR and non-OCR
   pipeline choices (`device.settings.pipeline.options` from scanservjs) —
   changing the profile's default doesn't remove the option, it's one field.

## Tool choice: `ocrmypdf`, not raw `tesseract`

This resolves a question that came up while discussing the plan: does OCR
output need to be kept as a separate file from the raw scan, or can the two
be unified?

`ocrmypdf` adds an **invisible text layer** aligned over a PDF's existing page
images — it does not re-render, recompress, or otherwise alter the visible
content. This is different from what scanservjs's own OCR pipeline does today,
which hands rasterized JPGs to plain `tesseract` and gets back a *new* PDF —
a re-encode, not a pure overlay.

Practical effect: with `ocrmypdf`, there's no meaningful "raw vs. processed"
split to maintain. The OCR'd file **is** the archival copy — visually
identical to the original scan, now searchable. One file per document.

`ocrmypdf --sidecar output.txt` produces the plain-text sidecar (the format
actually useful for feeding an LLM later) in the same pass, no second tool
needed.

## Open questions for when this gets built

- **Target host**: Colin is provisioning a dedicated LXC for this. Needs SSH
  access granted the same way `fuji-scanner` and `ClusterNode2` were, before
  any of this can be deployed or tested.
- **Watch mechanism**: poll the SMB share on an interval, or mount it and use
  inotify? Polling is simpler and matches the project's existing conventions
  (no new dependencies); inotify would need the share mounted locally via
  `cifs-utils` rather than accessed purely through `smbclient` calls.
- **Completion detection**: must not pick up a file mid-transfer while the Pi
  is still writing it over SMB. Options: watch for the file's mtime to stop
  changing for N seconds before touching it, or have the Pi's `afterScan()`
  write a `.done` marker after the SMB upload completes.
- **Idempotency**: if the watcher restarts mid-run, it must not re-OCR (and
  potentially re-append text layers to) a file it already processed. A
  processed-files marker or a rename-on-completion scheme would handle this.
- **Where output lands**: same share, or a distinct processed/ location —
  deferred; Colin flagged this as premature to decide before the host even
  exists.

## What's already true and won't need to change

- `config.local.js`'s `afterScan()` hook already fires for every scan
  regardless of which UI or trigger source started it, so nothing about the
  delivery mechanism needs touching for this.
- The 2-hour `config.timeout` raise already deployed covers the case where
  local Pi-side OCR is still occasionally selected by hand — the button
  daemon's own client request already waits indefinitely (`req.setTimeout(0)`
  in `daemon.js`), so the earlier "socket hang up" bug was entirely
  server-side and is already fixed independent of this plan.
