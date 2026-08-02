# fuji-scanner-ui

A lightweight web UI, physical scan-button automation, and automatic SMB delivery for a
Fujitsu ScanSnap S1500 running behind [scanservjs](https://github.com/sbs20/scanservjs) on a
Raspberry Pi Zero W.

## Why this exists

The goal was a scanner appliance, not a scanner-plus-laptop workflow: load a stack of paper
into a ScanSnap sitting on a Pi Zero W, press the physical button, and have a duplex,
searchable-or-not, multi-page document land automatically on network storage — no browser,
no app, nothing to babysit. [scanservjs](https://github.com/sbs20/scanservjs) is the right
foundation for this (a solid, actively-maintained REST API in front of SANE), but it ships
one browser UI and no hardware-button support, and that UI is an 800 KB JS + 354 KB CSS
Vue/Vuetify bundle — heavy for a single-core ARMv6 board, and for a mobile-first "just
scan on my phone real quick" use case.

So this project adds, rather than replaces:

- **A single-file, no-build web UI** (`mini.html` + a small suite of companion pages) that
  talks directly to scanservjs's existing REST API. No npm, no framework, nothing in its
  supply chain to audit beyond what's in the files themselves.
- **Physical button support**, via [`scanbd`](https://github.com/wolfmanx/scanbd) — the
  actual hard part of this project. Getting a hardware button to reliably trigger a scan
  without breaking normal scanning, or wedging the scanner outright, took real debugging;
  see [Button daemon + scanbd](#button-daemon--scanbd) below for what that cost and why the
  obvious approaches (repeatedly polling the sensor directly) don't work.
- **Automatic delivery** (SMB today, more later) so a finished scan doesn't sit on a Pi
  that was never meant to store anything.

scanservjs itself is never modified — every piece of customization goes through its own
sanctioned extension point (`config.local.js`), so none of this needs re-patching on a
version upgrade. The stock Vue UI stays installed and linked from the nav menu, since it
still does things this suite doesn't (image preview, crop-region selection).

## Deploy

```sh
./deploy.sh
```

Copies `mini.html` into the directory scanservjs serves statics from. Nothing to restart —
`express.static` picks up new files immediately.

| | URL |
|---|---|
| this UI | `https://fuji-scanner/mini.html` |
| stock Vue UI | `https://fuji-scanner/` |
| Swagger API docs | `https://fuji-scanner/api-docs/` |

## Deployment target

Assumes an SSH host alias `fuji-scanner`. The destination
`/home/pi/scanservjs/app-server/client/` is not arbitrary: scanservjs calls
`express.static('client')`, which resolves against the **process working directory**, not
the module directory. The service runs with `WorkingDirectory=/home/pi/scanservjs/app-server`,
so `client/` must sit there. Move one without the other and everything 404s.

## Behaviour worth knowing

**A dropped request is not a dead scan.** `POST /api/v1/scan` is synchronous and held open
for the entire job — on a Pi Zero W a large OCR batch can run for tens of minutes, outliving
any proxy timeout. When the request dies the UI keeps counting, says the scanner is still
working, and polls `api/v1/files` until the new file appears. Only after 10 minutes does it
report failure.

**Files are viewed, not just downloaded.** The API serves files with
`Content-Disposition: attachment`, so a plain link always downloads. The viewer fetches to a
blob and renders from an object URL instead, which sidesteps the header without patching the
server. Images and PDFs display inline; TIFF says so honestly rather than showing a broken
frame, because no browser but Safari can render it.

**300 dpi is the default, not the scanner's 600.** Resolution dominates everything on this
hardware — 4× the pixels means 4× the CPU, RAM, temp disk and transfer. Measured on the Pi:
`convert` on a 300 dpi page takes 4.5 s, so a 50-sheet duplex stack at 600 dpi is roughly
half an hour of ImageMagick. 300 is plenty for documents.

## Button daemon + scanbd

Physical button detection is handled by **`scanbd`**, a purpose-built daemon that opens the
scanner once via `libsane` and polls it internally, rather than repeatedly spawning
`scanimage`. `button-daemon/` no longer does any polling itself — it's now purely an HTTP
API (profiles, settings, system health) plus a trigger endpoint that `scanbd` calls on a
real press. No dependencies in either piece — Node stdlib only, `scanbd` from Debian's
package repos.

```sh
cd button-daemon && ./deploy.sh
```

### Why not just poll it ourselves — two different failure modes

The first design polled `scanimage -A` directly, on the theory the button emits a ~150 ms
pulse (fast polling showed `scan=yes` then `scan=no` ~150 ms later across nine presses).
That theory was wrong: polling at 1/sec caught 4 presses out of 4 (a true 150 ms pulse
would be caught ~10% of the time), and holding the button for 5 seconds produced one high
sample, not five. **The sensor is a latch, not a level** — set by a press, cleared by
being read. The `no` 150 ms later was the previous read consuming the latch, not the pulse
ending.

That fixed the *first* wedge (fast polling burned ~32% of a core and eventually broke the
SANE backend outright). But even a conservative 1.5 s poll rate **wedged the scanner a
second time**, from sustained runtime rather than rate — proof that repeatedly
opening/closing the device via `scanimage` is the wrong approach at any interval, not just
a tuning problem.

### scanbd — three real bugs found getting it working, not just config

1. **`scanbd` crashed on its own device enumeration** the moment more than one SANE device
   was visible (the Fujitsu over USB, the Epson over eSCL and AirScan):
   `Can't open device escl:ScanSnap S1500:64333` — an obviously malformed hybrid string.
   Root cause: `scanbd` reads its **own separate** `/etc/scanbd/dll.conf`
   (`SANE_CONFIG_DIR=/etc/scanbd`), entirely independent of `/etc/sane.d/`. Every fix
   attempted against the system-wide SANE config had zero effect until this was found —
   commenting `escl`/`airscan` out of `/etc/scanbd/dll.conf` specifically fixed it, with no
   need to hide those scanners from the rest of the system.

2. **`scanbd` holding the device breaks direct scanning.** Once it owns the Fujitsu for
   polling, `scanservjs` can no longer open it directly — confirmed by testing a real scan,
   which failed while `scanbd` ran and succeeded the instant it stopped. This is documented
   `scanbd` behaviour, not a bug: local scans are expected to go through its broker,
   `scanbm`, over the SANE network protocol, so `scanbd` can suspend its own polling for the
   scan's duration. Wired per its own README: `/etc/sane.d/saned.conf` and `net.conf` get
   `localhost`, and the direct `fujitsu` entry is removed from `/etc/sane.d/dll.conf` so
   `scanservjs` can never bypass the broker and re-trigger the same contention. `escl` and
   `airscan` stay in that file untouched — network protocols have no exclusive-device
   problem to solve, only the USB device needed rerouting. Verified with 8 back-to-back
   scans through the resulting `net:localhost:fujitsu:ScanSnap S1500:64333` id while
   `scanbd` polled throughout — all 8 succeeded.

3. **The device id and its position in the list both changed** once routed through the
   broker — the Fujitsu dropped from index 0 to 1 (behind the Epson's `escl` entry), and
   its id gained a `net:localhost:` prefix. That broke every place that assumed a
   `fujitsu:` prefix or `devices[0]`: the button daemon's default-device fallback,
   `mini.html`'s device picker, and `config.local.js`'s 300 dpi override (which silently
   stopped matching — confirmed broken, resolution read back as the Epson's native 100
   instead of 300 until fixed). All three now match by substring
   (`id.includes('fujitsu')`) instead of prefix or position.

**Fully verified end to end, autonomously** — a real physical press, with nothing manually
triggered: `scanbd`'s own poll detected the sensor's 1→0 transition, fired
`/etc/scanbd/scripts/scanbd-trigger.sh` on its own, which called the button daemon, which
scanned through the broker, produced an OCR'd PDF, and delivered it over SMB — all while
`scanbd` kept polling normally throughout and resumed cleanly afterward.

`scanbd`'s script runs as user `saned` (`global.user` in `scanbd.conf`), and both `/root`
and `/home/pi` are mode `0700` — `saned` can't traverse into either regardless of file
permissions. The trigger script lives in `/etc/scanbd/scripts/`, `scanbd`'s own dedicated
world-readable location, for exactly this reason — the identical class of bug already found
once with the SMB credentials file.

### Paper guard

`requirePaper` is not redundant with the scanner's own behaviour. The button light does not
flash when pressed with an empty ADF, but the SANE `--scan` flag still latches — observed
three times with `page-loaded=no`. The firmware is stricter than the sensor, so without the
guard a no-paper press fires a scan that dies with `Document feeder out of documents`.

### Profiles

One JSON file per button in `profiles/`. Adding GPIO buttons later means adding files —
the daemon enumerates the directory and the UI lists whatever it finds.

```json
{
  "id": "scan",
  "enabled": true,
  "sensor": "--scan",
  "requirePaper": true,
  "debounceMs": 3000,
  "request": { "params": { "source": "ADF Duplex", "resolution": 300, ... } }
}
```

`deploy.sh` seeds missing profiles but never overwrites existing ones — they're user data
edited through the settings UI.

### API

| | |
|---|---|
| `GET /api/status` | live sensor values, trigger counts, last result |
| `GET /api/profiles` | all profiles |
| `PUT /api/profiles/:id` | save one |
| `POST /api/profiles/:id/test` | fire a trigger without touching the scanner |

The test endpoint exists because debugging a hardware trigger otherwise requires being in
the room.

Gating on paper is policy, not a hardware limit — the button fires regardless of ADF state
and even with the cover open. Scanning an empty ADF is pointless, so the gate stays.

## SMB delivery

`scanservjs-config/config.local.js` pushes every completed scan to an SMB share via
`smbclient`, wired into `afterScan(fileInfo)` — the hook scanservjs calls after any scan
finishes, from any UI or the button daemon, so delivery logic lives in one place.

```sh
cd scanservjs-config
SMB_HOST=192.0.2.50 SMB_SHARE=Scans SMB_SUBDIR=Fuji ./deploy.sh
```

Omit the env vars and it deploys with SMB left as placeholders — scans still work, delivery
just logs a harmless error each time.

**The password is never typed into this conversation.** Create
`/root/.smb-credentials` yourself, on the Pi, following `smb-credentials.example`. `deploy.sh`
only checks whether the file exists; it never writes to it.

`afterScan` is awaited with no try/catch by
[scan-controller.js:179](../scanservjs/app-server/src/scan-controller.js#L179), so a
rejected promise there would turn an already-successful scan into a reported failure even
though the file exists locally. `smbUpload()` in `config.local.js` is written to never
reject — a failed transfer logs and moves on. The local copy stays regardless, which is
what makes a retry possible later instead of a lost scan.

## Known gaps vs the stock UI

- No preview or crop-region selection (the expensive one)
- No filters or brightness/contrast (rename exists, on the Files page)
