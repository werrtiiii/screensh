// Electron host for the deterministic picture that the publisher captures.
const { app, BrowserWindow, screen } = require('electron');
const path = require('node:path');

app.setPath('userData', process.env.WEAK_NETWORK_PROFILE);
for (const flag of ['disable-renderer-backgrounding', 'disable-backgrounding-occluded-windows']) app.commandLine.appendSwitch(flag);
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.commandLine.appendSwitch('force-color-profile', 'srgb');
app.on('window-all-closed', () => app.quit());
app.whenReady().then(async () => {
  // Right of every display, so nothing pops up: the publisher captures this window, not the screen.
  // Do not add skipTaskbar: Windows.Graphics.Capture rejects such windows (E_INVALIDARG).
  const x = Math.max(...screen.getAllDisplays().map(({ bounds }) => bounds.x + bounds.width)) + 100;
  const win = new BrowserWindow({
    width:1280, height:720, x, y:0,
    frame:false, thickFrame:false, roundedCorners:false, hasShadow:false, resizable:false,
    show:false, title:'ScreenSh weak network source', backgroundColor:'#000000',
    webPreferences:{ nodeIntegration:true, contextIsolation:false, backgroundThrottling:false },
  });
  win.on('page-title-updated', event => event.preventDefault());
  const hwnd = win.getNativeWindowHandle().readBigUInt64LE().toString();
  await win.loadFile(path.join(__dirname, 'source.html'), { query:{ hwnd, port:process.env.WEAK_NETWORK_PORT } });
  win.showInactive();
});
