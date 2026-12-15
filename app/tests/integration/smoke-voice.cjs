const { app, BrowserWindow } = require('electron');
const path = require('path');
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-gpu');
app.setPath('userData', path.join(__dirname, "../../.runtime-probe/voice-" + process.pid));
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  let window;
  const timeout = setTimeout(() => { console.error('VOICE_SMOKE_TIMEOUT'); app.exit(1); }, 60000);
  try {
    window = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, nodeIntegration: false } });
    await window.loadFile(path.join(__dirname, "./smoke-voice.html"));
    const result = await window.webContents.executeJavaScript('window.voiceProbe()');
    console.log('VOICE_CAPTURE_OK', JSON.stringify(result));
  } catch (error) { console.error(error.stack); process.exitCode = 1; }
  finally { window?.destroy(); clearTimeout(timeout); app.exit(process.exitCode || 0); }
});
