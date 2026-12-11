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
  const { workArea } = screen.getPrimaryDisplay();
  // Other windows may cover it: the publisher captures this window, not the screen.
  const win = new BrowserWindow({
    width:1280, height:720, x:workArea.x + workArea.width - 1280, y:workArea.y + workArea.height - 720,
    frame:false, thickFrame:false, roundedCorners:false, hasShadow:false, resizable:false,
    show:false, title:'ScreenSh weak network source', backgroundColor:'#000000',
    webPreferences:{ nodeIntegration:true, contextIsolation:false, backgroundThrottling:false },
  });
  win.on('page-title-updated', event => event.preventDefault());
  const hwnd = win.getNativeWindowHandle().readBigUInt64LE().toString();
  await win.loadFile(path.join(__dirname, 'source.html'), { query:{ hwnd, port:process.env.WEAK_NETWORK_PORT } });
  win.showInactive();
});
