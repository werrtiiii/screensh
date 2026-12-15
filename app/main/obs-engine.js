const path = require('path');
const fs = require('fs');
const C = require('./obs-constants');

class ObsEngine {
  constructor(dataPath, onFailure = () => {}, publishUrl = 'http://127.0.0.1:8889/live/whip', isolatedHost = false) {
    this.dataPath = dataPath; this.onFailure = onFailure;
    this.publishUrl = publishUrl; this.isolatedHost = isolatedHost;
    this.resources = []; this.outputs = new Map(); this.initialized = false; this.hosted = false;
  }
  init() {
    clearTimeout(this.idleTimer);
    if (this.initialized) return;
    // Load lazily so a missing native dependency does not prevent the UI opening.
    const o = this.osn = require('obs-studio-node');
    const bin = path.dirname(require.resolve('obs-studio-node/package.json'))
      .replace(/([\\/])app\.asar(?=[\\/])/, '$1app.asar.unpacked');
    fs.mkdirSync(this.dataPath, { recursive: true });
    try {
      if (this.isolatedHost) {
        // OBS IPC.host replaces hosts with the same executable name. Give the
        // microphone its own host identity so it cannot kill screen capture.
        const { prepareVoiceHost } = require('./obs-host-path');
        o.NodeObs.IPC.setServerPath(prepareVoiceHost(bin, this.dataPath), bin);
      }
      const oldCompatibility = process.env.__COMPAT_LAYER;
      let code;
      try {
        // The bundled OBS host lacks DPI awareness: WGC otherwise crops physical
        // window pixels to virtualized dimensions on scaled Windows displays.
        process.env.__COMPAT_LAYER = `${oldCompatibility || ''} HIGHDPIAWARE`.trim();
        code = o.NodeObs.IPC.host(`screensh-${process.pid}-${Date.now()}`);
      } finally {
        if (oldCompatibility === undefined) delete process.env.__COMPAT_LAYER;
        else process.env.__COMPAT_LAYER = oldCompatibility;
      }
      if (code !== 0) throw new Error(`OBS IPC 启动失败：${code}`);
      this.hosted = true;
      o.NodeObs.SetWorkingDirectory(bin);
      const result = o.NodeObs.OBS_API_initAPI('zh-CN', this.dataPath.replace(/\\/g, '/'), '1.0.0', '');
      if (result !== 0) throw new Error(`OBS 初始化失败：${result}`);
      this.initialized = true;
      o.Global.multipleRendering = false;
      o.AudioFactory.legacySettings = { sampleRate: 48000, speakers: C.Stereo };
      // legacySettings does not reset the live audio context in this binding.
      if (this.isolatedHost) o.AudioFactory.audioContext = { sampleRate: 48000, speakers: C.Stereo };
    } catch (error) { this.shutdown(); throw error; }
  }
  own(value, dispose) { this.resources.push(() => dispose(value)); return value; }
  scheduleIdleShutdown() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (!this.outputs.size) this.shutdown();
    }, 30000);
    this.idleTimer.unref?.();
  }
  createSource(config) {
    if (['voice', 'accompaniment'].includes(config.sourceType)) return this.osn.InputFactory.create('color_source_v3', `voice-canvas-${Date.now()}`, { width: 16, height: 16, color: 0xff000000 });
    if (config.sourceType === 'window') {
      return this.osn.InputFactory.create('window_capture', `window-${Date.now()}`, {
        window: config.sourceId, method: 2, priority: 0, cursor: true, capture_audio: false,
      });
    }
    const settings = typeof config.sourceId === 'string' ? { monitor_id: config.sourceId } : { monitor: config.sourceId };
    settings.method = { auto: 0, dxgi: 1, wgc: 2 }[config.captureMethod || 'auto'];
    if (settings.method === undefined) throw new Error('整屏采集方式无效');
    return this.osn.InputFactory.create('monitor_capture', `screen-${Date.now()}`, settings);
  }
  async start(config) {
    if(this.pendingStop)await this.pendingStop;
    if (this.outputs.size) throw new Error('OBS 正在共享');
    return this.startOutput('main',config,this.publishUrl);
  }
  get streaming() { return [...this.outputs.values()].find(output=>output.started&&!output.stopping)?.stream ?? null; }
  async prepare(config) {
    this.init();
    const generation = this.generation = (this.generation || 0) + 1;
    const o = this.osn;
    let width = config.resolution === 'auto' ? 1920 : Number(config.resolution.split('x')[0]);
    let height = config.resolution === 'auto' ? 1080 : Number(config.resolution.split('x')[1]);
    const video = this.own(o.VideoFactory.create(), v => v.destroy());
    const videoSettings = {
      fpsNum: config.frameRate, fpsDen: 1, baseWidth: width, baseHeight: height,
      outputWidth: width - width % 2, outputHeight: height - height % 2,
      outputFormat: C.NV12, colorspace: C.CS709,
      range: C.Partial, scaleType: C.Bicubic, fpsType: C.CommonFPS,
    };
    video.video = videoSettings;
    const source = this.own(this.createSource(config), s => s.release());
    if (config.sourceType === 'window' && config.shareAudio && !o.InputFactory.types().includes('wasapi_process_output_capture')) {
      throw new Error('当前系统或 OBS 不支持程序声音采集，请关闭共享声音后重试');
    }
    const scene = this.own(o.SceneFactory.create(`share-${Date.now()}`), s => s.release());
    // Remove the scene item before releasing sources so capture is deactivated.
    const item = this.own(scene.add(source), item => item.remove());
    item.video = video;
    item.visible = true;
    item.streamVisible = true;
    let resizeFilter;
    // Fit the entire source into a stable output canvas, preserving aspect ratio.
    const fit = () => {
      if (!(source.width > 0 && source.height > 0)) return;
      const scale = Math.min(width / source.width, height / source.height);
      item.transformInfo = {
        pos: { x: (width - source.width * scale) / 2, y: (height - source.height * scale) / 2 },
        rot: 0, scale: { x: scale, y: scale }, alignment: 5,
        boundsType: 0, boundsAlignment: 0, bounds: { x: 0, y: 0 },
      };
      // Keep the binding's individual transform properties in sync as well.
      item.scale = { x: scale, y: scale };
      item.position = { x: (width - source.width * scale) / 2, y: (height - source.height * scale) / 2 };
    };
    fit();
    o.Global.setOutputSource(0, scene);
    {
      for (let i = 0; i < 20 && !(source.width > 0 && source.height > 0); i++) {
        await new Promise(resolve => setTimeout(resolve, 100));
        if (generation !== this.generation) throw new Error('共享已取消');
      }
      if (!(source.width > 0 && source.height > 0) && config.sourceType !== 'window') {
        throw new Error('无法读取显示器尺寸。请在“屏幕共享设置”中把整屏采集方式改为 WGC 或自动后重试；锁屏或远程桌面断开也会导致此问题');
      }
      if (config.resolution === 'auto' && source.width > 0 && source.height > 0) {
        width = source.width; height = source.height;
        video.video = { ...videoSettings, baseWidth: width, baseHeight: height, outputWidth: width - width % 2, outputHeight: height - height % 2 };
      }
      fit();
    }
    // Keep the encoded canvas stable while fitting window resizes into it.
    if (config.sourceType === 'window') {
      let lastWidth = source.width, lastHeight = source.height;
      item.visible = source.width > 0 && source.height > 0;
      const timer = setInterval(() => {
        const hasFrame = source.width > 0 && source.height > 0;
        if (item.visible !== hasFrame) item.visible = hasFrame;
        if (hasFrame && (source.width !== lastWidth || source.height !== lastHeight)) {
          lastWidth = source.width; lastHeight = source.height; fit();
        }
      }, 250);
      timer.unref?.(); this.own(timer, clearInterval);
    }
    if (config.sourceType === 'voice') {
      const mic = this.own(o.InputFactory.create('wasapi_input_capture', `microphone-${Date.now()}`, {
        device_id: config.microphoneId || 'default',
        // Use OBS timestamps instead of the capture device's timestamps.
        use_device_timing: false,
      }), s => s.release());
      // This bundled binding reads back zero after assigning mic.volume = 1.
      // Use the native fader's linear multiplier and verify unity gain.
      const fader = this.own(o.FaderFactory.create(0), f => { f.detach(); f.destroy(); });
      fader.attach(mic); fader.mul = 1;
      if (Math.abs(mic.volume - 1) > 0.001) throw new Error('OBS 麦克风音量初始化失败');
      mic.muted = false; mic.audioMixers = 1;
      o.Global.setOutputSource(1, mic);
      if (process.env.SCREENSH_VOICE_DEBUG === '1') console.log('MIC_CONFIG', JSON.stringify({ settings: mic.settings, muted: mic.muted, enabled: mic.enabled, volume: mic.volume, mixers: mic.audioMixers, audio: o.AudioFactory.audioContext, legacy: o.AudioFactory.legacySettings }));
    } else if (config.sourceType === 'accompaniment') {
      const processAudio = config.sourceId !== '__system__';
      if (processAudio && !o.InputFactory.types().includes('wasapi_process_output_capture')) throw new Error('当前系统不支持程序音频采集，请选择全部音源或更新 Windows');
      const audio = this.own(o.InputFactory.create(processAudio ? 'wasapi_process_output_capture' : 'wasapi_output_capture', `accompaniment-${Date.now()}`, processAudio ? { window: config.sourceId, priority: 0 } : { device_id: 'default', use_device_timing: false }), s => s.release());
      const fader = this.own(o.FaderFactory.create(0), f => { f.detach(); f.destroy(); }); fader.attach(audio); fader.mul = 1;
      audio.muted = false; audio.audioMixers = 1; o.Global.setOutputSource(1, audio);
    } else if (config.shareAudio) {
      // Keep window audio isolated from desktop loopback. Never fall back to system audio.
      const isWindow = config.sourceType === 'window';
      const audio = this.own(o.InputFactory.create(isWindow ? 'wasapi_process_output_capture' : 'wasapi_output_capture', `audio-${Date.now()}`, isWindow ? { window: config.sourceId, priority: 0 } : { device_id: 'default' }), s => s.release());
      o.Global.setOutputSource(1, audio);
    }
    const { recommendedVideoBitrate } = await import('../renderer/video-bitrate.mjs');
    if (generation !== this.generation) throw new Error('共享已取消');
    const bitrate = config.maxBitrate || recommendedVideoBitrate(width, height, config.frameRate);
    return {video,result:{width,height,bitrate}};
  }
  prepareEncoders(config, bitrate) {
    const o = this.osn;
    if (!o.ServiceFactory.types().includes('whip_custom')) throw new Error('当前 OBS 不包含 WHIP 服务插件');
    const shareAudio = config.shareAudio !== false;
    const encoder = config.videoEncoder || 'x264';
    const { createVideoEncoder } = require('./video-encoder');
    const ve = this.own(createVideoEncoder(o.VideoEncoderFactory, encoder,
      require('./video-encoding.cjs').videoEncoderSettings(encoder, bitrate, config.frameRate), `screen-${Date.now()}`), e => e.release());
    this.videoEncoder = ve;
    const ae = this.own(o.AudioEncoderFactory.create(shareAudio ? 'ffmpeg_opus' : 'ffmpeg_aac', `${shareAudio ? 'opus' : 'silent-audio-shim'}-${Date.now()}`), e => e.release());
    ae.bitrate = config.audioBitrate;
    return {ve,ae};
  }
  checkVideoEncoder(encoder) {
    this.init();
    const { createVideoEncoder } = require('./video-encoder');
    const value = createVideoEncoder(this.osn.VideoEncoderFactory,encoder,
      require('./video-encoding.cjs').videoEncoderSettings(encoder,1500,30),`check-${Date.now()}`);
    value.release();
    return true;
  }
  async startPreview(id, config) {
    if (this.pendingStop) await this.pendingStop;
    if (this.preview) throw Error('已有本机画面订阅');
    this.preview = id;
    try {
      const {result} = await (this.preparing ||= this.prepare(config));
      if (this.preview !== id) throw Error('本机预览已取消');
      return result;
    } catch (error) {
      await this.stopPreview(id);
      throw error;
    }
  }
  async stopPreview(id) {
    if (this.preview !== id) return;
    this.preview = null;
    if (!this.outputs.size) this.releaseCapture();
  }
  async startOutput(id,config,url) {
    if (this.pendingStop) await this.pendingStop;
    if (this.outputs.has(id)) throw Error('OBS 输出已存在');
    const output = {};
    this.outputs.set(id,output);
    try {
      const {video,result} = await (this.preparing ||= this.prepare(config));
      if (this.outputs.get(id) !== output || output.stopping) throw Error('OBS 推流已取消');
      const o = this.osn;
      const {ve,ae} = this.encoders ??= this.prepareEncoders(config, result.bitrate);
      const settings = {server:url,video_only:config.shareAudio === false};
      if (id === '__web_share__') settings.bearer_token = config.webShareToken;
      const service = output.service = o.ServiceFactory.create('whip_custom',`whip-${id}-${Date.now()}`,settings);
      const stream = output.stream = o.SimpleStreamingFactory.create();
      stream.service = service; stream.video = video; stream.videoEncoder = ve; stream.audioEncoder = ae;
      if (id !== 'main') {
        const reconnect = o.ReconnectFactory.create();
        reconnect.enabled = false;
        stream.reconnect = reconnect;
      }
      await new Promise((resolve,reject)=>{
        const done = error => { clearTimeout(timer); output.cancel = null; error ? reject(error) : resolve(); };
        const timer = setTimeout(()=>done(Error('OBS 推流启动超时')),15000);
        output.cancel = () => done(Error('OBS 推流已取消'));
        stream.signalHandler = signal => {
          console.log('[OBS]',signal);
          if (signal.signal === 'start') { output.started = true; done(); }
          if (signal.signal === 'stop') {
            output.stopped = true; output.drained?.();
            const message = signal.error || `OBS 推流已停止 (${signal.code})`;
            if (!output.started) done(Error(message));
            else if (!output.stopping) this.onFailure(message,id);
          }
        };
        try { stream.start(); } catch (error) { output.stopped = true; done(error); }
      });
      return result;
    } catch (error) {
      await this.stopOutput(id);
      throw error;
    }
  }
  stopOutput(id) {
    const output = this.outputs.get(id);
    if (!output) return Promise.resolve();
    if (output.stopping) return output.stopping;
    output.stopping = (async()=>{
      await this.preparing?.catch(()=>{});
      output.cancel?.();
      // WHIP DELETE can run while native OBS drains its network thread.
      if (output.stream&&!output.stopped) await new Promise(resolve=>{
        const done=()=>{clearTimeout(timer);output.drained=null;resolve();};
        const timer=setTimeout(done,8000);
        output.drained=done;
        try { output.stream.stop(true); } catch { done(); }
      });
      await new Promise(resolve=>setImmediate(resolve));
      if (this.outputs.get(id) !== output) return;
      this.outputs.delete(id);
      this.destroyOutput(output);
      if (!this.outputs.size && !this.preview) this.releaseCapture();
    })();
    return output.stopping;
  }
  stopAndWait() {
    return this.pendingStop ||= Promise.all([...this.outputs.keys()].map(id=>this.stopOutput(id))
      .concat(this.preview ? this.stopPreview(this.preview) : []))
      .finally(()=>{this.pendingStop=null;});
  }
  stats() {
    if (!this.streaming || !this.videoEncoder) return null;
    return { encoder: this.videoEncoder.id, configuredBitrate: this.videoEncoder.settings.bitrate,
      outputFrames: this.streaming.totalFrames, droppedFrames: this.streaming.droppedFrames,
      renderFrames: this.osn.Global.totalFrames, laggedFrames: this.osn.Global.laggedFrames,
      fps: this.osn.Global.currentFrameRate };
  }
  updateVideoBitrate(bitrate) {
    if (!this.videoEncoder || !this.streaming) throw Error('直连视频编码器尚未启动');
    this.videoEncoder.update({ ...this.videoEncoder.settings, bitrate });
    return this.videoEncoder.settings.bitrate === bitrate;
  }
  outputFrameCount(id) {
    const output=this.outputs.get(id);
    return output?.started && !output.stopping && !output.stopped ? output.stream?.totalFrames : undefined;
  }
  stop() {
    for (const output of this.outputs.values()) {
      output.cancel?.();
      this.destroyOutput(output);
    }
    this.outputs.clear();
    this.preview = null;
    this.releaseCapture();
  }
  destroyOutput(output) {
    if (output.stream) {
      try { if (!output.stopped && !output.stopping) output.stream.stop(true); } catch (e) { console.error('[OBS cleanup]',e.message); }
      try { this.osn.SimpleStreamingFactory.destroy(output.stream); } catch (e) { console.error('[OBS cleanup]',e.message); }
    }
    if (output.service) try { this.osn.ServiceFactory.destroy(output.service); } catch (e) { console.error('[OBS cleanup]',e.message); }
  }
  releaseCapture() {
    this.generation = (this.generation||0)+1;
    this.preparing = null;
    this.encoders = null;
    const o = this.osn;
    this.videoEncoder = null;
    const attempt = fn => { try { fn(); } catch (e) { console.error('[OBS cleanup]', e.message); } };
    if (this.initialized) for (const channel of [0, 1]) attempt(() => o.Global.setOutputSource(channel, null));
    while (this.resources.length) attempt(this.resources.pop());
    if (this.initialized) this.scheduleIdleShutdown();
  }
  shutdown() {
    this.stop();
    clearTimeout(this.idleTimer);
    if (this.hosted) {
      try { this.osn.NodeObs.OBS_service_removeCallback(); } catch {}
      try { this.osn.NodeObs.IPC.disconnect(); } catch {}
    }
    this.hosted = this.initialized = false;
  }
}
module.exports = { ObsEngine };

