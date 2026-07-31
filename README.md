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

### Why the polling is adaptive

Two measurements pull in opposite directions:

- **The button reads high for only ~150 ms.** Measured across 9 presses: 142, 144, 144,
  147, 153, 154, 160, 165, 167 ms. The obvious 500 ms poll interval drops roughly two
  presses in three — it would have looked like flaky hardware.
- **Each sensor read costs ~0.097 s** because it spawns `scanimage`. Polling flat out
  measured **32% of one ARMv6 core**, on a board that also runs the scan server and
  ImageMagick.

So the daemon samples flat out only when a press is genuinely imminent — paper loaded
**and** the scanner awake — and at 1 s otherwise. Paper alone isn't sufficient: a stack
left in the ADF overnight would otherwise burn a third of the CPU indefinitely. Idle cost
measured at **7%**.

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

## Known gaps vs the stock UI

- No preview or crop-region selection (the expensive one)
- No device selector — hardcodes `devices[0]`, fine while the S1500 is the only local
  scanner, but the Epson WF-4830 at `192.168.113.15` also appears over eSCL and AirScan
- No filters, brightness/contrast, or rename
