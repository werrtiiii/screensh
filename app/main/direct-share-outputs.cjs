const { createDirectSharePublisher } = require('./direct-share-publisher.cjs');
const { createNativeDirectPublisher, canUseNativeDirectPublisher } = require('./native-direct-publisher.cjs');

const { randomUUID, randomBytes } = require('node:crypto');

function createDirectShareOutputs(engine, notify, forwarder, createPublisher = createNativeDirectPublisher) {
  const previewPipe = '\\\\.\\pipe\\screensh-native-' + randomUUID();
  const previewToken = Buffer.from(randomBytes(16).toString('hex'));
  let previewId, whip;

  function publisher() {
    if (nativePub) return nativePub;
    const pub = nativePub = createPublisher({
      forwarder, previewPipe, previewToken,
      onFallback(reason) {
        if (nativePub !== pub) return;
        nativePub = null;
        console.warn('[Native publisher]', reason);
        void pub.stop().catch(console.error);
        fail(undefined, reason);
        whip?.end(reason);
        if (webShareActive) {
          webShareActive = false;
          notify('web-share-whip-ended', {message:reason});
        }
      },
    });
    return pub;
  }
  async function releaseIdle() {
    if (outputs.size || externalObsPrepared || webShareActive || previewId || whip) return;
    clearHealth();
    const pub = nativePub;
    nativePub = null;
    await pub?.stop();
  }

  const outputs = new Map();
  let stopping, recovery, healthTimer, stalledSince, recoveryCount=0, fallbackEncoder;
  let nativePub, nativeDisabled = false, externalObsPrepared = false, webShareActive = false;
  const encoderFrames = new Map();
  function clearHealth() {
    clearInterval(healthTimer);
    healthTimer=undefined;
    stalledSince=undefined;
    encoderFrames.clear();
  }
  function pollEncoder() {
    const active=[...outputs.values()].filter(output=>!output.stopping);
    const counts=active.map(({id})=>[id,engine.outputFrameCount(id)]);
    const now=Date.now();
    if (!counts.length || counts.some(([,count])=>!Number.isFinite(count))) { stalledSince=undefined; return; }
    if (counts.some(([id,count])=>encoderFrames.get(id)!==count)) {
      encoderFrames.clear();
      for (const [id,count] of counts) encoderFrames.set(id,count);
      stalledSince=undefined;
      return;
    }
    stalledSince ??= now;
    if (now-stalledSince<6000 || recovery || stopping) return;
    recoveryCount++;
    const needsNegotiation=/-(av1|hevc)$/.test(active[0].encoder);
    if (recoveryCount===2 && !needsNegotiation) fallbackEncoder='x264';
    const needsCodecChange=recoveryCount===2 && needsNegotiation;
    const message=recoveryCount>=3 ? '共享编码器持续无输出，请停止后重新开始共享' : '共享编码器持续无输出，正在重新初始化';
    recovery=Promise.allSettled(active.map(output=>stopOutput(output.id))).then(()=>{
      if (stopping) return;
      if (needsCodecChange) notify('direct-share-encoder-fallback');
      for (const output of active)
        notify(output.local?'local-preview-ended':'direct-share-local-ended',{id:output.id,message});
    }).finally(()=>{ recovery=null; });
  }
  function stopOutput(id) {
    const output = outputs.get(id);
    if (!output) return Promise.resolve();
    return output.stopping ||= (async()=>{
      if (output.native && nativePub) {
        await nativePub.closePeer(id);
      } else if (output.publisher) {
        try { await engine.stopOutput(id); }
        finally { await output.publisher.close(); }
      }
      await output.started.catch(()=>{});
    })().finally(()=>{
      outputs.delete(id);
      return releaseIdle();
    });
  }
  function fail(id,message) {
    for (const output of outputs.values()) {
      if (output.stopping || (id && output.id !== id)) continue;
      notify(output.local?'local-preview-ended':'direct-share-local-ended',{id:output.id,message});
      void stopOutput(output.id).catch(console.error);
    }
  }
  return {
    get active() { return outputs.size > 0 || externalObsPrepared || webShareActive || !!previewId || !!whip; },
    get publishing() { return !!whip; },
    previewPipe, previewToken,
    async startPreview(id, config) {
      if (stopping || previewId) throw Error('本机预览无法启动');
      previewId = id;
      try { return await publisher().ensureStarted(config); }
      catch (error) { await this.stopPreview(id); throw error; }
    },
    async stopPreview(id) {
      if (previewId !== id) return;
      previewId = null;
      await releaseIdle();
    },
    async startWhip(config, whipUrl, onEnd) {
      if (stopping || whip) throw Error('共享正在启动或已启动');
      const session = whip = {
        id:randomUUID(),
        end(message) {
          if (session !== whip || !session.started) return;
          whip = null;
          onEnd(message);
          void releaseIdle().catch(console.error);
        },
      };
      const pub = publisher();
      try {
        const info = await pub.ensureStarted(config);
        if (session !== whip) throw Error('共享启动已取消');
        await pub.openWhipRelay({id:session.id, whipUrl, onEnd:session.end});
        if (session !== whip) throw Error('共享启动已取消');
        session.started = true;
        return info;
      } catch (error) {
        if (session === whip) whip = null;
        await releaseIdle();
        throw error;
      }
    },
    isExternalObsActive() { return externalObsPrepared; },
    isLocal(id) { return outputs.get(id)?.local === true; },
    isNativeActive() { return !!nativePub?.active; },
    updateBitrate(bitrate) {
      if (nativePub?.active) return nativePub.updateBitrate(bitrate);
      return engine.updateVideoBitrate(bitrate);
    },
    async start({ peer, config, virtualIp, noTun, local = false }) {
      if (recovery) await recovery;
      // The last output resets the shared OBS encoder. Finish its teardown before reusing it.
      const current=[...outputs.values()];
      if (current.length && current.every(output=>output.stopping))
        await Promise.allSettled(current.map(output=>output.stopping));
      if (stopping || outputs.has(peer.id)) throw Error('直连输出正在清理');
      if (recoveryCount>=3) throw Error('画面编码多次失败，共享已停止，请重新共享');
      const encoder=fallbackEncoder && !/-(av1|hevc)$/.test(config.videoEncoder) ? fallbackEncoder : config.videoEncoder || 'x264';
      const output = {id:peer.id,local,encoder,native:false};
      outputs.set(peer.id,output);
      output.started=(async()=>{
        const isObsSource = config?.sourceType === 'obs';
        if (isObsSource && (!externalObsPrepared || !nativePub?.active)) {
          throw Error('外部 OBS 直连未就绪');
        }
        const tryNative = isObsSource || (!nativeDisabled && !engine.outputs?.size && canUseNativeDirectPublisher({...config, videoEncoder:encoder}));
        if (tryNative) {
          try {
            const pub = publisher();
            const info = await pub.ensureStarted({...config, videoEncoder:encoder});
            if (output.stopping) return info;
            output.native = true;
            await pub.openPeer({
              peer, virtualIp, noTun,
              sendOffer: offer => notify(local ? 'local-preview-offer' : 'direct-share-local-offer', offer),
              onEnd: msg => fail(peer.id, local ? '本机预览连接中断' : (msg || '媒体连接已中断')),
            });
            return info;
          } catch (error) {
            if (isObsSource || !error?.fallback || output.stopping) throw error;
            console.warn('[Native publisher] falling back to OBS:', error.message);
            nativeDisabled = true;
            const pub = nativePub; nativePub = null;
            await pub?.stop().catch(()=>{});
          }
        }
        if (!healthTimer && engine.outputFrameCount) {
          healthTimer=setInterval(()=>{try{pollEncoder();}catch(error){console.error('[Direct encoder]',error.message);}},1000);
          healthTimer.unref?.();
        }
        const publisher=await createDirectSharePublisher({
          peer,virtualIp,noTun,forwarder,
          sendOffer:offer=>notify(local?'local-preview-offer':'direct-share-local-offer',offer),
          onEnd:()=>fail(peer.id,local?'本机预览连接中断':'媒体连接已中断'),
        });
        if (output.stopping) {await publisher.close();return;}
        output.publisher=publisher;
        return engine.startOutput(peer.id,{...config,videoEncoder:encoder},publisher.url);
      })();
      try { return await output.started; }
      catch(error){await stopOutput(peer.id);throw error;}
    },
    async prepareExternalObs(config, startExternalObs) {
      if (!canUseNativeDirectPublisher(config)) throw Error('当前环境不支持外部 OBS 直连');
      externalObsPrepared = true;
      let obsResult;
      try {
        publisher();
        const readyInfo = await nativePub.ensureStarted(config, {
          onWhipReady: async whipUrl => {
            obsResult = await startExternalObs(whipUrl);
          },
        });
        return { ...readyInfo, ...(obsResult || {}) };
      } catch (error) {
        externalObsPrepared = false;
        const pub = nativePub;
        nativePub = null;
        await pub?.stop().catch(() => {});
        throw error;
      }
    },
    setObsHdrReference(reference) {
      if (externalObsPrepared) nativePub?.setObsHdrReference(reference);
    },
    accept(payload){
      const output = outputs.get(payload.id);
      if (output?.native && nativePub) void nativePub.acceptPeer(payload);
      else output?.publisher?.accept(payload);
    },
    async startWebShareWhip({ whipUrl, token, config }) {
      if (stopping) throw Error('直连输出正在清理');
      if (!nativePub && (!config || !canUseNativeDirectPublisher(config)))
        throw Error('当前编码或共享来源不支持直连网页分享补推');
      if (webShareActive) throw Error('网页分享已启动');
      webShareActive = true;
      const pub = publisher();
      try {
        await pub.ensureStarted(config);
        if (!webShareActive || nativePub !== pub) throw Error('网页分享已取消');
        return await pub.openWhipRelay({
          id: '__web_share__', whipUrl, token,
          onEnd(message) {
            webShareActive = false;
            notify('web-share-whip-ended', { message });
            void releaseIdle().catch(console.error);
          },
        });
      } catch (err) {
        webShareActive = false;
        await releaseIdle();
        throw err;
      }
    },
    async stopWebShareWhip() {
      webShareActive = false;
      await nativePub?.closePeer('__web_share__');
      await releaseIdle();
    },
    requestWebShareKeyframe() {
      if (!webShareActive || !nativePub?.active) return false;
      return nativePub.requestKeyframe();
    },
    fail,
    stopOutput,
    stop() {
      clearHealth();
      fallbackEncoder=undefined;
      nativeDisabled=false;
      externalObsPrepared=false;
      webShareActive=false;
      recoveryCount=0;
      whip = previewId = null;
      const pub = nativePub;
      nativePub = null;
      return stopping ||= Promise.allSettled([...outputs.keys()].map(stopOutput).concat(pub ? [pub.closePeer('__web_share__').catch(() => {}).then(() => pub.stop())] : [])).then(results=>{
        const errors=results.filter(result=>result.status==='rejected').map(result=>result.reason);
        if (errors.length) throw new AggregateError(errors,errors.map(error=>error.message).join('；'));
      }).finally(()=>{stopping=null;});
    },
  };
}
module.exports = { createDirectShareOutputs };
