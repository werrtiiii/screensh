const { createDirectDecodedPort } = require('./direct-decoded-port.cjs');
const { createDirectWebrtc, hasDirectWebrtc } = require('./direct-decoder.cjs');
const parent = process.parentPort;
let transport, playout, relayId = null, relaySeq = 0, nextRelaySeq = 0, allowRelay = false;

function stopRelay(id) {
  if (id !== undefined && relayId !== id) return;
  const seq = relaySeq;
  relayId = null;
  relaySeq = 0;
  if (seq) transport?.closeRelay?.(seq);
}

parent.once('message', ({ data, ports }) => {
  try {
    if (!hasDirectWebrtc()) {
      console.warn('[Direct watch] 缺少原生直连接收组件');
      throw Error('播放组件缺失，请重新安装软件');
    }
    const fail = error => parent.postMessage({ message:error.message });
    const sendTexture = data.gpu ? frame => parent.postMessage({ texture:frame }) : undefined;
    allowRelay = !!data.relayTransport && !data.fromRelay;
    playout = createDirectDecodedPort(ports[0], data.offer, () => transport?.requestKeyframe(), fail, sendTexture,
      onFrame => transport = createDirectWebrtc(data.offer, {
        loopback:data.loopback,
        gpu:data.gpu,
        gpuId:data.gpuId,
        onFrame,
        onAnswer:sdp => parent.postMessage({ sdp }),
        onFailure:fail,
        onRelayOffer(seq, sdp) {
          if (relaySeq === seq && relayId) parent.postMessage({ relaySdp:relayId, sdp });
        },
        onRelayError(seq, message) {
          if (relaySeq !== seq || !relayId) return;
          const id = relayId;
          relayId = null;
          relaySeq = 0;
          parent.postMessage({ relayError:id, message });
        },
      }));
    if (Number.isFinite(data.initialGain)) transport.setAudioVolume(data.initialGain);
  } catch (error) {
    parent.postMessage({ message:error.message });
  }
});

parent.on('message', ({ data }) => {
  if (data?.relayOffer) {
    const id = data.relayOffer;
    if (relayId || !allowRelay || !transport) {
      parent.postMessage({ relayError:id, message:'当前观看无法分流' });
      return;
    }
    try {
      relayId = id;
      relaySeq = ++nextRelaySeq;
      transport.openRelay(relaySeq);
    } catch (error) {
      stopRelay(id);
      parent.postMessage({ relayError:id, message:error.message });
    }
    return;
  }
  if (data?.relayAnswer && relayId === data.relayAnswer) {
    try { transport?.answerRelay(relaySeq, data.sdp); }
    catch (error) {
      const id = data.relayAnswer;
      stopRelay(id);
      parent.postMessage({ relayError:id, message:error.message });
    }
    return;
  }
  if (data?.relayStop) { stopRelay(data.relayStop); return; }
  if (data?.releaseTexture) { playout?.releaseTexture(data.releaseTexture); return; }
  if (data?.textureDone) {
    if (data.failed) playout?.disableGpu();
    playout?.acknowledgeVideo();
    return;
  }
  if (data !== 'stop') return;
  stopRelay();
  playout?.close();
  process.exit(0);
});
