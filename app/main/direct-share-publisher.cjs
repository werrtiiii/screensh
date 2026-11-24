const { createDirectWhipEndpoint } = require('./direct-share-whip.cjs');

async function createDirectSharePublisher({ peer, virtualIp, noTun, forwarder, sendOffer, onEnd }) {
  const { createMediaTunnel } = await import('../renderer/media-tunnel.mjs');
  const { advertiseDirectShare } = await import('../renderer/direct-share-receiver.mjs');
  const tunnel = createMediaTunnel(peer.virtualIp, noTun, {
    openTunnelScope: async ip => forwarder.open(ip),
    exposeTunnelPort: (...args) => forwarder.expose(...args),
    forwardTunnelPort: (...args) => forwarder.forward(...args, false),
    closeTunnelScope: id => forwarder.close(id),
  });
  let pending, closing;
  const endpoint = await createDirectWhipEndpoint({
    async answer(offer, signal) {
      const sdp = await advertiseDirectShare(tunnel, { type:'offer', sdp:offer }, virtualIp);
      signal.throwIfAborted();
      const answer = await new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once:true });
        pending = value => {
          signal.removeEventListener('abort', abort);
          value ? resolve(value) : reject(Error('直连协商失败'));
        };
        sendOffer({ id:peer.id, sdp });
      }).finally(() => { pending = null; });
      return (await tunnel.remoteDescription({ type:'answer', sdp:answer })).sdp;
    },
    release() { if (!closing) onEnd(peer.id); },
  }).catch(async error => { await tunnel.close(); throw error; });
  return {
    url:endpoint.url,
    accept({ id, sdp }) {
      if (id === peer.id && (sdp === null || typeof sdp === 'string' && sdp.length <= 65536)) pending?.(sdp);
    },
    close() { return closing ||= Promise.resolve().then(() => Promise.all([endpoint.close(), tunnel.close()])); },
  };
}

module.exports = { createDirectSharePublisher };
