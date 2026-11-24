const assert = require('node:assert/strict');
const { createDirectRtpTransport } = require('../../main/direct-rtp-transport.cjs');

function createNativeRtpProbe(addonPath, { onOffer, onPacket, onReport } = {}) {
  const received = {};
  const transport = createDirectRtpTransport(require(addonPath),{
    onReport,
    onPacket(kind,packet,now) {
      onPacket?.(kind,packet,now);
      if (packet[1]>=192&&packet[1]<=223) return;
      const count=received[kind]??={packets:0,bytes:0};
      count.packets++;
      count.bytes+=packet.length;
    },
  });
  return {
    ...transport,
    async answer(offer) {
      await onOffer?.(offer);
      return transport.answer(offer);
    },
    assertMedia(shareAudio) {
      console.log('NATIVE_RTP',JSON.stringify({state:transport.state(),received}));
      assert.ok(received.video?.packets>60,'native receiver got continuous video RTP');
      if(shareAudio)assert.ok(received.audio?.packets>40,'native receiver got continuous audio RTP');
    },
  };
}
module.exports = { createNativeRtpProbe };
