const { createDirectDecodedPort } = require('./direct-decoded-port.cjs');
const { createDirectWebrtc, hasDirectWebrtc } = require('./direct-decoder.cjs');
const { createDirectRtpTransport } = require('./direct-rtp-transport.cjs');
const parent = process.parentPort;
let transport, playout, relay, relayId, inputOffer, loopback;
const reports=new Map();
function stopRelay(id) {
  if (id!==undefined && relayId!==id) return;
  relay?.close();
  relay=null;
  relayId=null;
}

parent.once('message',async ({data,ports})=>{
  try {
    const fail=error=>parent.postMessage({message:error.message});
    const sendTexture=data.gpu ? frame=>parent.postMessage({texture:frame}) : undefined;
    if (!data.relayTransport && hasDirectWebrtc()) {
      playout=createDirectDecodedPort(ports[0],data.offer,()=>transport?.requestKeyframe(),fail,sendTexture,
        onFrame => transport=createDirectWebrtc(data.offer,{
          loopback:data.loopback,gpu:data.gpu,onFrame,onAnswer:sdp=>parent.postMessage({sdp}),onFailure:fail,
        }));
      return;
    }
    playout=createDirectDecodedPort(ports[0],data.offer,()=>transport?.requestKeyframe(),fail,
      sendTexture,undefined,()=>transport?.rtt());
    inputOffer=data.relayTransport && !data.fromRelay ? data.offer : null;
    loopback=data.loopback;
    transport=createDirectRtpTransport(require('node-datachannel'),{
      onPacket(kind,packet,now) {
        try { playout.packet(kind,packet,now); }
        catch (error) { fail(error); }
        try { relay?.packet(kind,packet); }
        catch (error) { const id=relayId; stopRelay(); parent.postMessage({relayError:id,message:error.message}); }
      },
      onReport(kind,report) {
        playout.report(kind,report);
        reports.set(kind,report);
        relay?.report(kind,report);
      },loopback:data.loopback,
      onFailure:message=>parent.postMessage({message}),
    });
    parent.postMessage({sdp:await transport.answer(data.offer)});
  } catch(error) { parent.postMessage({message:error.message}); }
});

parent.on('message',async ({data})=>{
  if (data?.relayOffer) {
    const id=data.relayOffer;
    if (relay || !inputOffer) { parent.postMessage({relayError:id,message:'当前观看无法分流'}); return; }
    try {
      relayId=id;
      const publisher=relay=require('./direct-share-relay.cjs').createDirectRelay(require('node-datachannel'),inputOffer,{
        loopback, requestKeyframe:()=>transport?.requestKeyframe(),
        onFailure(message) { stopRelay(id); parent.postMessage({relayError:id,message}); },
      });
      for (const [kind,report] of reports) publisher.report(kind,report);
      const sdp=await publisher.offer();
      if (relay===publisher) parent.postMessage({relaySdp:id,sdp});
    } catch (error) { stopRelay(id); parent.postMessage({relayError:id,message:error.message}); }
    return;
  }
  if (data?.relayAnswer && relayId===data.relayAnswer) {
    try { relay?.answer(data.sdp); }
    catch (error) { stopRelay(data.relayAnswer); parent.postMessage({relayError:data.relayAnswer,message:error.message}); }
    return;
  }
  if (data?.relayStop) { stopRelay(data.relayStop); return; }
  if (data?.releaseTexture) { playout?.releaseTexture(data.releaseTexture); return; }
  if (data?.textureDone) {
    if (data.failed) playout?.disableGpu();
    playout?.acknowledgeVideo();
    return;
  }
  if(data!=='stop')return;
  stopRelay();
  playout?.close();
  transport?.dispose?.();
  process.exit(0);
});
