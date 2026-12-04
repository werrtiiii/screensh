const { unpackAV1 } = require('./direct-av1.cjs');
const startCode = Buffer.from([0, 0, 0, 1]);
const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const MAX_FRAME_PACKETS = 2048;
const VIDEO_SEQUENCE_WINDOW = 2048;
const elapsed = (stamp, anchor) => (stamp - anchor) | 0;

function decodePacket(packet, payloadType) {
  if (packet.length < 12 || packet[0] >>> 6 !== 2 || (packet[1] & 127) !== payloadType) return;
  let offset = 12 + 4 * (packet[0] & 15);
  if (packet[0] & 16) {
    if (offset + 4 > packet.length) return;
    offset += 4 + 4 * packet.readUInt16BE(offset + 2);
  }
  const padding = packet[0] & 32 ? packet.at(-1) : 0;
  const end = packet.length - padding;
  if (end <= offset) return;
  return {
    seq:packet.readUInt16BE(2), stamp:packet.readUInt32BE(4), ssrc:packet.readUInt32BE(8),
    marker:!!(packet[1] & 128), payload:packet.subarray(offset, end),
  };
}

function unpackH264(packets, track) {
  const nals = [];
  let fragment;
  for (const { payload } of packets) {
    const type = payload[0] & 31;
    if (type === 28) {
      if (payload.length < 3) return;
      const start = payload[1] & 128, end = payload[1] & 64;
      const header = (payload[0] & 224) | (payload[1] & 31);
      if (start) {
        if (fragment || end) return;
        fragment = { header, pieces:[Buffer.from([header])] };
      }
      if (!fragment || header !== fragment.header) return;
      fragment.pieces.push(payload.subarray(2));
      if (end) { nals.push(Buffer.concat(fragment.pieces)); fragment = null; }
    } else {
      if (fragment) return;
      if (type > 0 && type < 24) nals.push(payload);
      else if (type === 24) {
        let offset = 1;
        while (offset + 2 <= payload.length) {
          const size = payload.readUInt16BE(offset); offset += 2;
          if (!size || offset + size > payload.length) return;
          nals.push(payload.subarray(offset, offset + size)); offset += size;
        }
        if (offset !== payload.length) return;
      } else return;
    }
  }
  if (fragment || !nals.length) return;
  const nalType = nal => nal[0] & 31;
  for (const nal of nals) {
    const type = nalType(nal);
    if (type === 7 && nal.length >= 4) track.sps = nal;
    if (type === 8 && nal.length >= 2) track.pps = nal;
  }
  if (!nals.some(nal => nalType(nal) >= 1 && nalType(nal) <= 5)) return { headersOnly:true };
  const key = nals.some(nal => nalType(nal) === 5);
  if (key && (!track.sps || !track.pps)) return;
  const accessUnit = key
    ? [...nals.filter(nal => nalType(nal) === 9).slice(0,1), track.sps, track.pps,
        ...nals.filter(nal => ![7,8,9].includes(nalType(nal)))]
    : nals;
  return {
    data:Buffer.concat(accessUnit.flatMap(nal => [startCode, nal])),
    key,
    codec:key ? 'avc1.'+track.sps.subarray(1,4).toString('hex') : undefined,
  };
}

function directRtpTracks(offer) {
  const tracks = {};
  for (const section of offer.split('\r\nm=').slice(1)) {
    const kind = section.split(' ')[0];
    if (kind !== 'video' && kind !== 'audio') continue;
    const codec = kind === 'video' ? /a=rtpmap:(\d+) (H264|AV1)\/90000(?:\r|$)/i : /a=rtpmap:(\d+) opus\/48000\/(\d+)/i;
    const format = section.match(codec);
    if (!format) throw Error('低延迟播放不支持此直连编码');
    tracks[kind] = { pt:Number(format[1]), rate:kind === 'video' ? 90 : 48,
      ...(kind==='video'?{format:format[2].toUpperCase(),profile:section.split('\r\n').find(line=>line.startsWith('a=fmtp:'+format[1]+' '))?.split(' ').slice(1).join(' ')}:{channels:Number(format[2])}) };
  }
  if (!tracks.video) throw Error('直连缺少 H.264 或 AV1 视频轨');
  return tracks;
}

function createDirectRtp(offer, { emit, requestKeyframe = () => {} }) {
  const tracks=directRtpTracks(offer);
  const videoDrops={ incomplete:0,waitingForKey:0 };
  const seenVideoSequences = new Float64Array(VIDEO_SEQUENCE_WINDOW);
  let firstVideoSequence, highestVideoSequence, packetsReceived = 0;
  let clockOffset, frame, lookahead, previousMarker, previousStamp, awaitingKey = true, emittedVideo = false, lastRequest = -Infinity;
  function countVideoPacket(sequence) {
    firstVideoSequence ??= sequence;
    highestVideoSequence ??= sequence;
    // Unwrap around the latest sequence and allow recent packets to fill gaps.
    const distance = ((sequence - highestVideoSequence + 32768) & 65535) - 32768;
    const extended = highestVideoSequence + distance;
    if (extended < firstVideoSequence || distance <= -VIDEO_SEQUENCE_WINDOW) return;
    const slot = extended % VIDEO_SEQUENCE_WINDOW;
    if (seenVideoSequences[slot] === extended + 1) return;
    seenVideoSequences[slot] = extended + 1;
    highestVideoSequence = Math.max(highestVideoSequence, extended);
    packetsReceived++;
  }
  const needKey = now => {
    awaitingKey = true;
    if (now - lastRequest >= 250) { lastRequest = now; requestKeyframe(); }
  };
  const synchronized = () => Object.values(tracks).every(track => track.report);
  function sourceUs(track, stamp) {
    if (track.report) return Math.round((track.report.time-2208988800000+elapsed(stamp,track.report.stamp)/track.rate)*1000);
  }
  function mediaTime(track, stamp, now) {
    if (synchronized()) {
      const senderTime = track.report.time + elapsed(stamp, track.report.stamp) / track.rate;
      const observedOffset = now - senderTime;
      // The first samples can arrive in a startup burst. Correct that offset
      // using earlier arrivals, without adding network spikes to playout.
      clockOffset ??= observedOffset;
      if (observedOffset < clockOffset) clockOffset = Math.max(observedOffset,clockOffset-0.5);
      return senderTime + clockOffset;
    }
    track.anchor ??= { stamp, now };
    return track.anchor.now + elapsed(stamp, track.anchor.stamp) / track.rate;
  }
  function pushVideo(track, parsed, now) {
    const { seq, stamp, marker, payload } = parsed;
    if (previousStamp !== undefined && elapsed(stamp, previousStamp) <= 0) return;
    if (frame && elapsed(stamp, frame.stamp) < 0) return;
    if (!frame || stamp !== frame.stamp) {
      if (frame) { videoDrops.incomplete++; needKey(now); previousMarker = frame.last; }
      let first = previousMarker === undefined ? seq : (previousMarker + 1) & 65535;
      if (((seq - first) & 65535) >= MAX_FRAME_PACKETS) { needKey(now); first = seq; }
      frame = { stamp, first, packets:new Map(), bytes:0 };
    }
    const index = (seq - frame.first) & 65535;
    if (index >= MAX_FRAME_PACKETS || frame.packets.has(index)) return;
    frame.packets.set(index, parsed); frame.bytes += payload.length;
    if (frame.bytes > MAX_FRAME_BYTES) { videoDrops.incomplete++; needKey(now); previousStamp = stamp; previousMarker = undefined; frame = null; return; }
    if (marker) { frame.last = seq; frame.count = index + 1; }
    if (!frame.count || frame.packets.size < frame.count) return;
    const packets = Array.from({length:frame.count}, (_, i) => frame.packets.get(i));
    if (packets.includes(undefined)) return;
    const unit = track.format==='AV1'?unpackAV1(packets,track):unpackH264(packets,track);
    previousMarker = frame.last; previousStamp = stamp; frame = null;
    if (!unit) { videoDrops.incomplete++; return needKey(now); }
    if (unit.headersOnly) return;
    if (awaitingKey && !unit.key) { videoDrops.waitingForKey++; return needKey(now); }
    const reset = awaitingKey && emittedVideo;
    awaitingKey = false;
    emittedVideo = true;
    emit({ kind:'video', time:mediaTime(track, stamp, now), receivedAt:now, sourceUs:sourceUs(track,stamp), ...unit, reset });
  }
  function releaseLookahead() {
    if (!lookahead) return;
    const pending=lookahead;
    lookahead=null;
    clearTimeout(pending.timer);
    for (const { packet, now } of pending.packets.values()) pushVideo(tracks.video, packet, now);
  }
  function queueVideo(track, parsed, now) {
    const { stamp, seq, payload }=parsed;
    if (frame?.last !== undefined && elapsed(stamp,frame.stamp)>0) {
      // Allow a late fragment to fill a known hole. Retain at most one
      // subsequent timestamp and never wait more than one refresh interval.
      if (!lookahead) {
        const timer=setTimeout(releaseLookahead,18);
        timer.unref?.();
        lookahead={stamp,timer,packets:new Map(),bytes:0};
      }
      if (lookahead.stamp===stamp && lookahead.packets.size<MAX_FRAME_PACKETS &&
          lookahead.bytes+payload.length<=MAX_FRAME_BYTES) {
        if (!lookahead.packets.has(seq)) {
          lookahead.packets.set(seq,{packet:parsed,now});
          lookahead.bytes+=payload.length;
        }
        return;
      }
      releaseLookahead();
    }
    pushVideo(track,parsed,now);
    if (!frame && lookahead) releaseLookahead();
  }
  return {
    get synchronized() { return synchronized(); },
    videoFormat:tracks.video.format.toLowerCase(),
    videoDrops,
    get videoBytesReceived() { return tracks.video.bytesReceived ?? 0; },
    get packetsReceived() { return packetsReceived; },
    get packetsLost() { return packetsReceived ? highestVideoSequence - firstVideoSequence + 1 - packetsReceived : 0; },
    close() { clearTimeout(lookahead?.timer); lookahead=null; frame=null; },
    report(kind, { rtpTimestamp, ntpTimestamp }) {
      if (!tracks[kind] || !ntpTimestamp) return;
      tracks[kind].report = {
        stamp:rtpTimestamp,
        time:Number(ntpTimestamp >> 32n)*1000 + Number(ntpTimestamp & 0xffffffffn)*1000/2**32,
      };
    },
    push(kind, packet, now = Date.now()) {
      const track = tracks[kind];
      if (!track || packet.length < 4) return;
      if (packet[1] >= 192 && packet[1] <= 223) return;
      const parsed = decodePacket(packet, track.pt);
      if (!parsed) return;
      const { seq, stamp, ssrc, marker, payload } = parsed;
      track.ssrc ??= ssrc;
      if (track.ssrc !== ssrc) return;
      if (kind === 'audio') {
        if (track.seq !== undefined && ((seq - track.seq + 32768) & 65535) <= 32768) return;
        track.seq = seq;
        emit({ kind, time:mediaTime(track, stamp, now), channels:track.channels, sourceUs:sourceUs(track,stamp), data:payload });
        return;
      }
      track.bytesReceived = (track.bytesReceived ?? 0) + packet.length;
      countVideoPacket(seq);
      queueVideo(track,parsed,now);
    },
  };
}

module.exports = { createDirectRtp, directRtpTracks };
