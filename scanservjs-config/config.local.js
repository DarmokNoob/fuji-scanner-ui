/* eslint-disable no-unused-vars */
/**
 * scanservjs local configuration.
 *
 * This file is the sanctioned extension point - it is gitignored by upstream
 * and survives version upgrades, so nothing here requires forking scanservjs.
 *
 * Deployed to: /home/pi/scanservjs/app-server/config/config.local.js
 */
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
   * started it - the natural place for delivery. SMB goes here.
   * @param {FileInfo} fileInfo
   * @returns {Promise.<any>}
   */
  async afterScan(fileInfo) {
    // Placeholder - SMB delivery lands here once the share details are known.
    // Keeping the local copy is deliberate: it buffers the scan so delivery
    // never makes the scanner wait, and a failed transfer is a retry rather
    // than a lost scan.
  },

  /**
   * @type {Action[]}
   */
  actions: []
};
