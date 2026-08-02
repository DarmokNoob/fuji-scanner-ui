# Open tasks — picking this back up later

Two separate use cases, both currently blocked on the same root constraint: this Pi Zero W
has 426MB RAM and no way to add more short of replacing the board. See
`REMOTE-OCR-PLAN.md` for the full reasoning behind each item below.

## Use case 1 — physical button: scan → forward → process elsewhere

**Goal:** press the button, walk away, a stack of paper gets scanned and forwarded
somewhere for later assembly/OCR/organizing. Speed and reliability matter more than an
immediately-finished document.

- [ ] Switch `button-daemon/profiles/scan.json`'s `pipeline` from
      `"PDF (JPG | @:pipeline.high-quality)"` to `"JPG | @:pipeline.high-quality"`. Removes
      the memory-hungry `convert @-` merge step entirely; scanservjs's own existing
      multi-file handling zips per-page JPGs together automatically for a batch. Makes the
      Pi's memory use constant regardless of stack size. **Not yet applied** - a one-line
      config change, low risk, ready whenever.
- [ ] `mini.html`/`files.html`'s file viewers don't know how to preview a `.zip` yet - will
      just show as a plain download until either the remote worker exists to unpack it, or a
      minimal "list what's inside" viewer gets added.
- [ ] The actual remote OCR/assembly watcher itself - see `REMOTE-OCR-PLAN.md`'s open
      questions (target host, watch mechanism, completion detection, idempotency). Nothing
      built yet; needs Colin to provision the LXC and grant SSH access first.

## Use case 2 — phone/PC scanning: real, finished PDF on demand

**Goal:** scan a multi-page document from the phone/PC UI and get back an actual, usable
PDF - not a zip to unpack later. Some patience is fine; an outright failure isn't.

**The open risk, stated plainly:** with the current pipeline (ImageMagick's `convert @-`),
there is a real page-count ceiling above which this doesn't just get slow - it can fail
outright (OOM, or the kind of full system hang seen tonight), because assembly requires
holding every page decompressed in memory simultaneously. Tonight's crash (8 pages, 300dpi
color) was confounded by an unrelated USB power backfeed issue, so there's no clean number
for exactly where the ceiling sits - only that 8 pages at that resolution was already
close to or past it.

Two independent ideas to actually raise that ceiling, neither built or verified yet:

- [ ] **Lower default resolution/mode for phone-initiated scans specifically** (e.g.
      Lineart/Gray instead of Color, or 200dpi instead of 300 for non-photo documents).
      Cuts per-page memory substantially; likely the single easiest win, since most
      scanned documents don't need full color at high DPI. Doesn't require new tooling,
      just different defaults for this specific workflow vs. the button's.
- [ ] **Investigate `img2pdf` as a replacement for the final `convert @-` step**, specifically
      for the "phone wants a real PDF" pipeline. It wraps existing JPEG bytes into a PDF
      container without fully re-decompressing each page the way ImageMagick's general
      -purpose `convert` does - in principle much lighter on memory for exactly this job. **Not
      verified on this hardware** - needs a real test (is it packaged for Debian/armhf?
      what's its actual peak memory use assembling N pages here?) before trusting it.
      Would need its own custom pipeline entry via `config.local.js`'s `afterConfig()` /
      `config.pipelines` override (the same sanctioned extension point already used for
      everything else here) - not a scanservjs fork.
- [ ] If neither of the above raises the ceiling enough: a soft cap that auto-splits a very
      large batch into several smaller PDFs instead of one, or a UI warning that estimates
      safe stack size from the chosen resolution/mode before scanning. Fallback, not the
      first thing to try.
- [ ] mini.html already has "keep counting, poll for the file" behavior for a dropped
      request - worth confirming that still reads correctly as "be patient, it's working"
      rather than looking stuck, once real batch sizes are being tested against the real
      ceiling above.

## Also still open (lower priority, unrelated to the RAM question)

- [ ] SMB delivery → Authentik-managed dedicated share (see the
      `project_smb_authentik` memory) - currently on the guest `pbs.thematrix.lan/public`
      test share.
- [ ] Device dedupe: the Epson WF-4830 still appears twice (`escl:` and `airscan:`) in the
      device picker - harmless, but `afterDevices()` could collapse it to one friendly
      entry.
