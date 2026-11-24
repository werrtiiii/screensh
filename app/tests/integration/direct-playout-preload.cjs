const { ipcRenderer } = require('electron');
ipcRenderer.once('direct-playout-port', event => {
  window.postMessage('direct-playout-port','*',event.ports);
});
