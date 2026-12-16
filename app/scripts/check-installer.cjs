const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {keepLocaleFile}=require('./package-locales.cjs');

const {version,screenshBuild:build=1}=require('../package.json');
const hotfix=build>1;
const updateManifest=require('js-yaml').load(fs.readFileSync(path.resolve(__dirname,'../dist/latest.yml'),'utf8'));
require('node:child_process').execFileSync(process.execPath,[path.join(__dirname,'check-legacy-release.cjs')],{stdio:'inherit',windowsHide:true});
if(hotfix&&(updateManifest.screenshBuild!==build||updateManifest.build!==undefined))throw Error('Invalid screenshBuild in latest.yml');
const target=version;
function verifyManifestAssets(manifest,manifestTarget){
  if(manifest.portable){
    const {portableArtifact}=require('../main/portable-updater.cjs'),file=portableArtifact(manifest);
    const archive=path.resolve(__dirname,'../dist',file.url);
    if(fs.statSync(archive).size!==file.size)throw Error('Portable update archive size mismatch');
    const checksum=require('node:crypto').createHash('sha512').update(fs.readFileSync(archive)).digest('base64');
    if(checksum!==file.sha512)throw Error('Portable update archive checksum mismatch');
  }
  if(manifest.incremental){
    const {incrementalArtifact}=require('../main/portable-updater.cjs');
    const {parseManifest,digest}=require('../main/update-blocks.cjs');
    const descriptor=incrementalArtifact(manifest),directory=path.resolve(__dirname,'../dist');
    const raw=fs.readFileSync(path.join(directory,descriptor.url));
    if(raw.length!==descriptor.size||digest(raw,'sha512','base64')!==descriptor.sha512)throw Error('Incremental manifest checksum mismatch');
    const parsed=parseManifest(raw,manifestTarget),packed=fs.readFileSync(path.join(directory,parsed.pack.url));
    if(packed.length!==parsed.pack.size||digest(packed,'sha512','base64')!==parsed.pack.sha512)throw Error('Incremental block pack checksum mismatch');
  }
}
verifyManifestAssets(updateManifest,target);
const hotfixIndexPath=path.resolve(__dirname,`../dist/ScreenSh-${version}-hotfix.json`);
if(fs.existsSync(hotfixIndexPath)){
  const legacyHotfix=JSON.parse(fs.readFileSync(hotfixIndexPath,'utf8'));
  if(legacyHotfix.schemaVersion!==1||legacyHotfix.version!==version||legacyHotfix.build!==build||!legacyHotfix.portable||!legacyHotfix.incremental)throw Error('Invalid hotfix index');
  verifyManifestAssets(legacyHotfix,require('../main/update-identity.cjs').updateKey(legacyHotfix));
}
for (const name of ['latest.yml', `ScreenSh-${version}-Setup.exe`, `ScreenSh-${version}-Setup.exe.blockmap`]) {
  if (!fs.statSync(path.resolve(__dirname, '../dist', name), { throwIfNoEntry: false })?.isFile()) throw new Error(`Missing release file: ${name}`);
}

const root = path.resolve(__dirname, "../dist/win-unpacked");
const resources = path.join(root, 'resources');
const packagedArchive=path.join(resources,'app.asar');
if(require('@electron/asar').listPackage(packagedArchive).some(file=>/\.ps1$/i.test(file)))throw Error('Packaged application contains a runtime script');
if(fs.readdirSync(resources).some(file=>/\.(?:ps1|log|tmp)$/i.test(file)))throw Error('Packaged resources contain a runtime script or development output');
const nativeHelper=spawnSync(path.join(resources,'screensh-platform.exe'),['self-test'],{encoding:'utf8',windowsHide:true,timeout:10000});
if(nativeHelper.status!==0||JSON.parse(nativeHelper.stdout).runtime!=='windows')throw Error('Packaged Windows helper failed');
function checkLocales(directory){
  for(const entry of fs.readdirSync(directory,{withFileTypes:true})){
    const full=path.join(directory,entry.name);
    if(entry.isDirectory())checkLocales(full);
    else if(!keepLocaleFile(full))throw Error('Installer contains an unwanted language pack: '+full);
  }
}
checkLocales(path.join(root,'locales'));
checkLocales(path.join(resources,'app.asar.unpacked/node_modules/obs-studio-node'));
for(const locale of ['en-US','zh-CN','zh-TW'])if(!fs.existsSync(path.join(root,'locales',locale+'.pak')))throw Error('Installer is missing '+locale+' language pack');
for (const file of ['ScreenSh.exe', 'resources/screensh-updater.exe', 'resources/screensh-platform.exe', 'resources/mediamtx.yml', 'resources/easytier-core.exe','resources/easytier-cli.exe',
  'resources/easytier-core-no-tun.exe', 'resources/mediamtx.exe', 'resources/screensh-process-audio.exe', 'resources/screensh-media-udp.exe', 'resources/screensh-direct-decoder.exe', 'resources/screensh-shared-texture.node', 'resources/lolping-hook-helper.exe', 'resources/wintun.dll', 'resources/Packet.dll',
  'resources/app.asar.unpacked/node_modules/obs-studio-node/obs_studio_client.node',
  'resources/app.asar.unpacked/node_modules/obs-studio-node/obs-plugins/64bit/screensh-scene-preview.dll',
  ...require('./package-resources.cjs').directWebrtcResources.map(file => 'resources/' + file),
  ...['nvenc', 'amf', 'qsv'].map(vendor => `resources/app.asar.unpacked/node_modules/obs-studio-node/obs-${vendor}-test.exe`)]) {
  if (!fs.existsSync(path.join(root, file))) throw new Error(`Installer is missing ${file}`);
}

const mediaConfig = fs.readFileSync(path.join(resources, 'mediamtx.yml'), 'utf8');
for (const protocol of ['rtsp', 'rtmp', 'hls', 'srt']) {
  if (!new RegExp('^' + protocol + ': false$', 'm').test(mediaConfig.replace(/\r/g, ''))) throw new Error('Packaged MediaMTX must disable ' + protocol);
}

const manifest = path.join(resources, 'app.asar', 'package.json');
if (process.argv.includes('--files-only')) {
  console.log('RELEASE_FILES_OK; runtime tests skipped by release request');
  process.exit(0);
}
for (const name of ['screensh-direct-webrtc.exe', 'screensh-direct-publisher.exe','screensh-direct-decoder.exe']) {
  const check = spawnSync(path.join(resources,name), name.includes('decoder') ? ['opus'] : ['--self-test'], {
    cwd:path.join(resources,'ffmpeg'), input:Buffer.alloc(0), windowsHide:true, timeout:15000,
    env:{SystemRoot:process.env.SystemRoot,Path:path.join(process.env.SystemRoot,'System32')},
  });
  if (check.status !== 0) throw check.error || Error(name + ' failed to load (' + check.status + ')');
}
const helper = spawnSync(path.join(resources,'lolping-hook-helper.exe'), ['--simulate'], {
  input: '{"type":"shutdown"}\n', windowsHide: true, encoding: 'utf8', timeout: 10000,
});
if(helper.error || helper.status!==0 || !helper.stdout.includes('"type":"ready"'))throw helper.error || new Error('Packaged lolPing input helper failed: '+helper.stderr);
console.log('PACKAGED_LOLPING_HELPER_OK');
const mediaPacer=spawnSync(path.join(resources,'screensh-media-udp.exe'),['0','12345'],{windowsHide:true,encoding:'utf8',timeout:500});
if(mediaPacer.error?.code!=='ETIMEDOUT'||!mediaPacer.stdout.includes('"type":"ready"'))throw Error('Packaged media UDP helper failed: '+mediaPacer.stderr);
console.log('PACKAGED_MEDIA_UDP_OK');
const timingApply=spawnSync(path.join(resources,'screensh-media-udp.exe'),['--audio-policy','apply',String(process.pid)],{windowsHide:true,encoding:'utf8',timeout:5000});
if(timingApply.status!==0)throw Error('Packaged audio timing helper failed');
const timingState=JSON.parse(timingApply.stdout);
if(timingState.applied){
  const token=`${timingState.pid}:${timingState.created}:${timingState.control}:${timingState.state}`;
  const restored=spawnSync(path.join(resources,'screensh-media-udp.exe'),['--audio-policy','restore',token],{windowsHide:true,encoding:'utf8',timeout:5000});
  if(restored.status!==0||!JSON.parse(restored.stdout).applied)throw Error('Packaged audio timing policy restoration failed');
}
console.log('PACKAGED_AUDIO_TIMING_OK');
const probe = `
  const { createRequire } = require('node:module');
  const load = createRequire(${JSON.stringify(manifest)});
  const fs = require('node:fs'), path = require('node:path'), root = path.dirname(${JSON.stringify(manifest)});
  for (const file of ['main/local-storage.cjs','main/saved-passwords.cjs','main/login-startup.cjs','main/capture-sources.js','renderer/ui.css','renderer/ui.js','renderer/app-presence.mjs','renderer/channel-sound-tracker.mjs',
    'renderer/chat.js','renderer/chat.css','renderer/chat-cache.mjs','renderer/chat-image-type.mjs','renderer/chat-markup.mjs','renderer/chat-video.mjs',
    'main/screen-obs-runtime.cjs','main/screen-obs-worker.cjs','main/network-config.cjs','main/virtual-address.cjs','main/easytier-settings.cjs','main/ipv6-network.cjs','main/member-routes.cjs','main/tunnel-forwarder.cjs','main/media-udp-pacer.cjs','main/audio-timing.cjs','main/realtime-policy.cjs','renderer/media-tunnel.mjs','renderer/easytier-options.mjs','renderer/easytier-settings.mjs','renderer/server-address.mjs','renderer/server-identity.mjs','renderer/server-info.mjs','renderer/voice-icons.mjs','assets/branding/icon.png','assets/branding/tray.png',
    'lolping/runtime.cjs','lolping/room.cjs','lolping/easytier.cjs','lolping/windows.cjs',
    'lolping/dist/main/core.cjs','lolping/dist/preload/overlay.cjs','lolping/dist/ui/preload.cjs','lolping/dist/settings-tools.mjs',
    'lolping/dist/renderer/overlay/index.html','lolping/dist/renderer/overlay/main.js','lolping/dist/renderer/overlay/main.css',
    'lolping/dist/renderer/panel/index.html','lolping/dist/renderer/panel/main.js','lolping/dist/renderer/panel/panel.css',
    'lolping/dist/renderer/text/index.html','lolping/dist/renderer/text/main.js','lolping/dist/renderer/text/text.css',
    'lolping/dist/renderer/ui/ready-countdown.webm','lolping/dist/renderer/ui/ready-accepted-intro.webm','lolping/dist/renderer/ui/ready-accepted-idle.webm','lolping/dist/renderer/ui/ready-declined.webm',
    'lolping/dist/renderer/ui/ready-intro.ogg','lolping/dist/renderer/ui/ready-countdown.ogg','lolping/dist/renderer/ui/ready-accepted-loop.ogg',
    'lolping/dist/renderer/ui/surrender-frame.png','lolping/NOTICE','lolping/vendor/LICENSE']) {
    if (!fs.existsSync(path.join(root,file))) throw new Error('Packaged app is missing '+file);
  }
  for (const file of ['main/auto-update.cjs','main/update-acceleration.cjs','renderer/update-acceleration-ui.mjs','main/pending-update.cjs','main/external-obs.cjs','main/external-obs-settings.cjs','main/obs-websocket.cjs','renderer/external-obs-ui.mjs']) {
    if (!fs.existsSync(path.join(root,file))) throw new Error('Packaged app is missing '+file);
  }
  load('./main/external-obs.cjs');
  load('./main/member-probe.cjs');
  load('./main/member-latency.cjs');
  load('./main/relay-publisher.cjs');
  if(!fs.existsSync(path.join(root,'renderer/relay-settings.mjs')))throw Error('Packaged relay settings are missing');
  load('./main/update-source.cjs');
  load('./main/update-cleanup.cjs');
  const incrementalPath=${JSON.stringify(path.resolve(__dirname,'../dist',`ScreenSh-${target}-Update.json`))};
  if(fs.existsSync(incrementalPath))load('./main/update-blocks.cjs').verifyInWorker({
    root:path.resolve(root,'../..'),pending:path.join(path.resolve(root,'../..'),'data/updates/pending'),
    raw:fs.readFileSync(incrementalPath),version:${JSON.stringify(target)}
  }).then(valid=>{if(!valid)throw Error('Packaged files do not match incremental manifest');console.log('PACKAGED_BLOCKS_WORKER_OK');}).catch(error=>{console.error(error);process.exitCode=1;});
  load('ws');
  console.log('PACKAGED_EXTERNAL_OBS_OK');
  console.log('PACKAGED_LOLPING_ASSETS_OK');
  load('./main/ipv6-network.cjs').createIpv6Network({platform:'win32',execute:(_exe,args,_options,done)=>{
    if(args[0]!=='ipv6'||args[1]!=='inspect')throw Error('Packaged IPv6 helper arguments are invalid');
    done(null,JSON.stringify({policyBlocked:false,adapters:[{name:'fixture',enabled:true}],addresses:[],failures:[]}));
  }}).inspect().then(result=>{if(result.code!=='no-address')throw Error('Packaged IPv6 script check failed');console.log('PACKAGED_IPV6_NATIVE_OK');}).catch(error=>{console.error(error);process.exitCode=1;});
  const { ObsEngine } = load('./main/obs-engine.js');
  const probePath = path.join(process.env.TEMP || process.cwd(),'screensh-installer-probe-'+process.pid);
  const engine = new ObsEngine(probePath,undefined,undefined,true);
  try {
    engine.init();
    const bin = path.dirname(load.resolve('obs-studio-node/package.json')).replace(path.sep+'app.asar'+path.sep, path.sep+'app.asar.unpacked'+path.sep);
    const isolated = load('./main/obs-host-path').prepareVoiceHost(bin, probePath);
    for (const vendor of ['nvenc','amf','qsv']) if (!fs.existsSync(path.join(path.dirname(isolated),'obs-'+vendor+'-test.exe'))) throw Error('Isolated OBS hardware probe is missing: '+vendor);
    if (!engine.osn.ServiceFactory.types().includes('whip_custom')) throw new Error('WHIP plugin is missing');
    console.log('PACKAGED_OBS_OK');
  } finally { engine.shutdown(); }
`;
const result = spawnSync(require('electron'), ['-e', probe], {
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true,
  encoding: 'utf8', timeout: 60000,
});
if (result.error || result.status !== 0 || !result.stdout.includes('PACKAGED_OBS_OK') || !result.stdout.includes('PACKAGED_IPV6_NATIVE_OK') || updateManifest.incremental&&!result.stdout.includes('PACKAGED_BLOCKS_WORKER_OK')) {
  throw result.error || new Error(`Packaged OBS failed: ${result.stderr || result.stdout}`);
}
console.log(result.stdout.trim());
if(hotfix){
  require('node:child_process').execFileSync(process.execPath,[path.resolve(__dirname,'../tests/integration/check-incremental-update.cjs'),'--hotfix'],{stdio:'inherit',windowsHide:true,timeout:120000});
  const powershell=path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
  require('node:child_process').execFileSync(powershell,['-NoProfile','-File',path.resolve(__dirname,'../tests/integration/check-portable-update.ps1'),'-Hotfix'],{stdio:'inherit',windowsHide:true,timeout:120000});
}
const bootstrapCheck=spawnSync(process.execPath,[path.resolve(__dirname,'../tests/integration/check-installer-bootstrap.cjs')],{env:process.env,windowsHide:true,encoding:'utf8',timeout:60000});
if(bootstrapCheck.error||bootstrapCheck.status!==0)throw bootstrapCheck.error||new Error('Installer shell-context bootstrap check failed: '+bootstrapCheck.stderr+bootstrapCheck.stdout);
console.log(bootstrapCheck.stdout.trim());
for(const args of [[],['--cross-version']]){
  const hotfixCheck=spawnSync(process.execPath,[path.resolve(__dirname,'../tests/integration/check-setup-hotfix.cjs'),...args],{windowsHide:true,encoding:'utf8',timeout:29000});
  if(hotfixCheck.error||hotfixCheck.status!==0)throw hotfixCheck.error||new Error('Silent hotfix upgrade check failed: '+hotfixCheck.stderr+hotfixCheck.stdout);
  console.log(hotfixCheck.stdout.trim());
}
const processCheck=spawnSync(process.execPath,[path.resolve(__dirname,'../tests/integration/check-installer-processes.cjs')],{env:process.env,windowsHide:true,encoding:'utf8',timeout:60000});
if(processCheck.error||processCheck.status!==0)throw processCheck.error||new Error('Installer process scope check failed: '+processCheck.stderr+processCheck.stdout);
console.log(processCheck.stdout.trim());
const pathCheck=spawnSync(process.execPath,[path.resolve(__dirname,'../tests/integration/check-installer-path.cjs')],{env:process.env,windowsHide:true,encoding:'utf8',timeout:30000});
if(pathCheck.error||pathCheck.status!==0)throw pathCheck.error||new Error('Installer interactive path check failed: '+pathCheck.stderr+pathCheck.stdout);
console.log(pathCheck.stdout.trim());
const rollbackCheck=spawnSync(process.execPath,[path.resolve(__dirname,'../tests/integration/check-setup-rollback.cjs')],{env:process.env,windowsHide:true,encoding:'utf8',timeout:120000});
if(rollbackCheck.error||rollbackCheck.status!==0)throw rollbackCheck.error||new Error('Full setup rollback check failed: '+rollbackCheck.stderr+rollbackCheck.stdout);
console.log(rollbackCheck.stdout.trim());
