import { observeWatchVisibility } from './live-playback.mjs';
import { createDirectTrackPlayout } from './direct-track-playout.mjs';

export class LocalScenePreview {
  constructor({ config, video, onConnected, onFailure }) {
    Object.assign(this, { config, video, onConnected, onFailure });
    this.id = crypto.randomUUID();
    this.native = this;
  }
  get connectionState() { return this.startedAt ? 'connected' : 'connecting'; }
  elapsed() { return this.startedAt ? (Date.now() - this.startedAt) / 1000 : 0; }
  pictureInPicture() {
    return document.pictureInPictureElement ? document.exitPictureInPicture() : this.video.requestPictureInPicture();
  }
  stats() { return this.playout?.stats(); }
  rows() {
    const stats = this.stats();
    return [
      ['播放路径', 'OBS 场景 · 编码前纹理'],
      ['实际分辨率', stats?.sourceWidth ? `${stats.sourceWidth} × ${stats.sourceHeight}` : '等待画面…'],
      ['已显示帧', stats?.displayed ?? 0],
    ];
  }
  async start() {
    const fail = error => { if (!this.closed) this.onFailure(error); };
    const playout = await createDirectTrackPlayout(this.video, {
      audioEnabled:false, onFailure:fail,
      onFrame:() => {
        if (this.closed || this.startedAt) return;
        this.startedAt = Date.now();
        this.onConnected();
      },
    });
    if (this.closed) { playout.close(); return; }
    this.playout = playout;
    let background = false;
    this.stopVisibility = observeWatchVisibility(this.video, value => { background = value; });
    this.onMessage = event => {
      const data = event.data;
      if (event.source !== window || data?.type !== 'screensh-native-direct-texture' ||
        data.id !== this.id || !(data.frame instanceof VideoFrame)) return;
      this.lastFrame = performance.now();
      if (background && this.startedAt) { data.frame.close(); return; }
      void playout.gpu(data.frame, data.due).catch(fail).finally(() => data.frame.close());
    };
    window.addEventListener('message', this.onMessage);
    this.unsubscribe = window.electronAPI.onNativeDirectEnded(({id,message}) => {
      if (id === this.id) fail(Error(message));
    });
    playout.start();
    await window.electronAPI.openLocalScenePreview(this.id, this.config);
    if (!this.closed) this.timer = setInterval(() => {
      if (this.lastFrame !== undefined && performance.now() - this.lastFrame > 8000)
        fail(Error('OBS 场景画面持续停滞'));
    }, 1000);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    if (this.onMessage) window.removeEventListener('message', this.onMessage);
    this.stopVisibility?.();
    this.unsubscribe?.();
    this.playout?.close();
    void window.electronAPI.closeLocalScenePreview(this.id).catch(console.error);
  }
}
