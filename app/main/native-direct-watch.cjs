const path = require('node:path');
const { hasDirectWebrtc } = require('./direct-decoder.cjs');

function canUseNativeDirectRelay() {
  return hasDirectWebrtc();
}

function validateDirectOffer(offer) {
  let hasVideo = false;
  for (const section of String(offer || '').split('\r\nm=').slice(1)) {
    const kind = section.split(' ')[0];
    if (kind === 'video') {
      if (!/a=rtpmap:\d+ (H264|H265|HEVC|AV1)\/90000(?:\r|$)/i.test(section)) throw Error('低延迟播放不支持此直连编码');
      hasVideo = true;
    } else if (kind === 'audio' && !/a=rtpmap:\d+ opus\/48000\/\d+/i.test(section)) {
      throw Error('低延迟播放不支持此直连编码');
    }
  }
  if (!hasVideo) throw Error('直连缺少受支持的视频轨');
}

function createNativeDirectWatch({ utilityProcess, MessageChannelMain, forwarder, readRoutes }) {
  const watches=new Map(), relays=new Map();
  let tunnelModules, standby, standbyExpiry;
  function spawnReceiver() {
    const trace=process.env.SCREENSH_TRACE==='1';
    const child=utilityProcess.fork(path.join(__dirname,'direct-watch-worker.cjs'),[],{
      serviceName:'ScreenSh Direct Receiver', ...(trace ? {stdio:['ignore','inherit','pipe']} : {}),
    });
    if (trace) child.stderr?.on('data',data=>process.stderr.write(data));
    return child;
  }
  function closeStandby() {
    clearTimeout(standbyExpiry);
    const child=standby;
    standby=null;
    child?.kill();
  }
  function prepareStandby() {
    if (standby || watches.size!==1) return;
    try {
      const child=standby=spawnReceiver();
      child.once('exit',()=>{ if (standby===child) standby=null; });
      clearTimeout(standbyExpiry);standbyExpiry=setTimeout(closeStandby,60000).unref();
    } catch {}
  }
  function takeReceiver(relayTransport) {
    if (!relayTransport || !standby) return spawnReceiver();
    clearTimeout(standbyExpiry);
    const child=standby;
    standby=null;
    return child;
  }
  const imports=()=>tunnelModules??=Promise.all([import('../renderer/media-tunnel.mjs'),import('../renderer/direct-share-receiver.mjs')]);
  const makeTunnel=(createMediaTunnel,host,noTun)=>createMediaTunnel(host,noTun,{
    openTunnelScope:async ip=>forwarder.open(ip),
    exposeTunnelPort:(...args)=>forwarder.expose(...args),
    forwardTunnelPort:(...args)=>forwarder.forward(...args,false),
    closeTunnelScope:id=>forwarder.close(id),
  });
  async function checkRelayP2P(entry) {
    const result=await readRoutes();
    if (!result?.available) {
      if (++entry.p2pMisses>=3) throw Error('与转发成员的连接已断开，正在切换');
      return;
    }
    const row=result.rows.find(r=>r.ip===entry.host);
    if (row?.route==='p2p') { entry.p2pMisses=0; return; }
    if (row && row.route!=='p2p') throw Error('与转发成员的连接已断开，正在切换');
    if (++entry.p2pMisses>=3) throw Error('与转发成员的连接已断开，正在切换');
  }
  function closeRelay(id, message) {
    const entry=relays.get(id);
    if (!entry) return;
    relays.delete(id);
    clearInterval(entry.timer);
    entry.finish?.(Error(message||'分流已结束'));
    try { entry.session.child.postMessage({relayStop:id}); } catch {}
    void entry.tunnel?.close();
    if (message && !entry.sender.isDestroyed()) entry.sender.send('native-direct-relay-ended',{id,message});
  }
  function close(id) {
    if (id===undefined) { for (const key of watches.keys()) close(key); closeStandby(); return; }
    const session=watches.get(id);
    if (!session) return;
    watches.delete(id);
    for (const [key,entry] of relays) if (entry.session===session) closeRelay(key,'上游直连已中断');
    session.abort.abort();
    if(session.child){
      try{session.child.postMessage('stop');}catch{}
      const timer=setTimeout(()=>session.child.kill(),1000);timer.unref();
      session.child.once('exit',()=>clearTimeout(timer));
    }
    void session.tunnel?.close();
    if (!watches.size && standby) standbyExpiry=setTimeout(closeStandby,16000).unref();
    else if ([...watches.values()].some(watch=>watch.relayTransport && watch.ready)) prepareStandby();
  }
  return {
    async open({id,sdp,host,virtualIp,noTun,sender,relayTransport,fromRelay}) {
      if (watches.has(id) || watches.size>=2) throw Error('直连会话正在使用');
      // Reject unsupported SDP before opening a native transport.
      validateDirectOffer(sdp);
      if (!hasDirectWebrtc()) {
        console.warn('[Direct watch] 缺少原生直连接收组件');
        throw Error('播放组件缺失，请重新安装软件');
      }
      const session={id,abort:new AbortController(),relayTransport,fromRelay};
      watches.set(id,session);
      const signal=session.abort.signal;
      try{
        const [{createMediaTunnel},{advertiseDirectShare}]=await imports();
        signal.throwIfAborted();
        const tunnel=session.tunnel=makeTunnel(createMediaTunnel,host,noTun);
        const offer=await tunnel.remoteDescription({type:'offer',sdp});
        signal.throwIfAborted();
        const textureMod=require('./direct-texture-bridge.cjs');
        const bridge=textureMod.createDirectTextureBridge(sender);
        const gpuId=bridge ? await textureMod.getActiveGpuAdapterId() : '';
        signal.throwIfAborted();
        const child=session.child=takeReceiver(relayTransport);
        const {port1,port2}=new MessageChannelMain();
        const answer=await new Promise((resolve,reject)=>{
          function finish(error,value){
            clearTimeout(timeout);signal.removeEventListener('abort',aborted);
            error?reject(error):resolve(value);
          }
          const aborted=()=>finish(Error('观看已取消'));
          const timeout=setTimeout(()=>finish(Error('原生接收启动超时')),relayTransport ? 7500 : 4500);
          signal.addEventListener('abort',aborted,{once:true});
          const fail=message=>{
            if(watches.get(id)!==session)return;
            if(!session.ready){session.startupError=Error(message);finish(session.startupError);}
            else{
              if(!sender.isDestroyed())sender.send('native-direct-ended',{id,message});
              close(id);
            }
          };
          child.on('message',data=>{
            if (data.relaySdp || data.relayError) {
              const relay=relays.get(data.relaySdp || data.relayError);
              if (relay?.session!==session) return;
              if (data.relayError) closeRelay(data.relayError,data.message);
              else relay.finish?.(null,data.sdp);
              return;
            }
            if (data.texture) {
              const post=message=>{try{child.postMessage(message);}catch{}};
              let released=false;
              const release=()=>{
                if (released) return;
                released=true;
                post({releaseTexture:data.texture.texture.handle});
              };
              if (!bridge || watches.get(id)!==session || sender.isDestroyed()) {release();post({textureDone:true});return;}
              void bridge(id,data.texture,release).then(
                ()=>post({textureDone:true}),
                error=>{
                  console.warn('[Direct texture] CPU fallback:',error.message);
                  release();
                  post({textureDone:true,failed:true});
                },
              );
            } else if (data.sdp) finish(null,data.sdp);
            else fail(data.message);
          });
          child.once('exit',()=>fail('原生接收进程已退出'));
          try{child.postMessage({offer:offer.sdp,loopback:host==='127.0.0.1',gpu:!!bridge,gpuId,relayTransport,fromRelay},[port1]);}
          catch(error){finish(error);}
        }).catch(error=>{port2.close();throw error;});
        try{
          const advertised=await advertiseDirectShare(tunnel,{type:'answer',sdp:answer},virtualIp);
          signal.throwIfAborted();
          if(session.startupError)throw session.startupError;
          sender.postMessage('native-direct-port',id,[port2]);
          session.ready=true;
          if (relayTransport) prepareStandby();
          return advertised;
        }catch(error){port2.close();throw error;}
      }catch(error){if(watches.get(id)===session)close(id);throw error;}
    },
    close,
    async openRelay({id,upstream,host,virtualIp,noTun,sender}) {
      const session=watches.get(upstream);
      if (!session?.ready || !session.relayTransport || session.fromRelay || relays.size) throw Error('当前观看无法分流');
      const entry={session,sender,host,p2pMisses:0};
      relays.set(id,entry);
      const check=()=>{ if (relays.get(id)!==entry) throw Error('分流已结束'); };
      try {
        const initRoutes=await readRoutes();
        if (!initRoutes?.available || !initRoutes.rows.some(row=>row.ip===host && row.route==='p2p')) throw Error('与转发成员的连接已断开，正在切换');
        const [{createMediaTunnel},{advertiseDirectShare}]=await imports();
        check();
        const tunnel=entry.tunnel=makeTunnel(createMediaTunnel,host,noTun);
        const offer=await new Promise((resolve,reject)=>{
          const timer=setTimeout(()=>entry.finish?.(Error('分流启动超时')),4000);
          entry.finish=(error,value)=>{
            clearTimeout(timer);
            entry.finish=null;
            error ? reject(error) : resolve(value);
          };
          try { session.child.postMessage({relayOffer:id}); }
          catch (error) { entry.finish(error); }
        });
        check();
        const sdp=await advertiseDirectShare(tunnel,{type:'offer',sdp:offer},virtualIp);
        check();
        return sdp;
      } catch (error) { closeRelay(id); throw error; }
    },
    async answerRelay(id,sdp) {
      const entry=relays.get(id);
      if (!entry || entry.answered || entry.timer) throw Error('分流会话已失效');
      entry.answered=true;
      try {
        const ansRoutes=await readRoutes();
        if (!ansRoutes?.available || !ansRoutes.rows.some(row=>row.ip===entry.host && row.route==='p2p')) throw Error('与转发成员的连接已断开，正在切换');
        const answer=await entry.tunnel.remoteDescription({type:'answer',sdp});
        if (relays.get(id)!==entry) throw Error('分流会话已失效');
        entry.session.child.postMessage({relayAnswer:id,sdp:answer.sdp});
        entry.timer=setInterval(()=>{
          void checkRelayP2P(entry).catch(error=>closeRelay(id,error.message));
        },3000);
      } catch (error) { closeRelay(id); throw error; }
    },
    closeRelay,
  };
}
module.exports={createNativeDirectWatch,canUseNativeDirectRelay};
