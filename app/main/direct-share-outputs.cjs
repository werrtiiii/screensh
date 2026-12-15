const { createDirectSharePublisher } = require('./direct-share-publisher.cjs');
const { createNativeDirectPublisher, canUseNativeDirectPublisher, useLegacyPublisher, isQsv, missingQsv, probeEncoder } = require('./native-direct-publisher.cjs');

const { randomUUID, randomBytes } = require('node:crypto');

function createDirectShareOutputs(engine, notify, forwarder, {
  createPublisher = createNativeDirectPublisher, legacy = useLegacyPublisher(),
  registeredEncoders, available = canUseNativeDirectPublisher, logFallback = event => console.warn('[Publisher fallback]',JSON.stringify(event)),
} = {}) {
  const previewPipe = '\\\\.\\pipe\\screensh-native-' + randomUUID();
  const previewToken = Buffer.from(randomBytes(16).toString('hex'));
  let preview, whip, web, draining, fallback;
  const webId = '__web_share__';
  const interrupted = '画面暂时中断，正在重新连接';
  const unavailable = '共享画面启动失败，请检查共享来源或更换编码方式后重试';

  // Latch the decision until stop(), including gaps between direct viewer retries.
  function useObs(reason, pub) {
    if (fallback) return;
    fallback = {reason:String(reason).slice(0,600), nativeEncoder:pub?.actualEncoder || null, paths:new Set(), reconnect:new Map()};
    if (pub && nativePub === pub) {
      nativePub = null;
      draining = pub.stop().catch(console.error);
    }
    for (const session of [whip,web]) {
      if (session?.started) void session.startObs().catch(() => session.end(unavailable));
    }
    // Negotiated direct peers need a fresh offer from the OBS adapter.
    for (const output of outputs.values()) {
      if (!output.native || output.stopping) continue;
      // Wait for the new offer to learn which encoder OBS actually opened.
      fallback.reconnect.set(output.local?'encoded-preview':'direct',output.config);
      fail(output.id,interrupted);
    }
    if (preview?.native) {
      const ready = startObsPreview(preview);
      if (preview.reopen) preview.reopen(ready);
      else void ready.catch(console.error);
    }
  }
  function record(path, config, actualEncoder, error) {
    if (!fallback || fallback.paths.has(path)) return;
    fallback.paths.add(path);
    fallback.reconnect.delete(path);
    logFallback({path,reason:fallback.reason,requestedEncoder:config.videoEncoder || 'x264',
      nativeEncoder:fallback.nativeEncoder,actualEncoder:actualEncoder || null,
      ...(error ? {error:error.message} : {})});
  }
  async function startObs(path,config,start) {
    try {
      const result = await start();
      record(path,config,result?.actualEncoder);
      return result;
    } catch (error) {
      if (!fallback) throw error;
      record(path,config,null,error);
      throw Error(unavailable);
    }
  }

  async function nativeCapture(config, current, publishing = false) {
    if (legacy || fallback) return null;
    let pub;
    try {
      const encoder = config.videoEncoder;
      if (await missingQsv(encoder,registeredEncoders)) throw Error('FFmpeg encoder not registered: ' + encoder);
      if (!current()) throw Error('共享已取消');
      if (!available(config))
        throw Error('Native publisher unavailable');
      if (publishing && /-(av1|hevc)$/.test(encoder))
        config = {...config,videoEncoder:await probeEncoder(encoder)};
      if (!current() || fallback) return null;
      pub = getNativePublisher();
      const info = await pub.ensureStarted(config);
      return pub === nativePub ? {pub,info} : null;
    } catch (error) {
      if (!current()) throw Error('共享已取消');
      useObs(error.message,pub || nativePub);
      return null;
    }
  }

  function getNativePublisher() {
    if (nativePub) return nativePub;
    const pub = nativePub = createPublisher({
      forwarder, previewPipe, previewToken,
      onFallback(reason) {
        if (nativePub !== pub) return;
        if (externalObsPrepared) {
          console.warn('[External OBS]',reason);
          nativePub = null;
          draining = pub.stop().catch(console.error);
          fail(undefined,'外部 OBS 连接已断开');
          web?.end(interrupted);
          return;
        }
        useObs(reason,pub);
      },
    });
    return pub;
  }
  async function startObsPreview(session) {
    await draining;
    if (preview !== session) throw Error('本机预览已取消');
    session.obs = true;
    return startObs('raw-preview',session.config,()=>engine.startPreview(session.id,session.config));
  }

  async function releaseIdle() {
    if (outputs.size || externalObsPrepared || web || preview || whip) return;
    clearHealth();
    const pub = nativePub;
    nativePub = null;
    await Promise.all([pub?.stop(),draining]);
  }

  const outputs = new Map();
  let stopping, recovery, healthTimer, stalledSince, recoveryCount=0, fallbackEncoder;
  let nativePub, externalObsPrepared = false;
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
    const allowSoftware=recoveryCount===2 && !isQsv(active[0].encoder);
    if (allowSoftware && !needsNegotiation) fallbackEncoder='x264';
    const needsCodecChange=allowSoftware && needsNegotiation;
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
    if (web?.obs && (!id || id===webId)) {
      console.warn('[OBS web publisher]',message);
      web.end(unavailable);
      void engine.stopOutput(webId).catch(console.error);
      if (id) return;
    }
    if (whip?.obs && (!id || id==='main')) {
      console.warn('[OBS publisher]',message);
      whip.end(unavailable);
      return;
    }
    if (fallback && message !== interrupted) {
      console.warn('[OBS direct publisher]',message);
      message = '画面连接已中断';
    }
    for (const output of outputs.values()) {
      if (output.stopping || (id && output.id !== id)) continue;
      notify(output.local?'local-preview-ended':'direct-share-local-ended',{id:output.id,message});
      void stopOutput(output.id).catch(console.error);
    }
  }
  async function startWhipSession(config, whipUrl, onEnd, token) {
    const bridge = !!token;
    if (stopping || (bridge ? web : whip)) throw Error('共享正在启动或已启动');
    const current = () => session === (bridge ? web : whip);
    const detach = () => { if (bridge) web = null; else whip = null; };
    const session = {
      id:bridge ? webId : randomUUID(),
      end(message) {
        if (!current()) return;
        detach();
        if (session.started) onEnd(message);
        void releaseIdle().catch(console.error);
      },
      startObs() {
        // Drain WHIP DELETE before republishing on the same path and lease.
        return session.takeover ||= (async()=>{
          await draining;
          if (bridge) await whip?.takeover;
          if (!current()) throw Error('共享已取消');
          session.obs = true;
          if (bridge) return startObs('web',config,()=>
            engine.startOutput(webId,{...config,webShareToken:token},whipUrl));
          engine.publishUrl = whipUrl;
          return startObs(config.videoRelay?'relay':'local',config,()=>engine.start(config));
        })();
      },
    };
    if (bridge) web = session;
    else whip = session;
    try {
      const capture = externalObsPrepared && nativePub ? {pub:nativePub}
        : await nativeCapture(config,current,true);
      if (!current()) throw Error('共享启动已取消');
      if (capture) {
        try { await capture.pub.openWhipRelay({id:session.id, whipUrl, token, onEnd:session.end}); }
        catch (error) {
          if (!current() || externalObsPrepared) throw error;
          if (error.fallback) useObs(error.message,capture.pub);
          if (!fallback) throw error;
        }
      }
      const info = capture && !fallback ? capture.info : await session.startObs();
      if (!current()) throw Error('共享启动已取消');
      session.started = true;
      return bridge ? true : info;
    } catch (error) {
      if (current()) detach();
      await releaseIdle();
      throw error;
    }
  }
  return {
    get active() { return outputs.size > 0 || externalObsPrepared || !!web || !!preview || !!whip; },
    get publishing() { return !!whip; },
    get previewPipe() { return preview?.obs ? engine.previewPipe : previewPipe; },
    get previewToken() { return preview?.obs ? engine.previewToken : previewToken; },
    async startPreview(id, config, reopen) {
      if (stopping || preview) throw Error('本机预览无法启动');
      const session = preview = {id,config,reopen};
      try {
        const capture = await nativeCapture(config,()=>preview===session);
        if (capture) { session.native = true; return capture.info; }
        return await startObsPreview(session);
      } catch (error) { await this.stopPreview(id); throw error; }
    },
    async stopPreview(id) {
      if (preview?.id !== id) return;
      const session = preview;
      preview = null;
      if (session.obs) await engine.stopPreview(id);
      await releaseIdle();
    },
    startWhip: (config,whipUrl,onEnd) => startWhipSession(config,whipUrl,onEnd),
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
      const output = {id:peer.id,local,encoder,config,native:false};
      outputs.set(peer.id,output);
      output.started=(async()=>{
        const isObsSource = config?.sourceType === 'obs';
        if (isObsSource && (!externalObsPrepared || !nativePub?.active)) {
          throw Error('外部 OBS 直连未就绪');
        }
        const capture = isObsSource
          ? {pub:nativePub,info:await nativePub.ensureStarted(config)}
          : await nativeCapture({...config,videoEncoder:encoder},()=>!output.stopping && !stopping);
        if (capture) {
          const {pub,info} = capture;
          if (output.stopping) return info;
          try {
            await pub.openPeer({
              peer, virtualIp, noTun,
              sendOffer: offer => notify(local ? 'local-preview-offer' : 'direct-share-local-offer', offer),
              onEnd: msg => fail(peer.id, local ? '本机预览连接中断' : (msg || '媒体连接已中断')),
            });
            if (output.stopping) { await pub.closePeer(peer.id); return; }
            if (!fallback) { output.native = true; return info; }
          } catch (error) {
            if (isObsSource || output.stopping) throw error;
            if (error.fallback) useObs(error.message,pub);
            if (!fallback) throw error;
          }
        }
        await draining;
        if (output.stopping || stopping) return;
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
        return startObs(local?'encoded-preview':'direct',config,
          ()=>engine.startOutput(peer.id,{...config,videoEncoder:encoder},publisher.url));
      })();
      try { return await output.started; }
      catch(error){await stopOutput(peer.id);throw error;}
    },
    async prepareExternalObs(config, startExternalObs) {
      if (!canUseNativeDirectPublisher(config)) throw Error('当前环境不支持外部 OBS 直连');
      externalObsPrepared = true;
      let obsResult;
      try {
        const readyInfo = await getNativePublisher().ensureStarted(config, {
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
      if (!token || (!config && !externalObsPrepared)) throw Error('当前无法启动网页分享推流');
      return startWhipSession(config,whipUrl,message=>notify('web-share-whip-ended',{message}),token);
    },
    async stopWebShareWhip() {
      const session = web;
      web = null;
      if (session?.obs) await engine.stopOutput(webId);
      else await nativePub?.closePeer(webId);
      await releaseIdle();
    },
    requestWebShareKeyframe() {
      if (!web || !nativePub?.active) return false;
      return nativePub.requestKeyframe();
    },
    fail,
    stopOutput,
    stop() {
      clearHealth();
      fallbackEncoder=undefined;
      externalObsPrepared=false;
      recoveryCount=0;
      const session = whip, raw = preview, bridge = web;
      // A viewer may leave before renegotiating. Keep the original failure
      // even when no replacement encoder ever opened.
      if (fallback) for (const [path,config] of fallback.reconnect) record(path,config,null);
      whip = web = preview = fallback = null;
      const pub = nativePub;
      nativePub = null;
      return stopping ||= Promise.allSettled([
        ...[...outputs.keys()].map(stopOutput), draining, pub?.stop(),
        session?.obs || bridge?.obs ? engine.stopAndWait() : raw?.obs ? engine.stopPreview(raw.id) : undefined,
        session?.takeover?.catch(()=>{}), bridge?.takeover?.catch(()=>{}),
      ]).then(results=>{
        const errors=results.filter(result=>result.status==='rejected').map(result=>result.reason);
        if (errors.length) throw new AggregateError(errors,errors.map(error=>error.message).join('；'));
      }).finally(()=>{stopping=null;});
    },
  };
}
module.exports = { createDirectShareOutputs };
