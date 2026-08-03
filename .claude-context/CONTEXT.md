---
last_updated: 2026-08-02
session: Verified img2pdf memory-crash fix live; fixed button-press delay/status bugs and blank PDF thumbnails in both mini.html and files.html
---

# Project Context

A scanner appliance: a Fujitsu ScanSnap S1500 on a Raspberry Pi Zero W, running scanservjs,
with a custom lightweight UI, physical scan-button automation via `scanbd`, and automatic
SMB delivery. Goal is press-the-button-and-walk-away operation with no browser/app required
for the common case, while the stock scanservjs Vue UI stays available for preview/crop work
the custom UI doesn't do.

---

## Current State

| Component | Status | Notes |
|---|---|---|
| scanservjs backend | ✓ confirmed | Untouched fork, extended only via `config.local.js`. Running as `scanservjs.service`. |
| Stock Vue UI | ✓ confirmed | Still installed at `/`, linked from nav. PDF thumbnails blank there (upstream, unmodified — not investigated further, low priority). |
| `mini.html` (primary UI) | ✓ confirmed | Scan, file list, blob-based viewer. PDF thumbnails now fixed and verified. |
| `files.html` | ✓ confirmed | Same fix applied and verified. |
| `settings.html` | ✓ confirmed | Button profile editor + SMB config; on-demand sensor refresh working. |
| `health.html` | ✓ confirmed | Pi/system health dashboard. |
| Physical button (scanbd → daemon → scan) | ✓ confirmed | Verified live: real press, no manual steps, correct file produced, no stall. |
| Button daemon (`daemon.js`) | ✓ confirmed | HTTP API only; own polling permanently disabled in favor of scanbd. |
| Low-memory PDF pipeline (img2pdf) | ✓ confirmed | Default for both button and UI. Verified against the exact 8-page scan that used to crash the Pi: no crash, peak 268MB of 426MB, settled back to baseline. |
| SMB delivery | ✓ confirmed | Guest/anonymous to `pbs.thematrix.lan/public` — explicitly temporary, see Deferred. |
| Local OCR pipeline | ✓ confirmed | Selectable manually from Settings pipeline dropdown; not the button's default (too slow: ~94s/page tesseract on this hardware). |
| Remote OCR/assembly watcher | ⊘ deferred | Not built. See `REMOTE-OCR-PLAN.md`. |
| Device dedupe (Epson shows twice) | ⊘ deferred | Harmless, cosmetic. |

---

## Open Issues

### Issue: Stock Vue UI's PDF thumbnails — never actually confirmed, not just deprioritized
**Symptom:** Unclear. Earlier screenshots of the stock UI (served at `/`) appeared to show blank thumbnail boxes for PDFs, but this was never actually verified as a real bug — unlike the confirmed, fixed `isImg` regex bug in `mini.html`/`files.html`.
**Diagnosis:** N/A. Colin has never cared about this: the stock UI forces a full download to view any PDF (no inline viewer, unlike `mini.html`/`files.html`'s blob-based viewer), so he finds it "mostly unusable" for PDFs regardless of thumbnails. He only reaches for the stock UI's preview/crop-region feature, and only for flatbed scans — which is rare for this setup (the S1500 is ADF-only in normal use).
**Status:** Not a real issue to track — remove from future investigation entirely unless Colin's usage of the stock UI changes.

### Issue: No proven page-count ceiling for the new img2pdf pipeline
**Symptom:** N/A yet — no failure observed.
**Diagnosis:** The img2pdf pipeline is verified not to crash on the exact 8-page case that crashed the old ImageMagick-based one, and should scale far better since it doesn't hold decompressed pages in memory. But there's no proof of an upper bound — only proof this specific case is fixed.
**Status:** No action needed unless a real large batch is seen struggling. Don't assume unlimited headroom.

---

## Next Actions

1. If picking this project back up cold: nothing is currently broken or mid-fix. Check `TASKS.md` for the prioritized open-work list before starting anything new.
2. If a future session wants a searchable PDF without giving up the low-memory pipeline: build the `img2pdf` + `ocrmypdf` combo pipeline described in `TASKS.md` (not started).
3. If the remote OCR/assembly watcher becomes relevant again: needs Colin to provision the target LXC and grant SSH access first (see `REMOTE-OCR-PLAN.md`'s open questions — nothing else can proceed before that).

---

## Deferred

| Item | Reason deferred | Revisit when |
|---|---|---|
| SMB delivery → dedicated share + Authentik auth | Current guest share works fine for now; Authentik integration not yet ready on Colin's side | Colin says Authentik is ready, or the guest share becomes a real problem |
| Remote OCR/assembly watcher | Needs a target host Colin hasn't provisioned yet; local pipeline no longer crashes so urgency dropped | LXC provisioned + SSH access granted |
| img2pdf + ocrmypdf combo pipeline | Not asked for yet; noted so the idea isn't lost | Someone wants a searchable PDF from the low-memory pipeline specifically |
| Epson device dedupe (`escl:` + `airscan:` shown twice) | Cosmetic only, never blocked anything | Someone finds it actually confusing enough to bother |
| Stock Vue UI's PDF handling in general | Colin finds it "mostly unusable" for PDFs (forces a full download to view one) and only uses it for flatbed preview/crop, which is rare on this ADF-first setup | Colin's usage of the stock UI actually changes |
| Soft cap / auto-split for very large batches | No evidence of need — 8 pages verified fine, no failure seen above that | A real batch is seen struggling under the new pipeline |

---

## Key Facts

```
Hardware:            Raspberry Pi Zero W, 426MB RAM, single ARMv6 core
Scanner:             Fujitsu ScanSnap S1500 (epjitsu SANE backend), USB
Second device on box: Epson WF-4830 (escl + airscan, appears twice - cosmetic dedupe not done)
SSH alias:            fuji-scanner
Default scan config:  ADF Duplex, Color, 300dpi (not the scanner's native 600dpi - see DECISIONS.md)
Default pipeline:     "PDF (JPG | @:pipeline.high-quality, low-memory)" - img2pdf-based, both button and UI default
Button behavior:      requirePaper=true (policy, not hardware limit); debounce 3000ms; no OCR by default
SMB target (current): pbs.thematrix.lan/public, guest/anonymous access - temporary, see Deferred
Verified safe batch:  8 pages, 300dpi color, through the img2pdf pipeline - peak 268MB of 426MB, no crash
scanservjs version:   3.2.0
Fork relationship:    scanservjs fork is untouched except a README notice; this repo is the only place with real changes
```
