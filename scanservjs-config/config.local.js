/* eslint-disable no-unused-vars */
/**
 * scanservjs local configuration.
 *
 * This file is the sanctioned extension point - it is gitignored by upstream
 * and survives version upgrades, so nothing here requires forking scanservjs.
 *
 * Deployed to: /home/pi/scanservjs/app-server/config/config.local.js
 */
const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');

// Not /root - both this process and the button daemon run as user pi
// (systemd units set User=pi), and /root is mode 0700, so pi cannot even
// stat a file inside it. fs.existsSync() treats "permission denied" the same
// as "not found", so a credentials file under /root would silently and
// permanently look absent here, even if created correctly. Root ownership
// was never protecting it from the one process that reads it anyway.
const SMB_CREDENTIALS_FILE = '/home/pi/.smb-credentials';

// Written by the settings page (Save button -> button daemon's
// PUT /api/settings/smb -> this file). Read fresh on every scan rather than
// once at startup, so editing it in the browser takes effect on the very
// next scan with no restart.
const SMB_SETTINGS_FILE = '/home/pi/scanner-buttons/settings/smb.json';

function readSmbSettings() {
  try {
    return JSON.parse(fs.readFileSync(SMB_SETTINGS_FILE, 'utf8'));
  } catch {
    return { host: '', share: '', subdir: '' };
  }
}

/**
 * Push one file to the SMB share via smbclient.
 *
 * Deliberately never rejects. scan-controller.js awaits afterScan() with no
 * try/catch around the call, so a rejected promise here would turn an already
 * -successful scan into a reported failure even though the file exists on
 * disk. A failed transfer should be a retry, not a lost scan - and the local
 * copy staying put is exactly what makes that retry possible later.
 *
 * Auth mode is picked automatically: if SMB_CREDENTIALS_FILE exists, use it;
 * otherwise fall back to guest/anonymous (-N). This lets a guest-enabled test
 * share work with zero credential setup, and upgrades itself to authenticated
 * the moment a credentials file is created for a real share - no code or
 * config change needed either way.
 */
function smbUpload(fileInfo) {
  return new Promise((resolve) => {
    const smb = readSmbSettings();
    if (!smb.host || !smb.share) {
      console.log('[smb] no delivery target configured (see Settings page) - leaving file local only');
      return resolve();
    }

    const remoteName = path.basename(fileInfo.fullname);
    const cmds = [];
    if (smb.subdir) { cmds.push(`cd ${smb.subdir}`); }
    cmds.push(`put "${fileInfo.fullname}" "${remoteName}"`);

    const authArgs = fs.existsSync(SMB_CREDENTIALS_FILE)
      ? ['-A', SMB_CREDENTIALS_FILE]
      : ['-N'];

    execFile('/usr/bin/smbclient',
      [`//${smb.host}/${smb.share}`, ...authArgs, '-c', cmds.join('; ')],
      { timeout: 60000 },
      (err, stdout, stderr) => {
        if (err) {
          console.error(`[smb] upload failed for ${fileInfo.name}: ${(stderr || err.message).trim()}`);
        } else {
          console.log(`[smb] uploaded ${fileInfo.name} -> //${smb.host}/${smb.share}${smb.subdir ? '/' + smb.subdir : ''}`);
        }
        resolve();
      });
  });
}

module.exports = {
  /**
   * @param {Configuration} config
   */
  afterConfig(config) {
    // Route scanimage through a retrying wrapper. The button daemon holds the
    // scanner for ~0.097s per sensor read, and SANE devices are exclusive, so
    // a scan starting inside that window fails with "open of device failed:
    // Invalid argument". A failed open means nothing was scanned, so the
    // wrapper simply retries. Without this roughly 1 in 10 UI-initiated scans
    // would fail while the daemon is running.
    config.scanimage = '/usr/local/bin/scanimage-retry';

    // scanservjs's own default (config.js: timeout: 600000, 10 minutes) closes
    // the server-side HTTP socket if a scan runs longer than that - not a
    // client-side setting, so nothing on our end can wait around it. A real
    // 8-page OCR batch took 12.5 minutes on this hardware (previously
    // benchmarked at ~30s for one page; large multi-page jobs are far slower
    // than linear here, almost certainly memory pressure - this box has
    // 426MB total and was down to ~25MB free with swap in active use during
    // the run). The scan and SMB delivery completed successfully regardless;
    // only the HTTP response back to the caller was lost, which the button
    // daemon then reported as a false failure ("socket hang up"). Raised to
    // 2 hours so a legitimately long batch gets a real completion response
    // instead of a false failure at exactly 10 minutes.
    config.timeout = 2 * 60 * 60 * 1000;

    // Low-memory PDF pipeline using img2pdf instead of ImageMagick for the
    // final assembly step. This exists because the stock "PDF (JPG | ...)"
    // pipelines crashed this Pi outright on a real 8-page scan: their last
    // step is `convert @- output.pdf`, which requires ImageMagick to hold
    // every page decompressed in memory simultaneously to merge them - a
    // 300dpi color page decompressed can be 25-35MB, so 8 pages meant 200MB+
    // of working set on a 426MB board. Confirmed directly: reproducing that
    // exact command with the real 8 pages from the crash failed identically;
    // the whole system went down requiring a hard reboot.
    //
    // img2pdf embeds already-compressed JPEG bytes directly into the PDF
    // container instead of decoding them - verified with those same 8 real
    // pages: memory stayed flat around 200-244MB throughout (no spike, no
    // swap thrashing), completed in ~14s, produced a correct 8-page PDF
    // (page count confirmed by parsing the output, not just assumed from
    // file size).
    //
    // Added via config.pipelines.push() - the sanctioned way to extend
    // scanservjs's pipeline list (see config.default.js's own documented
    // example) - so this doesn't replace or modify any stock pipeline,
    // including the OCR ones, which stay exactly as they were and remain
    // selectable whenever real OCR is specifically wanted.
    config.pipelines.push({
      extension: 'pdf',
      description: 'PDF (JPG | @:pipeline.high-quality, low-memory)',
      commands: [
        'while read filename ; do convert -quality 92 $filename converted-$(date +%s.%N).jpg ; done && ls converted-*.jpg',
        'xargs img2pdf -o scan-0000.pdf && ls scan-0000.pdf'
      ]
    });
  },

  /**
   * @param {ScanDevice[]} devices
   */
  afterDevices(devices) {
    // Substring, not startsWith: the Fujitsu is now routed as
    // net:localhost:fujitsu:... through scanbd's broker so its button can be
    // polled without locking scanservjs out of the device.
    const fuji = devices.filter(d => d.id.includes('fujitsu'))[0];
    if (fuji && fuji.features['--resolution']) {
      // 300 rather than the scanner's 600 default. Resolution dominates cost on
      // this hardware: 4x the pixels means 4x the CPU, RAM, temp disk and
      // transfer. Measured on the Pi, `convert` on a 300dpi page takes 4.5s, so
      // a 50-sheet duplex stack at 600dpi is roughly half an hour of
      // ImageMagick. 300 is plenty for documents.
      fuji.features['--resolution'].default = 300;

      // Make the low-memory pipeline the actual default too, not just an
      // available option - the point is a scanner that just works reliably
      // without remembering to pick the safe choice every time.
      if (fuji.settings && fuji.settings.pipeline) {
        fuji.settings.pipeline.default = 'PDF (JPG | @:pipeline.high-quality, low-memory)';
      }
    }
  },

  /**
   * Called after every scan completes, whichever UI or the button daemon
   * started it - so delivery logic lives in exactly one place.
   * @param {FileInfo} fileInfo
   * @returns {Promise.<any>}
   */
  async afterScan(fileInfo) {
    try {
      await smbUpload(fileInfo);
    } catch (e) {
      // smbUpload already resolves rather than rejects; this is belt and
      // suspenders in case that ever changes.
      console.error('[smb] unexpected error', e);
    }
  },

  /**
   * @type {Action[]}
   */
  actions: []
};
