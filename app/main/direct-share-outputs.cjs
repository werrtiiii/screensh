const { createDirectSharePublisher } = require('./direct-share-publisher.cjs');

function createDirectShareOutputs(engine, notify, forwarder) {
  const outputs = new Map();
  let stopping, recovery, healthTimer, stalledSince, recoveryCount=0, fallbackEncoder;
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
    const av1=active[0].encoder.endsWith('-av1');
    if (recoveryCount===2 && !av1) fallbackEncoder='x264';
    const needsCodecChange=recoveryCount===2 && av1;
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
      if (output.publisher) {
        try { await engine.stopOutput(id); }
        finally { await output.publisher.close(); }
      }
      await output.started.catch(()=>{});
    })().finally(()=>{
      outputs.delete(id);
      if (!outputs.size) clearHealth();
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
    get active() { return outputs.size>0; },
    isLocal(id) { return outputs.get(id)?.local === true; },
    async start({ peer, config, virtualIp, noTun, local = false }) {
      if (recovery) await recovery;
      // The last output resets the shared OBS encoder. Finish its teardown before reusing it.
      const current=[...outputs.values()];
      if (current.length && current.every(output=>output.stopping))
        await Promise.allSettled(current.map(output=>output.stopping));
      if (stopping || outputs.has(peer.id)) throw Error('直连输出正在清理');
      if (recoveryCount>=3) throw Error('共享编码器恢复次数已用尽，请重新开始共享');
      const encoder=fallbackEncoder && !config.videoEncoder?.endsWith('-av1') ? fallbackEncoder : config.videoEncoder || 'x264';
      const output = {id:peer.id,local,encoder};
      outputs.set(peer.id,output);
      if (!healthTimer && engine.outputFrameCount) {
        healthTimer=setInterval(()=>{try{pollEncoder();}catch(error){console.error('[Direct encoder]',error.message);}},1000);
        healthTimer.unref?.();
      }
      output.started=(async()=>{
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
    accept(payload){outputs.get(payload.id)?.publisher?.accept(payload);},
    fail,
    stopOutput,
    stop() {
      clearHealth();
      fallbackEncoder=undefined;
      recoveryCount=0;
      return stopping ||= Promise.allSettled([...outputs.keys()].map(stopOutput)).then(results=>{
        const errors=results.filter(result=>result.status==='rejected').map(result=>result.reason);
        if (errors.length) throw new AggregateError(errors,errors.map(error=>error.message).join('；'));
      }).finally(()=>{stopping=null;});
    },
  };
}
module.exports = { createDirectShareOutputs };
