# Remote OCR — design notes for later

Not built yet. Written up so the reasoning survives until there's time to build it.

## The problem, corrected

Originally framed as "OCR is slow, move it off the Pi." That's true but incomplete — a
second, separate memory problem exists that OCR only makes worse, not causes.

A real 8-page test batch, at 300dpi color through the OCR pipeline, took **12.5 minutes**
and coincided with a genuine crash (RAM down to ~25MB free with swap active, followed by an
unrelated hardware issue - the scanner was backfeeding power through USB, which masked
whether the Pi itself would have recovered cleanly). Digging into *why* it used so much
memory: the culprit is the **final PDF-assembly step**, not `tesseract`.

scanservjs's stock `"PDF (JPG | ...)"` pipeline ends with `convert @- scan-0000.pdf` -
[scan-controller.js](../scanservjs/app-server/src/scan-controller.js)'s `finish()` pipes
every converted page's filename into that single command. To combine N pages into one PDF,
ImageMagick has to hold all N of them **decompressed** in memory at once - a 300dpi color
page decompressed can be 25-35MB even from a modest JPG source. 8 pages could mean 200MB+ of
working set on a 426MB board. This scales with page count regardless of whether OCR is
involved at all - a genuinely "fat" stack (30-50 sheets, the actual goal) would hit this
even with OCR removed entirely.

So: offloading OCR alone doesn't fix it. Neither does more CPU (a Pi Zero 2 W has the same
512MB RAM as the Zero W - see the SBC section below). The thing that actually needs to
change is *where the multi-page merge happens*.

## The fix: don't merge pages on the Pi at all

Confirmed directly in scanservjs's own source
([scan-controller.js:97-104](../scanservjs/app-server/src/scan-controller.js#L97-L104)): if
a pipeline's last command produces **more than one output file**, scanservjs already zips
them together automatically, rather than requiring a single-file pipeline output. `Zip`'s
`.deflate()` just compresses files that already exist on disk - it never decodes an image
into memory, so it doesn't scale with page count the way ImageMagick's merge does.

The plain `"JPG | @:pipeline.high-quality"` pipeline
([config.js:131-136](../scanservjs/app-server/src/classes/config.js#L131-L136)) has no merge
step at all:

```
while read filename ; do convert -quality 92 $filename scan-$(date +%s.%N).jpg ; done
ls scan-*.*
```

Per-page conversion (already proven memory-modest, one image at a time), then just a
listing. For a multi-page batch, scanservjs's own zip logic bundles the results into
`archive.zip` automatically - no custom pipeline, no code change to this project's SMB
delivery at all, since `afterScan()` already uploads whatever file it's handed regardless of
extension.

**So the actual fix is one config value**: switch the button's default `pipeline` from
`"PDF (JPG | @:pipeline.high-quality)"` to plain `"JPG | @:pipeline.high-quality"`. Every
scan then produces either one JPG (single page) or one zip of per-page JPGs (a batch) - the
Pi's peak memory use becomes **constant**, not scaling with stack size, on the exact
hardware already in place. Not yet applied to `profiles/scan.json` - noting it here first
since it changes what a completed scan actually looks like (a zip instead of a ready-to-view
PDF) before touching the live default again.

## What this means for the remote side

The remote watcher (still to be built, target host still not chosen) now receives either a
lone JPG or a zip of per-page JPGs, not an already-assembled PDF. Its job becomes:

1. Unzip if it's an archive (a single page just needs no unzipping step).
2. Assemble the pages into one PDF - `ocrmypdf` can do this and the OCR pass in the same
   step (see below), or a plain `img2pdf`/`convert` merge if OCR isn't wanted for a given
   batch.
3. Deliver the result (and `.txt` sidecar) to wherever the final archive actually lives.

This is genuinely *more* work moved off the Pi than the original plan, not less - assembly
and OCR both happen remotely now, not just OCR.

## Tool choice: `ocrmypdf`, not raw `tesseract`

Resolves a question that came up while discussing the plan: does OCR output need to be kept
as a separate file from the raw scan, or can the two be unified?

`ocrmypdf` adds an **invisible text layer** aligned over a PDF's existing page images - it
does not re-render, recompress, or otherwise alter the visible content. This is different
from what scanservjs's own OCR pipeline does today, which hands rasterized JPGs to plain
`tesseract` and gets back a *new* PDF - a re-encode, not a pure overlay.

Practical effect: with `ocrmypdf`, there's no meaningful "raw vs. processed" split to
maintain. The OCR'd file **is** the archival copy - visually identical to the original scan,
now searchable. One file per document.

`ocrmypdf --sidecar output.txt` produces the plain-text sidecar (the format actually useful
for feeding an LLM later) in the same pass, no second tool needed.

## The other option considered: different SBC, same footprint, more RAM

Raised directly: is there hardware in the same physical form factor as a Pi Zero that ships
with more than 512MB RAM? Yes - boards like the Radxa Zero family exist in a similar tiny
footprint with RAM options well above what any Pi Zero (W, 2 W, or otherwise) offers.

Worth knowing about, but **not needed to solve this specific problem** - the pipeline fix
above already makes the Pi's memory use constant regardless of batch size, on hardware
already owned, for free. Switching SBC vendors is a materially bigger undertaking than a
config change: a different OS image, unverified compatibility with everything built this
session (SANE, `scanbd`, the ImageMagick policy fix, systemd units), and generally thinner
community support for scanner-specific quirks than Raspberry Pi OS has. Worth reaching for
if there's a reason to want more *local* headroom beyond just "stop running out of memory on
big batches" - not a prerequisite for that goal, since the zip-based pipeline already
resolves it.

## Open questions for when this gets built

- **Target host**: Colin is provisioning a dedicated LXC for this. Needs SSH access granted
  the same way `fuji-scanner` and `ClusterNode2` were, before any of this can be deployed or
  tested.
- **Watch mechanism**: poll the SMB share on an interval, or mount it and use inotify?
  Polling is simpler and matches the project's existing conventions (no new dependencies);
  inotify would need the share mounted locally via `cifs-utils` rather than accessed purely
  through `smbclient` calls.
- **Completion detection**: must not pick up a file mid-transfer while the Pi is still
  writing it over SMB. Options: watch for the file's mtime to stop changing for N seconds
  before touching it, or have the Pi's `afterScan()` write a `.done` marker after the SMB
  upload completes.
- **Idempotency**: if the watcher restarts mid-run, it must not re-process a file (zip or
  otherwise) it already handled. A processed-files marker or a rename-on-completion scheme
  would handle this.
- **Batch grouping**: with per-scan zips instead of one running stream, grouping is already
  solved by scanservjs's own behavior (one zip per scan job) - this is simpler than the
  earlier per-page-streaming idea would have been, which would have needed its own grouping
  heuristic.
- **Where output lands**: same share, or a distinct processed/ location - deferred; Colin
  flagged this as premature to decide before the host even exists.

## What's already true and won't need to change

- `config.local.js`'s `afterScan()` hook already fires for every scan regardless of which UI
  or trigger source started it, so nothing about the delivery mechanism needs touching for
  this, and it doesn't care what type of file it's handed.
- The 2-hour `config.timeout` raise already deployed covers the case where local Pi-side OCR
  is still occasionally selected by hand - the button daemon's own client request already
  waits indefinitely (`req.setTimeout(0)` in `daemon.js`), so the earlier "socket hang up"
  bug was entirely server-side and is already fixed independent of this plan.
