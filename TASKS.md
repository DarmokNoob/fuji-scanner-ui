# Open tasks — picking this back up later

This Pi Zero W has 426MB RAM and no way to add more short of replacing the board. See
`REMOTE-OCR-PLAN.md` for the fuller reasoning behind the memory work below.

## Memory crash — RESOLVED 2026-08-02

The stock `PDF (JPG | ...)` pipelines' final step, ImageMagick's `convert @-`, requires
every page decompressed in memory simultaneously to merge them. This crashed the whole Pi
outright on a real 8-page 300dpi color scan (hard reboot required, not just a slowdown).

Fix: a new pipeline added via `config.local.js`'s `afterConfig()` (`config.pipelines.push()`,
the sanctioned extension point - no scanservjs fork) using `img2pdf` for the merge step
instead. `img2pdf` embeds already-compressed JPEG bytes directly into the PDF container
rather than decoding them, so memory use no longer scales with page count. Also set as the
actual default (not just an available option) via `afterDevices()`.

Verified twice with real hardware and real data, not just synthetic:
1. Manual shell reproduction of the exact 8 pages that caused the original crash: memory
   flat ~200-244MB, completed in ~14s, correct 8-page PDF (page count parsed from the
   output, not assumed from file size).
2. **Real physical button press**, end to end, no manual steps: scanbd → button daemon →
   scanservjs → img2pdf pipeline → SMB delivery. Peak memory 268MB (of 426MB total), swap
   grew only modestly (83MB→107MB) and settled back to 167MB used afterward - no runaway
   growth, no crash. Output confirmed: a real 8-page, 30MB PDF, correct page count.

Both `button-daemon/profiles/scan.json` (the button's own profile) and
`scanservjs-config/config.local.js`'s default now point at
`"PDF (JPG | @:pipeline.high-quality, low-memory)"`. `scanservjs-config/deploy.sh` installs
`img2pdf` automatically now, unconditionally (same treatment as the scanimage-retry
wrapper) - it's required by the default pipeline regardless of whether SMB is configured.
Local OCR remains selectable from the Settings pipeline dropdown, unchanged, for whoever
specifically wants a text layer and is fine trading the extra tesseract time for it.

## Still open / lower priority

- [ ] **img2pdf + ocrmypdf combo pipeline** - a variant that runs `ocrmypdf` (non-destructive
      text-layer overlay) on top of the img2pdf-assembled PDF, getting both a real
      searchable PDF *and* the low-memory merge step. Not built - worth a line here for
      later rather than scope-creeping into it now. Would need its own
      `config.pipelines.push()` entry, same pattern as the low-memory pipeline above.
- [ ] `mini.html`/`files.html`'s file viewers don't know how to preview a `.zip` yet -
      relevant only if a workflow ever produces one (the img2pdf fix means the button/phone
      paths now both produce a real PDF directly, so this is lower priority than before).
- [ ] The remote OCR/assembly watcher for off-Pi processing - see `REMOTE-OCR-PLAN.md`'s
      open questions (target host, watch mechanism, completion detection, idempotency).
      Nothing built yet; needs Colin to provision the LXC and grant SSH access first. Less
      urgent now that the local pipeline no longer crashes, but still relevant if OCR on
      every scan is ever wanted without the per-page tesseract cost on this hardware.
- [ ] Softer safety net for even larger batches than tested (8 pages verified; unknown
      exactly where a new ceiling sits with img2pdf, though it should scale far better since
      memory no longer holds decompressed pages). Consider a UI warning or auto-split only
      if a real batch is ever seen struggling - no evidence of need yet.
- [ ] mini.html already has "keep counting, poll for the file" behavior for a dropped
      request - unaffected by this fix, still worth keeping in mind for very long batches.

## Also still open (lower priority, unrelated to the RAM question)

- [ ] SMB delivery → Authentik-managed dedicated share (see the
      `project_smb_authentik` memory) - currently on the guest `pbs.thematrix.lan/public`
      test share.
- [ ] Device dedupe: the Epson WF-4830 still appears twice (`escl:` and `airscan:`) in the
      device picker - harmless, but `afterDevices()` could collapse it to one friendly
      entry.
