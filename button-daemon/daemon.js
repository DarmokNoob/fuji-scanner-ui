#!/usr/bin/env node
/**
 * Scanner hardware button daemon.
 *
 * Watches the ScanSnap's Scan button and runs a configured scan when pressed.
 * Also serves a small JSON API so the web UI can read and edit button profiles.
 *
 * No dependencies. Node's stdlib only.
 *
 * ---------------------------------------------------------------------------
 * How often to poll: the whole design hinges on this
 * ---------------------------------------------------------------------------
 * The first version sampled flat out (~10/sec) on the theory that the button
 * emits a ~150ms pulse. That was wrong, and expensively so:
 *
 *  - It burned ~32% of one ARMv6 core.
 *  - It held the exclusive SANE device ~10% of the time, so roughly 1 in 10
 *    UI-initiated scans failed with "open of device failed: Invalid argument".
 *  - Worst, sustained `scanimage -A` eventually wedged the fujitsu backend
 *    outright - every open failed and `scanimage -L` stopped listing the
 *    scanner. Only a reboot cleared it.
 *
 * The 150ms figure was a misreading. Evidence:
 *
 *  - Fast polling showed `scan=yes` then `scan=no` ~150ms later, which looked
 *    like a short pulse.
 *  - But polling at 1/sec caught 4 presses out of 4. A true 150ms pulse would
 *    be caught ~10% of the time; 4/4 is a 1-in-10,000 coincidence.
 *  - Holding the button for 5s produced ONE high sample, not five.
 *
 * The consistent explanation: the flag LATCHES when pressed and is cleared by
 * being read. The `no` 150ms later was not the pulse ending - it was the
 * previous read consuming it.
 *
 * So the sensor is a mailbox, not a level. Polling slowly loses nothing, and a
 * press is picked up on the next poll whenever that falls. 1.5s is chosen for
 * responsiveness, not reliability; it could be far slower.
 *
 * A 90-sample run at 1/sec caused no wedging, versus hours of flat-out polling
 * that did. Slow polling is both sufficient and much gentler.
 *
 * ---------------------------------------------------------------------------
 * Why the poll loop is opt-in (WATCH_BUTTON=1), separate from the HTTP server
 * ---------------------------------------------------------------------------
 * Even the gentle 1.5s rate above eventually wedged the SANE backend a second
 * time, from a different cause than the first wedge - sustained polling over
 * hours, not a fast rate. That needs a real redesign (most likely scanbd,
 * which holds the device open once via libsane instead of repeatedly opening
 * and closing it) before this loop should run unattended again.
 *
 * The HTTP server itself never touches the scanner on its own - it only spawns
 * scanimage when something asks it to (the test-fire endpoint, which calls
 * scanservjs's own /api/v1/scan - a single attempt, not a loop). So the server
 * can run safely with the poll loop off, which is the default. This keeps the
 * profile editor, status endpoint and system-health endpoint working while
 * button detection stays disabled.
 */

'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const CONFIG = {
  port: Number(process.env.BUTTON_PORT || 8081),
  host: process.env.BUTTON_HOST || '127.0.0.1',
  scanservjs: process.env.SCANSERVJS_URL || 'http://127.0.0.1:8080',
  scanimage: process.env.SCANIMAGE || '/usr/bin/scanimage',
  profileDir: process.env.PROFILE_DIR || path.join(__dirname, 'profiles'),

  // Off by default - see header. Set WATCH_BUTTON=1 only once the polling
  // design has actually been reworked; until then this daemon is HTTP-API-only.
  watchButton: process.env.WATCH_BUTTON === '1',

  // Single rate - the latch means fast polling buys nothing. See header.
  pollMs: 1500,
  busyPollMs: 5000,   // sensor read failed, assume a scan holds the device
  debounceMs: 3000,
  readTimeoutMs: 8000
};

const log = (...a) => console.log(new Date().toISOString(), ...a);
const warn = (...a) => console.warn(new Date().toISOString(), 'WARN', ...a);

/* ---------------------------------------------------------------- state */

const state = {
  sensors: {},
  sensorsCheckedAt: null,
  lastPress: 0,
  lastTrigger: null,
  scanning: false,
  deviceBusy: false,
  presses: 0,
  triggers: 0,
  errors: 0,
  startedAt: Date.now()
};

/* -------------------------------------------------------------- profiles */

function ensureProfileDir() {
  fs.mkdirSync(CONFIG.profileDir, { recursive: true });
}

function listProfiles() {
  ensureProfileDir();
  return fs.readdirSync(CONFIG.profileDir)
    .filter(f => f.endsWith('.json'))
    .map(f => {
      try {
        const p = JSON.parse(fs.readFileSync(path.join(CONFIG.profileDir, f), 'utf8'));
        p.id = p.id || path.basename(f, '.json');
        return p;
      } catch (e) {
        warn(`bad profile ${f}: ${e.message}`);
        return null;
      }
    })
    .filter(Boolean);
}

// Profile ids become filenames - never let one escape the directory.
function safeId(id) {
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(id) || id.includes('..')) {
    throw new Error('invalid profile id');
  }
  return id;
}

function readProfile(id) {
  const f = path.join(CONFIG.profileDir, safeId(id) + '.json');
  if (!fs.existsSync(f)) { return null; }
  const p = JSON.parse(fs.readFileSync(f, 'utf8'));
  p.id = p.id || id;
  return p;
}

function writeProfile(id, profile) {
  ensureProfileDir();
  const f = path.join(CONFIG.profileDir, safeId(id) + '.json');
  profile.id = id;
  // Write-then-rename so a crash mid-write can't leave a truncated profile.
  const tmp = f + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(profile, null, 2) + '\n');
  fs.renameSync(tmp, f);
  return profile;
}

/* ----------------------------------------------------------- app settings */

// Non-secret settings editable from the browser (Save button -> PUT here ->
// config.local.js reads the same file at scan time). The SMB password never
// goes through this: it lives only in CONFIG.smbCredentialsFile, created by
// hand over SSH, and this API only ever reports whether that file exists.
const SETTINGS_FILE = process.env.SETTINGS_FILE ||
  path.join(path.dirname(CONFIG.profileDir), 'settings', 'smb.json');

const SETTINGS_DEFAULTS = { host: '', share: '', subdir: '' };

function readSettings() {
  try {
    return Object.assign({}, SETTINGS_DEFAULTS, JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')));
  } catch {
    return Object.assign({}, SETTINGS_DEFAULTS);
  }
}

function writeSettings(patch) {
  fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
  const merged = Object.assign(readSettings(), patch);
  const tmp = SETTINGS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(merged, null, 2) + '\n');
  fs.renameSync(tmp, SETTINGS_FILE);
  return merged;
}

// /home/pi/.smb-credentials, NOT /root - both scanservjs and this daemon run
// as user pi (systemd units set User=pi), and /root is mode 0700, so pi
// cannot even stat a file inside it. fs.existsSync() swallows permission
// errors the same way as "not found", so a credentials file placed under
// /root would silently and permanently look absent to this code, even if it
// existed and was created correctly. There's no real security loss moving it:
// root ownership was never actually protecting it from the one process that
// reads it, which runs as pi either way.
const SMB_CREDENTIALS_FILE = process.env.SMB_CREDENTIALS_FILE || '/home/pi/.smb-credentials';

/* --------------------------------------------------------------- sensors */

const SENSOR_RE = /^\s+--([a-z0-9-]+)\[=\(yes\|no\)\]\s+\[(yes|no)\]/;

/**
 * Is anything else already talking to the scanner?
 *
 * SANE devices are exclusive-access, so a sensor read and a scan cannot
 * overlap - whichever loses gets "open of device failed: Invalid argument".
 * Reading /proc directly rather than shelling out to pgrep keeps this cheap
 * enough to run before every poll.
 *
 * This only catches scans already in flight. It cannot close the race where
 * scanservjs spawns scanimage *during* one of our 0.097s reads; that is what
 * the retry wrapper on config.scanimage is for.
 */
function scanimageRunning() {
  let pids;
  try { pids = fs.readdirSync('/proc'); } catch { return false; }
  for (const pid of pids) {
    if (!/^\d+$/.test(pid)) { continue; }
    try {
      if (fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim() !== 'scanimage') { continue; }
      // Ignore sensor reads. `-A` only ever means our own poll - a real scan
      // never passes it. Without this the daemon deadlocks against one of its
      // own orphaned reads: the orphan holds the device, this guard sees it,
      // and the daemon backs off forever. That happened, and cost a reboot.
      const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
      if (argv.includes('-A')) { continue; }
      return true;
    } catch { /* process exited between readdir and read */ }
  }
  return false;
}

/**
 * Kill any orphaned sensor read left behind by a timeout.
 *
 * execFile's timeout sends SIGTERM, which scanimage ignores when it is stuck
 * in a USB wait. The orphan then keeps the exclusive device forever. Only
 * `-A` processes are eligible, so this can never kill a real scan.
 */
function reapStaleSensorReads() {
  let pids;
  try { pids = fs.readdirSync('/proc'); } catch { return; }
  for (const pid of pids) {
    if (!/^\d+$/.test(pid)) { continue; }
    try {
      if (fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim() !== 'scanimage') { continue; }
      const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
      if (!argv.includes('-A')) { continue; }
      warn(`reaping stale sensor read pid ${pid}`);
      try { process.kill(Number(pid), 'SIGKILL'); } catch { /* already gone */ }
    } catch { /* process exited */ }
  }
}

function readSensors(deviceId) {
  return new Promise((resolve, reject) => {
    // SIGKILL, not the default SIGTERM: scanimage ignores SIGTERM when stuck
    // in a USB wait, and a survivor keeps the exclusive device indefinitely.
    execFile(CONFIG.scanimage, ['-d', deviceId, '-A'],
      { timeout: CONFIG.readTimeoutMs, killSignal: 'SIGKILL' },
      (err, stdout) => {
        // A failure here usually means scanimage holds the device for a scan -
        // SANE devices are exclusive access. Treat it as "busy", not "broken".
        if (err) { return reject(err); }
        const out = {};
        for (const line of stdout.split('\n')) {
          const m = line.match(SENSOR_RE);
          if (m) { out[m[1]] = m[2] === 'yes'; }
        }
        resolve(out);
      });
  });
}

/* -------------------------------------------------------------- scanservjs */

function apiRequest(method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, CONFIG.scanservjs);
    const payload = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request({
      method,
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      headers: payload
        ? { 'Content-Type': 'application/json', 'Content-Length': payload.length }
        : {}
    }, res => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => {
        if (res.statusCode >= 400) {
          return reject(new Error(`${res.statusCode} ${data.slice(0, 200)}`));
        }
        try { resolve(data ? JSON.parse(data) : {}); }
        catch { resolve(data); }
      });
    });
    // A scan can run for many minutes; never time out the trigger request.
    req.setTimeout(0);
    req.on('error', reject);
    if (payload) { req.write(payload); }
    req.end();
  });
}

async function resolveDevice(profile) {
  if (profile.deviceId) { return profile.deviceId; }
  const ctx = await apiRequest('GET', '/api/v1/context');
  if (!ctx.devices || !ctx.devices.length) { throw new Error('no scanner in context'); }

  // devices[0] is not a stable default: enumeration order depends on which
  // SANE backends happen to answer first, and changed under us the moment
  // the Fujitsu started being routed through the net backend (net:localhost:
  // fujitsu:...) for scanbd - it dropped from index 0 to index 1 behind the
  // Epson's escl entry. A profile with no deviceId is meant for whichever
  // local button-capable scanner this box has, so prefer a fujitsu match by
  // substring over blind positional indexing.
  const fuji = ctx.devices.find(d => d.id.includes('fujitsu'));
  return (fuji || ctx.devices[0]).id;
}

async function trigger(profile, why) {
  // Counts every real hardware press this daemon was told about, including
  // ones rejected below (already scanning) - this is now the only meaningful
  // "presses seen" signal. It used to be incremented inside pollLoop() as it
  // read the latch directly, but that loop is permanently retired in favour
  // of scanbd (see this file's header) and was never touched again, so the
  // counter silently stayed at 0 forever regardless of how many real presses
  // came through scanbd. Manual UI test-fires (why: 'api:test') deliberately
  // don't count - they aren't a physical press.
  if (why.startsWith('hardware:')) { state.presses++; }

  if (state.scanning) {
    warn(`trigger ignored (${why}): a scan is already running`);
    return;
  }
  state.scanning = true;
  const started = Date.now();
  log(`trigger: ${profile.id} (${why})`);

  try {
    const deviceId = await resolveDevice(profile);
    const request = JSON.parse(JSON.stringify(profile.request || {}));
    request.params = Object.assign({}, request.params, { deviceId, isPreview: false });
    request.index = 1;

    const result = await apiRequest('POST', '/api/v1/scan', request);
    const ms = Date.now() - started;
    state.triggers++;
    state.lastTrigger = { profile: profile.id, why, ok: true, ms, at: Date.now() };
    log(`scan complete in ${(ms / 1000).toFixed(1)}s`);
    return result;
  } catch (e) {
    const ms = Date.now() - started;

    // Exit 7 is SANE_STATUS_NO_DOCS - the feeder had nothing to grab. That is a
    // benign non-event, not a fault: you pressed the button, there was nothing
    // to scan, nothing happened. Counting it as an error makes a healthy system
    // look broken.
    //
    // It can still reach here despite requirePaper, because the hopper sensor
    // and the feed path disagree: page-loaded reads true for a sheet resting in
    // the hopper that is not seated well enough to feed. Observed once in
    // testing. The guard remains worth having - it catches the genuinely empty
    // case - but it cannot be the only line of defence.
    const noDocs = /exited with code: 7|out of documents/i.test(e.message);
    if (noDocs) {
      state.lastTrigger = { profile: profile.id, why, ok: true, noDocs: true, ms, at: Date.now() };
      log(`nothing to scan - ADF empty or sheet not seated (${(ms / 1000).toFixed(1)}s)`);
    } else {
      state.errors++;
      state.lastTrigger = { profile: profile.id, why, ok: false, ms, at: Date.now(), error: e.message };
      warn(`scan failed after ${(ms / 1000).toFixed(1)}s: ${e.message}`);
    }
  } finally {
    state.scanning = false;
  }
}

/* ------------------------------------------------------------ poll loop */

async function pollLoop() {
  let device = null;
  let prev = {};

  // Resolve the device once at startup, retrying until the scan server is up.
  while (!device) {
    try {
      device = await resolveDevice({});
      log(`watching device ${device}`);
    } catch (e) {
      warn(`waiting for scanservjs: ${e.message}`);
      await sleep(5000);
    }
  }

  // Discard any latched press from before we started.
  //
  // The scanner records a press whether or not paper is loaded (observed three
  // times with page-loaded=no) and holds it until something reads it. So a
  // press made while this daemon was stopped survives indefinitely, and would
  // otherwise fire the moment we start - scanning a document the user never
  // asked to scan, possibly hours later. One priming read clears it.
  try {
    const stale = await readSensors(device);
    const pressed = Object.entries(stale)
      .filter(([k, v]) => v === true && ['scan', 'email'].includes(k))
      .map(([k]) => k);
    if (pressed.length) {
      log(`discarded stale latched press: ${pressed.join(', ')}`);
    }
  } catch {
    warn('could not prime sensors at startup; a stale press may fire on first poll');
  }

  for (;;) {
    // Never touch the device while a scan is in flight. Polling during our own
    // trigger is what broke the first end-to-end test: trigger() set
    // state.scanning, but this loop ignored it and kept opening the device
    // every poll, colliding with the scan it had just started.
    if (state.scanning || scanimageRunning()) {
      state.deviceBusy = true;
      await sleep(CONFIG.busyPollMs);
      continue;
    }

    let sensors;
    try {
      sensors = await readSensors(device);
      state.deviceBusy = false;
    } catch {
      // Usually a scan holding the device. Reap anything our own timeout left
      // behind, or the orphan keeps the device and we never recover.
      state.deviceBusy = true;
      reapStaleSensorReads();
      await sleep(CONFIG.busyPollMs);
      continue;
    }

    state.sensors = sensors;

    for (const profile of listProfiles()) {
      if (profile.enabled === false) { continue; }
      const key = (profile.sensor || 'scan').replace(/^--/, '');

      // No edge detection needed. The flag latches until read, and this read
      // consumed it, so a `true` here IS exactly one press - never a level we
      // might count twice. That also means a held button fires once, which is
      // what the 5-second hold test showed: one high sample, not five.
      //
      // Note the latch also survives gaps in polling, which surprises people:
      // press the button while the daemon is in its busy back-off, and the
      // press fires on the next poll instead - potentially seconds later and
      // after the ADF state has changed. Observed exactly this in testing: a
      // press with no paper loaded fired only once paper was put back.
      if (sensors[key] !== true) { continue; }

      state.presses++;
      const since = Date.now() - state.lastPress;
      if (since < (profile.debounceMs || CONFIG.debounceMs)) {
        log(`press on "${key}" ignored (debounce, ${since}ms)`);
        continue;
      }
      state.lastPress = Date.now();

      if (profile.requirePaper !== false && sensors['page-loaded'] !== true) {
        log(`press on "${key}" ignored: ADF empty`);
        continue;
      }
      if (sensors['cover-open'] === true) {
        log(`press on "${key}" ignored: cover open`);
        continue;
      }
      trigger(profile, `button:${key}`);
    }

    await sleep(CONFIG.pollMs);
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------------------------------------------------------- system health */

function diskFree() {
  return new Promise((resolve) => {
    execFile('df', ['-Pk', '/'], { timeout: 5000 }, (err, stdout) => {
      if (err) { return resolve(null); }
      const line = stdout.trim().split('\n')[1];
      if (!line) { return resolve(null); }
      const cols = line.trim().split(/\s+/);
      resolve({
        totalMB: Math.round(Number(cols[1]) / 1024),
        usedMB: Math.round(Number(cols[2]) / 1024),
        freeMB: Math.round(Number(cols[3]) / 1024),
        usedPercent: Number(cols[4].replace('%', ''))
      });
    });
  });
}

function cpuTempC() {
  // Standard Raspberry Pi thermal sysfs path. Not present on non-Pi hardware,
  // hence the try/catch - a missing file just means no reading, not an error.
  try {
    const raw = fs.readFileSync('/sys/class/thermal/thermal_zone0/temp', 'utf8');
    return Math.round(Number(raw.trim()) / 100) / 10;
  } catch {
    return null;
  }
}

function scanbdActive() {
  return new Promise((resolve) => {
    execFile('systemctl', ['is-active', 'scanbd'], { timeout: 3000 }, (err, stdout) => {
      resolve(!err && stdout.trim() === 'active');
    });
  });
}

async function systemHealth() {
  const disk = await diskFree();
  return {
    loadavg: os.loadavg(),
    cpuCount: os.cpus().length,
    memTotalMB: Math.round(os.totalmem() / 1048576),
    memFreeMB: Math.round(os.freemem() / 1048576),
    osUptimeSec: Math.round(os.uptime()),
    daemonUptimeSec: Math.round((Date.now() - state.startedAt) / 1000),
    cpuTempC: cpuTempC(),
    disk,
    nodeVersion: process.version,
    hostname: os.hostname()
  };
}

/* ------------------------------------------------------------- http api */

function send(res, code, body) {
  const data = JSON.stringify(body, null, 2);
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,PUT,POST,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Cache-Control': 'no-store'
  });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let d = '';
    req.on('data', c => {
      d += c;
      if (d.length > 1e6) { req.destroy(); reject(new Error('body too large')); }
    });
    req.on('end', () => {
      try { resolve(d ? JSON.parse(d) : {}); }
      catch (e) { reject(new Error('invalid JSON: ' + e.message)); }
    });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const seg = url.pathname.replace(/^\/+|\/+$/g, '').split('/');
  // Tolerate being mounted under a proxy prefix such as /buttons/
  while (seg.length && seg[0] !== 'api') { seg.shift(); }

  try {
    if (req.method === 'OPTIONS') { return send(res, 204, {}); }

    // GET api/status
    if (req.method === 'GET' && seg[1] === 'status') {
      // "watching" means "is button detection actually active" - it always
      // meant that to the UI, even back when this daemon's own poll loop was
      // the thing doing it. Detection now lives entirely in scanbd (see
      // README's "Button daemon + scanbd" section for why), so this reports
      // scanbd's real systemd state instead of CONFIG.watchButton, which is
      // permanently false now and would otherwise show "disabled" forever
      // even with a fully working physical button.
      return send(res, 200, {
        watching: await scanbdActive(),
        sensors: state.sensors,
        scanning: state.scanning,
        deviceBusy: state.deviceBusy,
        presses: state.presses,
        triggers: state.triggers,
        errors: state.errors,
        lastTrigger: state.lastTrigger,
        sensorsCheckedAt: state.sensorsCheckedAt,
        uptimeSec: Math.round((Date.now() - state.startedAt) / 1000)
      });
    }

    // POST api/sensors/refresh - on-demand sensor check, NOT continuous
    // polling. state.sensors is otherwise permanently frozen at {} now that
    // detection lives entirely in scanbd, not this daemon's own (retired)
    // poll loop - see the "watching" comment above. A single read is safe;
    // what actually wedged the scanner twice was doing this on a timer for
    // hours, which is exactly why there's no setInterval calling this - it
    // only ever runs when something explicitly asks.
    //
    // Used by: the Settings page's Refresh button, and mini.html's Scan
    // button as a pre-check (see mini.html for why - the same empty-ADF
    // pipeline failure this guards against for the button also happens
    // scanning directly through scanservjs, which this daemon otherwise has
    // no visibility into at all).
    if (req.method === 'POST' && seg[1] === 'sensors' && seg[2] === 'refresh') {
      if (state.scanning || scanimageRunning()) {
        return send(res, 200, {
          sensors: state.sensors, sensorsCheckedAt: state.sensorsCheckedAt, deviceBusy: true
        });
      }
      try {
        const deviceId = await resolveDevice({});
        const sensors = await readSensors(deviceId);
        state.sensors = sensors;
        state.sensorsCheckedAt = Date.now();
        return send(res, 200, { sensors, sensorsCheckedAt: state.sensorsCheckedAt, deviceBusy: false });
      } catch (e) {
        reapStaleSensorReads();
        return send(res, 200, {
          sensors: state.sensors, sensorsCheckedAt: state.sensorsCheckedAt,
          deviceBusy: true, error: e.message
        });
      }
    }

    // GET api/system - Pi health for the UI's Health page. No SANE calls, so
    // safe to query even while watching is off.
    if (req.method === 'GET' && seg[1] === 'system') {
      return send(res, 200, await systemHealth());
    }

    // GET api/settings/smb
    if (req.method === 'GET' && seg[1] === 'settings' && seg[2] === 'smb') {
      const s = readSettings();
      s.credentialsPresent = fs.existsSync(SMB_CREDENTIALS_FILE);
      return send(res, 200, s);
    }

    // PUT api/settings/smb - host/share/subdir only, never the password
    if (req.method === 'PUT' && seg[1] === 'settings' && seg[2] === 'smb') {
      const body = await readBody(req);
      const saved = writeSettings({
        host: String(body.host || ''),
        share: String(body.share || ''),
        subdir: String(body.subdir || '')
      });
      log(`SMB settings updated: //${saved.host}/${saved.share}${saved.subdir ? '/' + saved.subdir : ''}`);
      saved.credentialsPresent = fs.existsSync(SMB_CREDENTIALS_FILE);
      return send(res, 200, saved);
    }

    // GET api/profiles
    if (req.method === 'GET' && seg[1] === 'profiles' && !seg[2]) {
      return send(res, 200, listProfiles());
    }

    // GET api/profiles/:id
    if (req.method === 'GET' && seg[1] === 'profiles' && seg[2] && !seg[3]) {
      const p = readProfile(seg[2]);
      return p ? send(res, 200, p) : send(res, 404, { error: 'not found' });
    }

    // PUT api/profiles/:id
    if (req.method === 'PUT' && seg[1] === 'profiles' && seg[2]) {
      const body = await readBody(req);
      const saved = writeProfile(seg[2], body);
      log(`profile "${seg[2]}" updated`);
      return send(res, 200, saved);
    }

    // POST api/profiles/:id/test[?why=...] - fires a real scan via this
    // endpoint. Used both for the Settings page's manual "Test fire" button
    // and, with ?why=hardware:scanbd, as the actual production path a real
    // button press takes - scanbd's action script calls this exact URL.
    // The `why` label is only for logging/status display; the trigger logic
    // is identical either way.
    if (req.method === 'POST' && seg[1] === 'profiles' && seg[2] && seg[3] === 'test') {
      const p = readProfile(seg[2]);
      if (!p) { return send(res, 404, { error: 'not found' }); }

      // requirePaper used to only be enforced by the old poll loop, which
      // never runs anymore now that scanbd does detection - so it was
      // completely unenforced here. And this endpoint IS the real button's
      // production path too (scanbd's action script calls it directly), so
      // an empty-ADF press was reaching the scan pipeline regardless. This
      // pre-check was added to close that gap for manual UI test-fires.
      //
      // It is deliberately skipped for real hardware presses (why starts
      // with "hardware:"). scanbd now holds the device open continuously to
      // poll it (see /etc/scanbd/scanbd.conf's 500ms poll timeout), so this
      // daemon's own scanimage -A read constantly contends with scanbd's own
      // read of the exact same device. In testing this contention caused two
      // real problems on every single physical press: the read usually just
      // failed outright (logged, harmless), but sometimes blocked for
      // several real seconds before timing out - adding several seconds of
      // dead time between pressing the button and the scan actually
      // starting, for a check whose only job was to skip scanning an empty
      // ADF slightly faster. That's not worth the delay: trigger()'s exit
      // -code-7 handling already treats an empty ADF as a benign non-event,
      // so a hardware press with no paper still fails safely, just via the
      // scan attempt itself rather than a pre-check. A manual UI test-fire
      // is not time-critical the same way, so it keeps the up-front check.
      const why = url.searchParams.get('why') || 'api:test';
      if (p.requirePaper !== false && !why.startsWith('hardware:')) {
        try {
          const deviceId = await resolveDevice(p);
          const sensors = await readSensors(deviceId);
          state.sensors = sensors;
          state.sensorsCheckedAt = Date.now();
          if (sensors['page-loaded'] !== true) {
            log(`test-fire on "${p.id}" skipped: no paper loaded`);
            return send(res, 200, { accepted: false, reason: 'no paper loaded' });
          }
        } catch (e) {
          // Can't verify paper state (device busy, etc.) - don't block the
          // trigger on a transient check failure, just proceed.
          warn(`paper check before trigger failed, proceeding anyway: ${e.message}`);
        }
      }

      trigger(p, why);
      return send(res, 202, { accepted: true, profile: p.id });
    }

    send(res, 404, { error: 'no such endpoint' });
  } catch (e) {
    send(res, 400, { error: e.message });
  }
});

server.listen(CONFIG.port, CONFIG.host, () => {
  log(`button daemon listening on ${CONFIG.host}:${CONFIG.port}`);
  log(`profiles: ${CONFIG.profileDir}`);
  if (CONFIG.watchButton) {
    pollLoop().catch(e => {
      console.error('poll loop died:', e);
      process.exit(1);
    });
  } else {
    log('button watching DISABLED (WATCH_BUTTON=1 to enable) - HTTP API only, no scanner polling');
  }
});

process.on('SIGTERM', () => { log('shutting down'); server.close(() => process.exit(0)); });
process.on('SIGINT', () => { log('shutting down'); server.close(() => process.exit(0)); });
