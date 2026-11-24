const { createDirectDecodedPort } = require('./direct-decoded-port.cjs');
const { createDirectWebrtc, hasDirectWebrtc } = require('./direct-decoder.cjs');
const { createDirectRtpTransport } = require('./direct-rtp-transport.cjs');
const parent = process.parentPort;
let transport, playout;

parent.once('message',async ({data,ports})=>{
  try {
    const fail=error=>parent.postMessage({message:error.message});
    const sendTexture=data.gpu ? frame=>parent.postMessage({texture:frame}) : undefined;
    if (hasDirectWebrtc()) {
      playout=createDirectDecodedPort(ports[0],data.offer,()=>transport?.requestKeyframe(),fail,sendTexture,
        onFrame => transport=createDirectWebrtc(data.offer,{
          loopback:data.loopback,gpu:data.gpu,onFrame,onAnswer:sdp=>parent.postMessage({sdp}),onFailure:fail,
        }));
      return;
    }
    playout=createDirectDecodedPort(ports[0],data.offer,()=>transport?.requestKeyframe(),fail,
      sendTexture);
    transport=createDirectRtpTransport(require('node-datachannel'),{
      onPacket(kind,packet,now) {
        try { playout.packet(kind,packet,now); }
        catch (error) { fail(error); }
      },
      onReport:playout.report,loopback:data.loopback,
      onFailure:message=>parent.postMessage({message}),
    });
    parent.postMessage({sdp:await transport.answer(data.offer)});
  } catch(error) { parent.postMessage({message:error.message}); }
});

parent.on('message',({data})=>{
  if (data?.releaseTexture) { playout?.releaseTexture(data.releaseTexture); return; }
  if (data?.textureDone) {
    if (data.failed) playout?.disableGpu();
    playout?.acknowledgeVideo();
    return;
  }
  if(data!=='stop')return;
  playout?.close();
  transport?.dispose?.();
  process.exit(0);
});
