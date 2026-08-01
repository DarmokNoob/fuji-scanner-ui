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

const SMB = {
  host: '__SMB_HOST__',     // e.g. 192.168.113.50
  share: '__SMB_SHARE__',   // e.g. Scans - no leading/trailing slash
  subdir: '__SMB_SUBDIR__', // e.g. Fuji - empty string for the share root
  credentialsFile: '/root/.smb-credentials'
};

/**
 * Push one file to the SMB share via smbclient.
 *
 * Deliberately never rejects. scan-controller.js awaits afterScan() with no
 * try/catch around the call, so a rejected promise here would turn an already
 * -successful scan into a reported failure even though the file exists on
 * disk. A failed transfer should be a retry, not a lost scan - and the local
 * copy staying put is exactly what makes that retry possible later.
 *
 * Auth mode is picked automatically: if /root/.smb-credentials exists, use
 * it; otherwise fall back to guest/anonymous (-N). This lets a guest-enabled
 * test share work with zero credential setup, and upgrades itself to
 * authenticated the moment a credentials file is created for a real share -
 * no code or config change needed either way.
 */
function smbUpload(fileInfo) {
  return new Promise((resolve) => {
    const remoteName = path.basename(fileInfo.fullname);
    const cmds = [];
    if (SMB.subdir) { cmds.push(`cd ${SMB.subdir}`); }
    cmds.push(`put "${fileInfo.fullname}" "${remoteName}"`);

    const authArgs = fs.existsSync(SMB.credentialsFile)
      ? ['-A', SMB.credentialsFile]
      : ['-N'];

    execFile('/usr/bin/smbclient',
      [`//${SMB.host}/${SMB.share}`, ...authArgs, '-c', cmds.join('; ')],
      { timeout: 60000 },
      (err, stdout, stderr) => {
        if (err) {
          console.error(`[smb] upload failed for ${fileInfo.name}: ${(stderr || err.message).trim()}`);
        } else {
          console.log(`[smb] uploaded ${fileInfo.name} -> //${SMB.host}/${SMB.share}${SMB.subdir ? '/' + SMB.subdir : ''}`);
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
  },

  /**
   * @param {ScanDevice[]} devices
   */
  afterDevices(devices) {
    const fuji = devices.filter(d => d.id.startsWith('fujitsu:'))[0];
    if (fuji && fuji.features['--resolution']) {
      // 300 rather than the scanner's 600 default. Resolution dominates cost on
      // this hardware: 4x the pixels means 4x the CPU, RAM, temp disk and
      // transfer. Measured on the Pi, `convert` on a 300dpi page takes 4.5s, so
      // a 50-sheet duplex stack at 600dpi is roughly half an hour of
      // ImageMagick. 300 is plenty for documents.
      fuji.features['--resolution'].default = 300;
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
