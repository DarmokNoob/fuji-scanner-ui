# fuji-scanner-ui — Claude Instructions

@../CLAUDE.md

Project-specific instructions for this repo. The global `CLAUDE.md` one level up
(`Repositories/CLAUDE.md`) is explicitly imported above — no need to attach it manually
or rely on parent directory discovery. Instructions here add to or override the global ones.

---

## What this repo is

A lightweight web UI, physical scan-button automation, and automatic SMB delivery built on
top of [scanservjs](https://github.com/sbs20/scanservjs), for a Fujitsu ScanSnap S1500
sitting on a Raspberry Pi Zero W (426MB RAM, single ARMv6 core). Goal: a scanner appliance —
press the physical button, walk away, a finished document lands on network storage. No
browser, no app required. scanservjs itself is never modified; everything here plugs into
its `config.local.js` extension point.

---

## Hard constraints

- **Never modify scanservjs itself.** All customization goes through
  `scanservjs-config/config.local.js` (the sanctioned extension point) so nothing here needs
  re-patching on a scanservjs version upgrade. `../scanservjs` is a separate clone/fork kept
  untouched except a README notice pointing at this repo.
- **Always verify fixes against the real Pi before calling them done** — synthetic/local
  tests have passed before while the real system still failed (a fix once crashed the Pi
  during a live test despite passing manual verification first). See
  `.claude-context/CONTEXT.md` and the `feedback-verify-with-real-hardware` memory.
- **Passwords/IPs/hostnames never go directly into committed files.** They live in
  gitignored files on the Pi itself, seeded from a committed `.example` template
  (`scanservjs-config/smb-credentials.example`) or a separate JSON settings file the daemon
  reads at runtime (`settings/smb.json`, edited via the Settings page, never committed).
- **Don't add a second thing that reads scanner sensors on a timer.** `scanbd` already
  polls the device continuously (500ms) once it owns button detection — anything else doing
  its own `scanimage` reads will race it. See the `project-scanbd-device-contention` memory.
- **Get explicit approval before editing system-level security policy** (e.g.
  `/etc/ImageMagick-7/policy.xml`) — this has already been done once (see DECISIONS.md) and
  the reasoning must hold for any future change, not just get repeated by default.

---

## Repo structure

```
fuji-scanner-ui/
├── CLAUDE.md                       ← this file
├── .claude-context/
│   ├── CONTEXT.md                  ← current state (read every session)
│   └── DECISIONS.md                ← architectural decision log
├── mini.html                       ← primary UI: scan + file list + viewer
├── files.html                      ← file manager (rename/delete/view)
├── settings.html                   ← button profile editor + SMB delivery config
├── health.html                     ← Pi/system health dashboard
├── nav.js                          ← shared slide-out nav, injected into every page
├── deploy.sh                       ← deploys the *.html/js pages to the Pi
├── button-daemon/
│   ├── daemon.js                   ← Node stdlib-only HTTP API: profiles, sensors, triggers, system health
│   ├── profiles/scan.json          ← the physical button's own scan profile (user-editable data, not overwritten by deploy)
│   ├── scanbd-trigger.sh           ← script scanbd runs on a real press; calls the daemon
│   ├── scanner-buttons.service     ← systemd unit for daemon.js
│   └── deploy.sh                   ← deploys the daemon + scanbd trigger script + systemd unit
├── scanservjs-config/
│   ├── config.local.js             ← scanservjs's extension point: SMB delivery, retry wrapper, low-memory pipeline, resolution default
│   ├── deploy.sh                   ← deploys config.local.js, installs img2pdf/scanimage-retry/smbclient as needed
│   ├── scanimage-retry             ← wrapper script that retries scanimage opens contended by the button daemon
│   ├── smb-credentials.example     ← template for /home/pi/.smb-credentials (real file gitignored, lives only on the Pi)
│   └── imagemagick-policy.md       ← writeup of the ImageMagick @* policy fix
├── README.md                       ← why this exists + architecture writeup (button daemon/scanbd section especially)
├── TASKS.md                        ← open work, actively maintained
└── REMOTE-OCR-PLAN.md              ← design notes for an off-Pi OCR/assembly watcher, not built yet
```

---

## Stack and tooling

```
Language:   Vanilla JS (no build step) for all *.html pages; Node.js (stdlib only, no deps) for button-daemon
Framework:  None by design - no npm, no bundler, nothing in the UI's own supply chain to audit
Test:       No automated test suite - verification is manual, against the real Pi (see Hard constraints)
Lint:       None configured
Build:      None - files are deployed as-is
Deploy:     ./deploy.sh (UI pages), button-daemon/deploy.sh (daemon), scanservjs-config/deploy.sh (scanservjs config)
            All three assume an SSH host alias `fuji-scanner`.
```

---

## Working context

- **Target hardware is genuinely memory-constrained**: 426MB RAM, single ARMv6 core. Changes
  that would be trivial on typical hardware (a bigger default resolution, an extra
  in-memory buffer, a second background poller) can crash the whole box here. This has
  actually happened, more than once — treat memory headroom as a real constraint, not a
  theoretical one.
- **scanbd owns physical button detection**; the button daemon (`daemon.js`) no longer
  polls anything itself — it's an HTTP API plus a trigger endpoint scanbd calls. Its own
  poll loop still exists in the code but is permanently disabled (`WATCH_BUTTON=0`) and
  should not be re-enabled without redesigning around scanbd's continuous device hold.
- **scanservjs and scanbd share the Fujitsu over a SANE net broker** (`net:localhost:...`),
  not raw USB access from both — this is why the device id has a `net:localhost:` prefix
  and why anything matching on device id must match by substring (`id.includes('fujitsu')`),
  never by prefix or list position.
- **Deploys are one-way pushes over SSH**, not a CI/CD pipeline — `deploy.sh` scripts scp
  files to the Pi and restart the relevant service. There's no staging environment; the Pi
  itself is the only real target.
- **The stock scanservjs Vue UI is still installed and linked from the nav** — it's not
  dead weight to remove, it covers preview/crop-region selection that the custom UI
  deliberately doesn't reimplement.

---

## Key file paths

```
SSH host alias:              fuji-scanner
scanservjs install root:     /home/pi/scanservjs/app-server
scanservjs static dir:       /home/pi/scanservjs/app-server/client   (deploy.sh target for *.html/nav.js)
scanservjs config dir:       /home/pi/scanservjs/app-server/config   (config.local.js lives here)
button daemon install root:  /home/pi/scanner-buttons
button daemon profiles:      /home/pi/scanner-buttons/profiles/*.json
SMB settings (non-secret):   /home/pi/scanner-buttons/settings/smb.json
SMB credentials (secret):    /home/pi/.smb-credentials                (gitignored, created by hand on the Pi)
scanbd's own SANE config:    /etc/scanbd/dll.conf                     (separate from /etc/sane.d/ - a real gotcha, see DECISIONS.md)
scanbd trigger script:       /etc/scanbd/scripts/scanbd-trigger.sh    (runs as user saned, not pi)
scanbd trigger log:          /tmp/scanbd-trigger.log
button daemon systemd unit:  scanner-buttons.service
scanservjs systemd unit:     scanservjs.service
```
