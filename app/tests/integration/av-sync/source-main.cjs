// 独立 Electron 合成源宿主：创建屏幕外 1920x1080 窗口，隔离于观看端进程树防止 WASAPI 回录。
const { app, BrowserWindow, screen } = require('electron');
const net = require('node:net');
const path = require('node:path');
const { encode, decoder } = require('../weak-network/wire.cjs');

app.setPath('userData', process.env.AV_SYNC_PROFILE);
for (const flag of ['disable-renderer-backgrounding', 'disable-backgrounding-occluded-windows']) {
  app.commandLine.appendSwitch(flag);
}
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.commandLine.appendSwitch('force-color-profile', 'srgb');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.on('window-all-closed', () => app.quit());

app.whenReady().then(async () => {
  const x = Math.max(...screen.getAllDisplays().map(({ bounds }) => bounds.x + bounds.width)) + 100;
  // 禁止设 skipTaskbar:true（WGC 拒绝捕获 skipTaskbar 窗口）；设 enableLargerThanScreen 以防被主屏分辨率钳位。
  const win = new BrowserWindow({
    width: 1920,
    height: 1080,
    x,
    y: 0,
    enableLargerThanScreen: true,
    frame: false,
    thickFrame: false,
    roundedCorners: false,
    hasShadow: false,
    resizable: false,
    show: false,
    title: 'ScreenSh AV-Sync Source',
    backgroundColor: '#101010',
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      backgroundThrottling: false,
    },
  });
  win.on('page-title-updated', event => event.preventDefault());

  const socket = net.connect(Number(process.env.AV_SYNC_PORT), '127.0.0.1');
  socket.on('error', () => win.close());
  socket.on('close', () => win.close());

  const hwnd = win.getNativeWindowHandle().readBigUInt64LE().toString();
  await win.loadFile(path.join(__dirname, 'source.html'));
  win.showInactive();

  const metrics = await win.webContents.executeJavaScript(
    'window.__sourceInit({ pulseAmp: ' + Number(process.env.AV_SYNC_PULSE_AMP || 0.15) + ' })'
  );

  socket.on('data', decoder(async message => {
    if (message.type === 'pulse') {
      try {
        const res = await win.webContents.executeJavaScript(
          `window.__triggerPulse(${JSON.stringify({ seq: message.seq, audioLeadMs: message.audioLeadMs || 0 })})`
        );
        socket.write(encode({ id: message.id, ok: true, ...res }));
      } catch (error) {
        socket.write(encode({ id: message.id, ok: false, error: error.message }));
      }
    } else if (message.type === 'close') {
      socket.end();
      win.close();
    }
  }));

  socket.write(encode({
    ready: true,
    hwnd,
    dpr: metrics.dpr,
    width: metrics.width,
    height: metrics.height,
    baseLatencyMs: metrics.baseLatencyMs,
    outputLatencyMs: metrics.outputLatencyMs,
  }));
});
