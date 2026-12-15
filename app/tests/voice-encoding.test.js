const {test}=require('node:test');
const assert=require('node:assert/strict');

test('voice bitrate changes preserve sender parameters and request high media and network priority',async()=>{
  const {setVoiceBitrate}=await import('../renderer/voice-encoding.mjs');
  let applied;
  const sender={track:{kind:'audio'},getParameters:()=>({transactionId:'current',encodings:[{active:true,ssrc:123}]}),setParameters:async value=>{applied=value;}};
  const video={track:{kind:'video'},getParameters:()=>{throw Error('must not change video');}};
  await setVoiceBitrate({getSenders:()=>[sender,video]},96);
  assert.deepEqual(applied,{transactionId:'current',encodings:[{active:true,ssrc:123,maxBitrate:96000,priority:'high',networkPriority:'high'}]});
});
test('Opus stereo negotiation preserves other codecs, FEC and CRLF and is idempotent',async()=>{
  const {allowOpusStereo,channelVoiceBitrate}=await import('../renderer/voice-encoding.mjs');
  const sdp='v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111 0\r\na=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10;useinbandfec=1;stereo=0;maxaveragebitrate=32000\r\na=rtpmap:0 PCMU/8000\r\n';
  const result=allowOpusStereo(sdp);
  assert.ok(result.includes('minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=96000\r\n'));
  assert.ok(result.endsWith('a=rtpmap:0 PCMU/8000\r\n'));
  assert.equal(allowOpusStereo(result),result);
  assert.equal(channelVoiceBitrate([{id:'main',voiceBitrate:64}],'main'),64);
  assert.equal(channelVoiceBitrate([{id:'main',voiceBitrate:48}],'main'),32);
});

test('RED precedes Opus without removing fallback codecs or changing video', async () => {
  const { preferVoiceRed } = await import('../renderer/voice-encoding.mjs');
  const opus = { mimeType: 'audio/opus', channels: 2, clockRate: 48000 };
  const red = { ...opus, mimeType: 'audio/red' };
  const other = { mimeType: 'audio/PCMU' };
  const codecs = Object.freeze([opus, other, red]);
  const calls = [];
  const transceiver = kind => ({ sender: { track: { kind } }, setCodecPreferences: order => calls.push([kind, order]) });
  const pc = { getTransceivers: () => [transceiver('video'), transceiver('audio')] };
  const apply = list => preferVoiceRed(pc, { getCapabilities: () => ({ codecs: list }) });
  apply([opus, other]);
  apply([red, other]);
  apply([opus, { ...red, clockRate: 8000 }]);
  assert.deepEqual(calls, []);
  apply(codecs);
  assert.deepEqual(calls, [['audio', [red, opus, other]]]);
  pc.getTransceivers = () => [{ ...transceiver('audio'), setCodecPreferences() { throw Error('Unsupported'); } }];
  assert.doesNotThrow(() => apply(codecs));
});
