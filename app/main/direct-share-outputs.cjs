const { createDirectSharePublisher } = require('./direct-share-publisher.cjs');
const { createNativeDirectPublisher, canUseNativeDirectPublisher } = require('./native-direct-publisher.cjs');

function createDirectShareOutputs(engine, notify, forwarder) {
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
      if (!outputs.size && !externalObsPrepared && !webShareActive) {
        clearHealth();
        if (nativePub) { const pub = nativePub; nativePub = null; void pub.stop().catch(()=>{}); }
      }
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
    get active() { return outputs.size > 0 || externalObsPrepared || webShareActive; },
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
            nativePub ??= createNativeDirectPublisher({
              forwarder,
              previewPipe: engine.previewPipe,
              previewToken: engine.previewToken,
              onFallback(reason) {
                console.warn('[Native publisher] runtime fallback to OBS:', reason);
                nativeDisabled = true;
                fail(undefined, reason || '原生共享已切换回 OBS');
              },
            });
            const info = await nativePub.ensureStarted({...config, videoEncoder:encoder});
            if (output.stopping) return info;
            output.native = true;
            await nativePub.openPeer({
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
        nativePub ??= createNativeDirectPublisher({
          forwarder,
          previewPipe: engine.previewPipe,
          previewToken: engine.previewToken,
          onFallback(reason) {
            console.warn('[Native publisher] external OBS direct share interrupted:', reason);
            fail(undefined, reason || '外部 OBS 直连已中断');
          },
        });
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
      if (!nativePub?.active) {
        if (!config || !canUseNativeDirectPublisher(config)) {
          throw Error('当前编码或共享来源不支持直连网页分享补推');
        }
        nativePub ??= createNativeDirectPublisher({
          forwarder,
          previewPipe: engine.previewPipe,
          previewToken: engine.previewToken,
          onFallback(reason) {
            console.warn('[Native publisher] web share fallback:', reason);
            webShareActive = false;
            notify('web-share-whip-ended', { message: reason || '原生共享进程已退出' });
          },
        });
        try {
          await nativePub.ensureStarted(config);
        } catch (err) {
          const pub = nativePub;
          nativePub = null;
          await pub?.stop().catch(() => {});
          throw err;
        }
      }
      webShareActive = true;
      try {
        return await nativePub.openWhipRelay({
          id: '__web_share__',
          whipUrl,
          token,
          onEnd(message) {
            webShareActive = false;
            notify('web-share-whip-ended', { message });
          },
        });
      } catch (err) {
        webShareActive = false;
        if (!outputs.size && !externalObsPrepared && nativePub) {
          const pub = nativePub;
          nativePub = null;
          void pub.stop().catch(() => {});
        }
        throw err;
      }
    },
    async stopWebShareWhip() {
      webShareActive = false;
      if (!nativePub) return;
      await nativePub.closePeer('__web_share__').catch(() => {});
      if (!outputs.size && !externalObsPrepared && nativePub) {
        const pub = nativePub;
        nativePub = null;
        await pub.stop().catch(() => {});
      }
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
