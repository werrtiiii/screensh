const {BrowserWindow, screen} = require('electron');
const {setTimeout:sleep} = require('node:timers/promises');
async function createSource() {
  const x = Math.max(...screen.getAllDisplays().map(d => d.bounds.x + d.bounds.width)) + 100;
  const win = new BrowserWindow({x,y:0,width:640,height:360,frame:false,show:false,
    webPreferences:{backgroundThrottling:false}});
  await win.loadURL('data:text/html,' + encodeURIComponent('<title>ScreenSh Publisher Test</title><style>body{background:#06f;color:white}</style><script>setInterval(()=>document.body.innerText=performance.now(),30)</script>'));
  win.showInactive();
  await sleep(300);
  const sourceHwnd = Number(win.getNativeWindowHandle().readBigUInt64LE());
  const source = (await require('../../main/native-direct-publisher.cjs').listNativeCaptureSources()).find(s=>s.hwnd===sourceHwnd);
  if (!source) throw Error('Capture window missing');
  return {win, config:{sourceType:'window',sourceHwnd,sourceId:source.id,frameRate:30,resolution:'auto',
    videoEncoder:process.env.SCREENSH_TEST_ENCODER || 'nvenc',maxBitrate:1500,audioBitrate:128,shareAudio:process.env.SCREENSH_TEST_AUDIO==='1'}};
}
module.exports = {createSource};
