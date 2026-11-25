const path = require('node:path');

function createNativeDirectWatch({ utilityProcess, MessageChannelMain, forwarder }) {
  let active;
  function close(id) {
    const session=active;
    if(!session||id!==undefined&&id!==session.id)return;
    active=null;
    session.abort.abort();
    if(session.child){
      try{session.child.postMessage('stop');}catch{}
      const timer=setTimeout(()=>session.child.kill(),1000);timer.unref();
      session.child.once('exit',()=>clearTimeout(timer));
    }
    void session.tunnel?.close();
  }
  return {
    async open({id,sdp,host,virtualIp,noTun,sender}) {
      close();
      // Reject unsupported SDP before opening a native transport.
      require('./direct-rtp-playout.cjs').createDirectRtp(sdp,{emit(){}});
      try {
        if (!require('./direct-decoder.cjs').hasDirectWebrtc()) require.resolve('node-datachannel');
      }
      catch { throw Error('缺少原生直连接收组件，请重新安装 Windows 客户端'); }
      const session=active={id,abort:new AbortController()};
      const signal=session.abort.signal;
      try{
        const {createMediaTunnel}=await import('../renderer/media-tunnel.mjs');
        const {advertiseDirectShare}=await import('../renderer/direct-share-receiver.mjs');
        signal.throwIfAborted();
        const tunnel=session.tunnel=createMediaTunnel(host,noTun,{
          openTunnelScope:async ip=>forwarder.open(ip),
          exposeTunnelPort:(...args)=>forwarder.expose(...args),
          forwardTunnelPort:(...args)=>forwarder.forward(...args,false),
          closeTunnelScope:id=>forwarder.close(id),
        });
        const offer=await tunnel.remoteDescription({type:'offer',sdp});
        signal.throwIfAborted();
        const bridge=require('./direct-texture-bridge.cjs').createDirectTextureBridge(sender);
        const trace=process.env.SCREENSH_TRACE==='1';
        const child=session.child=utilityProcess.fork(path.join(__dirname,'direct-watch-worker.cjs'),[],{
          serviceName:'ScreenSh Direct Receiver', ...(trace ? {stdio:['ignore','inherit','pipe']} : {}),
        });
        if(trace)child.stderr?.on('data',data=>process.stderr.write(data));
        const {port1,port2}=new MessageChannelMain();
        const answer=await new Promise((resolve,reject)=>{
          function finish(error,value){
            clearTimeout(timeout);signal.removeEventListener('abort',aborted);
            error?reject(error):resolve(value);
          }
          const aborted=()=>finish(Error('观看已取消'));
          const timeout=setTimeout(()=>finish(Error('原生接收启动超时')),4500);
          signal.addEventListener('abort',aborted,{once:true});
          const fail=message=>{
            if(active!==session)return;
            if(!session.ready){session.startupError=Error(message);finish(session.startupError);}
            else{
              if(!sender.isDestroyed())sender.send('native-direct-ended',{id,message});
              close(id);
            }
          };
          child.on('message',data=>{
            if (data.texture) {
              const post=message=>{try{child.postMessage(message);}catch{}};
              let released=false;
              const release=()=>{
                if (released) return;
                released=true;
                post({releaseTexture:data.texture.texture.handle});
              };
              if (!bridge || active!==session || sender.isDestroyed()) {release();post({textureDone:true});return;}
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
          try{child.postMessage({offer:offer.sdp,loopback:host==='127.0.0.1',gpu:!!bridge},[port1]);}
          catch(error){finish(error);}
        }).catch(error=>{port2.close();throw error;});
        try{
          const advertised=await advertiseDirectShare(tunnel,{type:'answer',sdp:answer},virtualIp);
          signal.throwIfAborted();
          if(session.startupError)throw session.startupError;
          sender.postMessage('native-direct-port',id,[port2]);
          session.ready=true;
          return advertised;
        }catch(error){port2.close();throw error;}
      }catch(error){if(active===session)close(id);throw error;}
    },
    close,
  };
}
module.exports={createNativeDirectWatch};
