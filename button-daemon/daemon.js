#!/usr/bin/env node
/**
 * Scanner hardware button daemon.
 *
 * Polls the ScanSnap's SANE sensors and fires a configured scan when the
 * physical Scan button is pressed. Also serves a small JSON API so the web UI
 * can read and edit button profiles.
 *
 * Two measured facts drive the design:
 *
 *  1. The button reads high for only ~150ms (measured: 142-167ms across 9
 *     presses). Polling slower than that misses presses. A 500ms interval -
 *     the obvious first guess - drops roughly two out of three.
 *
 *  2. A full sensor read costs ~0.097s wall (0.017s user, 0.072s sys) because
 *     it spawns scanimage. Polling flat out costs ~20% of one ARMv6 core
 *     permanently, on a box that also runs the scan server and ImageMagick.
 *
 * Those pull in opposite directions, so polling is adaptive: slow while the
 * ADF is empty (nothing useful can happen), flat out once paper is loaded
 * (a press is imminent and that is the only time the 150ms pulse matters).
 *
 * No dependencies. Node's stdlib only.
 */

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const CONFIG = {
  port: Number(process.env.BUTTON_PORT || 8081),
  host: process.env.BUTTON_HOST || '127.0.0.1',
  scanservjs: process.env.SCANSERVJS_URL || 'http://127.0.0.1:8080',
  scanimage: process.env.SCANIMAGE || '/usr/bin/scanimage',
  profileDir: process.env.PROFILE_DIR || path.join(__dirname, 'profiles'),

  idlePollMs: 1000,   // ADF empty - nothing can usefully happen
  activePollMs: 0,    // paper loaded - sample flat out to catch the ~150ms pulse
  busyPollMs: 5000,   // sensor read failed, assume a scan holds the device
  debounceMs: 3000
};

const log = (...a) => console.log(new Date().toISOString(), ...a);
const warn = (...a) => console.warn(new Date().toISOString(), 'WARN', ...a);

/* ---------------------------------------------------------------- state */

const state = {
  sensors: {},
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
      if (fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim() === 'scanimage') {
        return true;
      }
    } catch { /* process exited between readdir and read */ }
  }
  return false;
}

function readSensors(deviceId) {
  return new Promise((resolve, reject) => {
    execFile(CONFIG.scanimage, ['-d', deviceId, '-A'], { timeout: 8000 },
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
  return ctx.devices[0].id;
}

async function trigger(profile, why) {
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
    state.errors++;
    state.lastTrigger = { profile: profile.id, why, ok: false, ms, at: Date.now(), error: e.message };
    warn(`scan failed after ${(ms / 1000).toFixed(1)}s: ${e.message}`);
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

  for (;;) {
    // Never touch the device while a scan is in flight. Polling during our own
    // trigger is what broke the first end-to-end test: trigger() set
    // state.scanning, but this loop ignored it and kept opening the device
    // every second, colliding with the scan it had just started.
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
      // Almost always a scan holding the device. Back off and retry.
      state.deviceBusy = true;
      await sleep(CONFIG.busyPollMs);
      continue;
    }

    state.sensors = sensors;

    for (const profile of listProfiles()) {
      if (profile.enabled === false) { continue; }
      const key = (profile.sensor || 'scan').replace(/^--/, '');
      const now = sensors[key] === true;
      const before = prev[key] === true;

      // Edge-triggered: a held button must not refire.
      if (now && !before) {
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
    }

    prev = sensors;

    // Adaptive: sample flat out only when a press is genuinely imminent -
    // paper loaded AND the scanner awake. Paper alone isn't enough: a stack
    // left in the ADF overnight would otherwise burn ~32% of this single core
    // indefinitely (measured). A sleeping scanner means nobody is standing
    // there, and the wake itself is caught within one idle tick, after which
    // we switch to fast polling well before any press.
    const active = sensors['page-loaded'] === true && sensors['power-save'] !== true;
    await sleep(active ? CONFIG.activePollMs : CONFIG.idlePollMs);
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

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
      return send(res, 200, {
        sensors: state.sensors,
        scanning: state.scanning,
        deviceBusy: state.deviceBusy,
        presses: state.presses,
        triggers: state.triggers,
        errors: state.errors,
        lastTrigger: state.lastTrigger,
        uptimeSec: Math.round((Date.now() - state.startedAt) / 1000)
      });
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

    // POST api/profiles/:id/test - fire without touching the scanner
    if (req.method === 'POST' && seg[1] === 'profiles' && seg[2] && seg[3] === 'test') {
      const p = readProfile(seg[2]);
      if (!p) { return send(res, 404, { error: 'not found' }); }
      trigger(p, 'api:test');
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
  pollLoop().catch(e => {
    console.error('poll loop died:', e);
    process.exit(1);
  });
});

process.on('SIGTERM', () => { log('shutting down'); server.close(() => process.exit(0)); });
process.on('SIGINT', () => { log('shutting down'); server.close(() => process.exit(0)); });
