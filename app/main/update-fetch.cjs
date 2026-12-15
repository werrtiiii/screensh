// Share electron-updater's cache-disabled session with probes and range downloads.
module.exports = (url, options) =>
  require('electron-updater/out/electronHttpExecutor').getNetSession().fetch(String(url), options);
