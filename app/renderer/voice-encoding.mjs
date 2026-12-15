export function channelVoiceBitrate(channels, channelId) {
  const value = channels?.find(channel => channel.id === channelId)?.voiceBitrate;
  return [24, 32, 64, 96].includes(value) ? value : 32;
}
// Negotiate stereo reception in advance so accompaniment can start without
// reconnecting. The mono microphone is upmixed only when music is attached.
export function allowOpusStereo(sdp, maxAverageBitrate = 96000) {
  const opus = [...sdp.matchAll(/^a=rtpmap:(\d+) opus\/48000\/2\r?$/gmi)].map(match => match[1]);
  for (const payload of opus) {
    const pattern = new RegExp(`^a=fmtp:${payload} (.*)\\r?$`, 'm');
    const match = sdp.match(pattern);
    const parameters = (match?.[1] || '').trim().split(';').map(value => value.trim()).filter(value => value && !/^(stereo|sprop-stereo|maxaveragebitrate)=/i.test(value));
    parameters.push('stereo=1', 'sprop-stereo=1', `maxaveragebitrate=${maxAverageBitrate}`);
    const line = `a=fmtp:${payload} ${parameters.join(';')}`;
    sdp = match ? sdp.replace(pattern, line + (match[0].endsWith('\r') ? '\r' : '')) : sdp.replace(new RegExp(`(a=rtpmap:${payload} [^\\r\\n]+)`), `$1\r\n${line}`);
  }
  return sdp;
}
export async function setVoiceBitrate(pc, kbps) {
  for (const sender of pc.getSenders()) {
    if (sender.track?.kind !== 'audio') continue;
    const parameters = sender.getParameters();
    if (!parameters.encodings?.length) continue;
    for (const encoding of parameters.encodings) {
      // This is a ceiling for adaptive Opus, not a constant wire bitrate.
      encoding.maxBitrate = kbps * 1000;
      encoding.priority = 'high';
      encoding.networkPriority = 'high';
    }
    await sender.setParameters(parameters);
  }
}

// Chromium advertises RED after Opus by default. Keep Opus and the remaining
// codecs for peers without RED. At equal Opus quality the extra frame roughly
// doubles payload size. Keep the sender cap so Chromium can adapt quality.
export function preferVoiceRed(pc, senderApi = globalThis.RTCRtpSender) {
  try {
    const codecs = senderApi?.getCapabilities?.('audio')?.codecs ?? [];
    const find = name => codecs.find(c => c.mimeType.toLowerCase() === 'audio/' + name && c.clockRate === 48000 && c.channels === 2);
    const red = find('red'), opus = find('opus');
    if (!red || !opus) return;
    const order = [red, opus, ...codecs.filter(c => c !== red && c !== opus)];
    for (const t of pc.getTransceivers()) {
      if (t.sender.track?.kind === 'audio') t.setCodecPreferences?.(order);
    }
  } catch { /* Older engines may reject codec preferences. Keep defaults. */ }
}
