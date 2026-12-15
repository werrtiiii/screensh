// Voice must keep its scheduling priority when the user switches to the
// application being shared. backgroundThrottling:false alone only covers Blink.
function configureRealtimeScheduling(commandLine, { adaptiveAudio = true } = {}) {
  for (const flag of ['disable-renderer-backgrounding','disable-background-timer-throttling','disable-backgrounding-occluded-windows']) commandLine.appendSwitch(flag);
  // Process-wide NetEQ histogram decay. Shorter history lets normal time
  // compression drain the buffer after spikes without restarting playback.
  // Respect explicitly supplied trials, including a caller's own delay policy.
  const trials = commandLine.getSwitchValue?.('force-fieldtrials') || '';
  const name = 'WebRTC-Audio-NetEqDelayManagerConfig';
  if (adaptiveAudio && !trials.split('/').includes(name)) {
    const prefix = trials && !trials.endsWith('/') ? trials + '/' : trials;
    commandLine.appendSwitch('force-fieldtrials', prefix + name +
      '/forget_factor:0.75,resample_interval_ms:80,reorder_forget_factor:0.97/');
  }
  const features=new Set((commandLine.getSwitchValue?.('disable-features')||'').split(',').filter(Boolean));
  for(const feature of ['WebRtcHideLocalIpsWithMdns','CalculateNativeWinOcclusion','UseEcoQoSForBackgroundProcess'])features.add(feature);
  commandLine.appendSwitch('disable-features',[...features].join(','));
  const blinkFeatures=new Set((commandLine.getSwitchValue?.('enable-blink-features')||'').split(',').filter(Boolean));
  blinkFeatures.add('RtcAudioJitterBufferMaxPackets');
  commandLine.appendSwitch('enable-blink-features',[...blinkFeatures].join(','));
}
module.exports={configureRealtimeScheduling};
