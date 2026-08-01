# fuji-scanner-ui

A single-file, dependency-free web UI for a Fujitsu ScanSnap S1500 running behind
[scanservjs](https://github.com/sbs20/scanservjs) on a Raspberry Pi Zero W.

No npm, no build step, no framework. One HTML file with inline CSS and JS that talks
directly to the scanservjs REST API. Open it, read it, change it.

## Why

The stock scanservjs UI works, but it's an 800 KB JS + 354 KB CSS Vue/Vuetify bundle on a
single-core ARMv6 board, and it hides useful detail — a 504 from the reverse proxy showed up
as an unexplained toast in the corner. This does less, shows more, and has nothing in its
supply chain.

It is deployed *alongside* the stock UI rather than replacing it, so the Vue app stays
available for preview and crop-region selection until this covers those.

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

## Button daemon

`button-daemon/` polls the scanner's SANE sensors and fires a configured scan when the
physical Scan button is pressed. It also serves a small JSON API so the UI can edit button
profiles. No dependencies — Node stdlib only.

```sh
cd button-daemon && ./deploy.sh
```

### Why it polls slowly — and why that was not obvious

The button sensor is a **latch, not a level**. It is set by a press and cleared by being
read. This is the single most important fact about the hardware, and getting it wrong cost
a wedged scanner and a reboot.

The misleading evidence came first. Fast polling showed `scan=yes` followed by `scan=no`
about 150 ms later, across nine presses (142–167 ms). That reads exactly like a 150 ms
pulse, and implies you must sample ≥10×/sec to catch one.

Sampling that fast was a disaster:

- ~32% of one ARMv6 core, since each read spawns `scanimage` at ~0.097 s
- the exclusive SANE device held ~10% of the time, so roughly 1 in 10 UI-initiated scans
  failed with `open of device failed: Invalid argument`
- and after sustained polling the fujitsu backend wedged completely — every open failed
  and `scanimage -L` stopped listing the scanner. Only a reboot cleared it.

Two later experiments overturned the pulse theory:

- Polling at **1/sec caught 4 presses out of 4**. A true 150 ms pulse would be caught ~10%
  of the time; 4/4 is a 1-in-10,000 coincidence.
- **Holding the button for 5 seconds produced one high sample, not five.**

So the `no` 150 ms later was never the pulse ending — it was the previous read consuming
the latch. The sensor is a mailbox. Polling slowly loses nothing.

The daemon now polls at a flat **1.5 s**, chosen for responsiveness rather than
reliability; it could be far slower. A 90-sample run at 1/sec caused no wedging at all,
against hours of flat-out polling that did.

This also removes the need for `scanbd` — no SANE reconfiguration, no `net:` backend, no
disruption to a working setup.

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
SMB_HOST=192.168.1.50 SMB_SHARE=Scans SMB_SUBDIR=Fuji ./deploy.sh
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
- No device selector — hardcodes `devices[0]`, fine while the S1500 is the only local
  scanner, but the Epson WF-4830 at `192.168.113.15` also appears over eSCL and AirScan
- No filters, brightness/contrast, or rename
