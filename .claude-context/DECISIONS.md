# Architectural Decisions

Append-only log. Never delete or rewrite entries. If a decision is superseded, add a new
entry referencing the old one. The goal: answer "why did we do it this way" without
re-litigating the whole thing.

---

## [2026-07-31] Extend scanservjs through `config.local.js`; never fork or patch it

**Context:** Needed custom behavior (SMB delivery, resolution defaults, later a custom
pipeline) on top of scanservjs, a project that's actively maintained upstream.

**Options considered:** Fork and patch scanservjs's own source directly; extend via its
documented `config.local.js` override point.

**Decision:** Only ever touch scanservjs through `config.local.js`. The `../scanservjs`
clone is a fork in name only — kept for reference/tracking, with a README notice pointing
at this repo, and otherwise unmodified.

**Rationale:** `config.local.js` is upstream's own sanctioned extension point. Using it
means version upgrades never require re-applying patches.

**Consequences:** Every piece of custom logic (SMB, pipelines, device overrides) must fit
through the hooks `config.local.js` exposes (`afterConfig`, `afterDevices`, `afterScan`,
`config.pipelines`). Anything that genuinely can't fit there would force a real fork —
hasn't been needed yet.

---

## [2026-07-31] Build a separate, no-build vanilla-JS UI instead of extending the stock Vue UI

**Context:** scanservjs ships one browser UI: an ~800KB JS + 354KB CSS Vue/Vuetify bundle.
Heavy for a single-core ARMv6 board and for a "just scan on my phone real quick" use case.

**Options considered:** Extend/theme the stock Vue UI; replace it outright; build a
separate, additive lightweight UI.

**Decision:** Build `mini.html` + companion pages (`files.html`, `settings.html`,
`health.html`) as standalone, dependency-free HTML files that talk directly to scanservjs's
REST API. Keep the stock Vue UI installed and linked from the nav, not removed.

**Rationale:** The stock UI still does things this suite deliberately doesn't reimplement
(image preview, crop-region selection). No npm/build step means nothing in the UI's own
supply chain to audit beyond the files themselves, and no bundle weight on constrained
hardware.

**Consequences:** Each custom HTML page is standalone, not a shared module/framework — a
bug fixed in one (e.g. the PDF thumbnail regex bug) does not automatically apply to the
others and must be independently ported. This has already happened once (fixed in
`files.html`, then found and fixed again in `mini.html`).

---

## [2026-07-31 – 2026-08-01] Use `scanbd` for button detection instead of custom polling

**Context:** Needed to detect presses on the ScanSnap's physical Scan button. First attempt
polled `scanimage -A` directly on a fast interval, on the theory the button emits a short
pulse.

**Options considered:** Keep polling `scanimage` directly (tune the interval); use `scanbd`,
a purpose-built daemon that opens the device once via `libsane` and polls it internally.

**Decision:** Use `scanbd`. The button daemon (`daemon.js`) no longer polls the scanner at
all — its own poll loop is retired (`WATCH_BUTTON=0`, permanently, code kept but disabled).

**Rationale:** Fast polling burned ~32% of a core and eventually wedged the SANE backend
outright (`scanimage -L` stopped listing the scanner, required a reboot). Slowing the poll
rate to 1.5s avoided the fast-polling wedge but still wedged the scanner a *second* time
from sustained runtime — proof that repeatedly opening/closing the device via `scanimage`
at any interval is the wrong approach, not a tuning problem. `scanbd` avoids this by holding
the device open once.

**Consequences:** `scanbd` needed real integration work, not just install-and-go — it reads
its own separate `/etc/scanbd/dll.conf` (independent of `/etc/sane.d/`), which caused a
device-enumeration crash until found. Also, once `scanbd` owns the device, nothing else can
do a quick ad-hoc `scanimage` read without racing it (see the next entry, and the
2026-08-02 hardware-press decision below).

---

## [2026-08-01] Route the Fujitsu through scanbd's SANE net broker, not raw USB from both sides

**Context:** Once `scanbd` held the Fujitsu open for polling, scanservjs could no longer
open it directly for a real scan — confirmed by testing: a scan failed while `scanbd` ran
and succeeded the instant it stopped.

**Options considered:** Have scanbd release/reacquire the device around every scan somehow;
route local access through SANE's own network protocol (`net:localhost:...`) via `scanbm`,
scanbd's broker, per scanbd's documented design.

**Decision:** Wire `/etc/sane.d/saned.conf` and `net.conf` to allow `localhost`, and remove
the direct `fujitsu` entry from `/etc/sane.d/dll.conf` so scanservjs can never bypass the
broker. `escl`/`airscan` (the Epson) stay untouched — network-protocol devices have no
exclusive-device problem to solve.

**Rationale:** This is scanbd's own documented mechanism for coexistence, not a workaround.
Verified with 8 back-to-back scans through the resulting `net:localhost:fujitsu:...` id
while scanbd polled throughout — all 8 succeeded.

**Consequences:** The device id gained a `net:localhost:` prefix and moved position in the
device list (index 0 → 1, behind the Epson). Anything matching on device id had to switch
to substring matching (`id.includes('fujitsu')`) instead of prefix or list position — this
broke three places before being caught: the button daemon's default-device fallback,
`mini.html`'s device picker, and `config.local.js`'s 300dpi override.

---

## [2026-08-01] 300dpi default resolution, not the scanner's native 600dpi

**Context:** Needed a sane default scan resolution for both the button and the UI on this
specific hardware.

**Options considered:** Leave the scanner's native 600dpi default; override to something
lower.

**Decision:** Override to 300dpi via `afterDevices()` in `config.local.js`.

**Rationale:** Resolution dominates cost on this hardware — 4x the pixels means ~4x the CPU,
RAM, temp disk, and transfer. Measured on the Pi: `convert` on a 300dpi page takes 4.5s, so
a 50-sheet duplex stack at 600dpi would be roughly half an hour of ImageMagick alone. 300dpi
is plenty for documents (the primary use case), not photos.

**Consequences:** Anyone who genuinely needs 600dpi (e.g. a photo) has to override it by
hand each time — not the default for either the button or the UI.

---

## [2026-08-01] No OCR on the button's default profile; OCR stays a manual, selectable pipeline

**Context:** scanservjs supports an OCR pipeline (tesseract-based) that produces a
searchable PDF, at real CPU cost on this hardware.

**Options considered:** Make OCR the button's default; keep the button fast/no-OCR and
leave OCR as a manually-selected pipeline in the UI.

**Decision:** Button default is `PDF (JPG | ...)` with no OCR. OCR remains fully available,
just not automatic.

**Rationale:** A real 8-page OCR batch took 12.5 minutes on this hardware (~94s/page for
tesseract). The button's use case (press and walk away) favors speed; OCR is opt-in for
whoever specifically wants a searchable file and is fine trading time for it.

**Consequences:** Button-produced PDFs are not searchable by default. Nothing prevents
running OCR later against the same file through a different tool/pipeline if wanted (see
`REMOTE-OCR-PLAN.md`'s `ocrmypdf` discussion).

---

## [2026-08-01] SMB delivery via `smbclient` in `afterScan()`, designed to never reject

**Context:** Needed scans to land on network storage automatically, from any trigger source
(button or any UI), without duplicating delivery logic per-caller.

**Options considered:** Have each trigger path (button daemon, each UI) call SMB delivery
itself; hook it once into scanservjs's own `afterScan(fileInfo)` callback, which fires after
every completed scan regardless of source.

**Decision:** One `smbUpload()` function in `config.local.js`, wired into `afterScan()`.
Deliberately written to always `resolve()`, never `reject()`, even on failure.

**Rationale:** `afterScan` is awaited with no try/catch by scanservjs's own
`scan-controller.js`, so a rejected promise there would turn an already-successful scan into
a reported failure even though the file exists locally. A failed SMB transfer should be a
retry opportunity, not a lost scan — the local copy staying put is what makes that retry
possible.

**Consequences:** SMB failures are silent from the caller's perspective (logged server-side
only) — by design, not an oversight. Auth mode is chosen automatically: guest/anonymous if
no credentials file exists, authenticated the moment one is created, with no config change
needed either way.

---

## [2026-08-02] Disable ImageMagick's `@*` path-read policy system-wide

**Context:** Debian's ImageMagick 7 ships a default policy blocking `@filename`/`@-`
syntax (a post-ImageTragick mitigation). scanservjs's own stock non-OCR PDF/TIF pipelines
depend on exactly this mechanism to merge multi-page scans and failed outright under the
default policy.

**Options considered:** Leave the stock non-OCR pipelines broken; scope a policy override
per-process/per-user (attempted via `MAGICK_CONFIGURE_PATH`, confirmed to have no effect —
ImageMagick 7's policy resolution isn't overridable that way); disable the one policy line
system-wide.

**Decision:** Comment out only the `<policy domain="path" rights="none" pattern="@*"/>`
line in `/etc/ImageMagick-7/policy.xml`, timestamped backup taken first. Nothing else in the
policy file touched.

**Rationale:** Read scanservjs's actual `finish()` method directly: the file list passed to
`@-` is always built internally from an `fs.readdir()`-style listing of scanservjs's own
temp directory — never from request body, query params, or any client-supplied value. No
code path exists from "a client calls the API" to "attacker-controlled content in that file
list" in this codebase as it stands.

**Consequences:** This holds only as long as nothing *else* on the same host ever shells
out to ImageMagick with externally-influenced input. It's a single-purpose scanning
appliance today, so that holds — would need re-evaluating if the host's role ever expands.
This was executed by Colin directly over SSH (not by Claude Code), per the general policy
that security-relevant system edits need explicit human execution even after verbal
approval in conversation.

---

## [2026-08-02] Replace ImageMagick's `convert @-` merge with an img2pdf-based pipeline as the default

**Context:** The stock PDF pipeline's final merge step (`convert @-`) requires every page
decompressed in memory simultaneously. This crashed the whole Pi outright on a real 8-page
300dpi color scan (hard reboot required) — not a slowdown, an outage.

**Options considered:** Lower default resolution/mode further; switch the button's default
to a zip-of-JPGs pipeline with no merge step at all (documented in `REMOTE-OCR-PLAN.md`);
replace the merge step with `img2pdf`, which embeds already-compressed JPEG bytes directly
into a PDF container instead of decoding them.

**Decision:** Add a new pipeline via `config.pipelines.push()` in `afterConfig()` using
`img2pdf` for the final merge, and make it the actual default (not just an available
option) via `afterDevices()`. Both the button's profile and the UI default now point at it.

**Rationale:** Verified twice with real data: a manual replay of the exact pages that
crashed the Pi (flat ~200-244MB, 14s) and a real physical button press end to end (peak
268MB of 426MB, settled back to baseline, correct 8-page PDF). Keeps output as a real,
ready-to-view PDF (unlike the zip-based alternative), which matters for the phone/PC
scanning use case as much as the button.

**Consequences:** Local OCR (tesseract) is untouched and still selectable — it was never
the cause. No proven page-count ceiling exists yet for the new pipeline; only proof this
specific previously-crashing case is now fixed (see CONTEXT.md's Open Issues).

---

## [2026-08-02] Hardware button presses skip the pre-scan paper check entirely

**Context:** A pre-trigger paper check (`readSensors()`, a separate `scanimage -A` read)
was added earlier to avoid firing a scan on an empty ADF. Once scanbd began polling the
device continuously (every 500ms, per its own `timeout` setting) to detect button presses,
this check started racing scanbd for the same device on every real press — usually failing
fast (harmless), but sometimes blocking for several real seconds before timing out, adding
that delay before the scan itself even started. The same racy read was also the only thing
populating the Settings page's live sensor display, producing stale/contradictory status.

**Options considered:** Keep the pre-check for all triggers; keep it only for
non-hardware-triggered calls (manual UI test-fire).

**Decision:** Skip the pre-check entirely for hardware-triggered presses (`why` starting
with `hardware:`). Rely on the SANE exit-code-7 ("out of documents") handling already
present in `trigger()`, which already treats an empty ADF as a benign non-event rather than
an error. Manual UI test-fires keep the pre-check, since they aren't time-critical the same
way.

**Rationale:** The pre-check's only value was slightly faster feedback on an empty ADF —
not worth several seconds of added latency on every real press, especially once it started
failing most of the time anyway due to scanbd contention.

**Consequences:** An empty-ADF hardware press now always reaches the actual scan attempt
before failing safely, rather than being caught earlier by a dedicated check. This is
accepted as the better tradeoff given scanbd's continuous polling makes any competing device
read on this box inherently unreliable (see the `project-scanbd-device-contention` memory).
