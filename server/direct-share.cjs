const { randomUUID } = require('node:crypto');
const { privateIp } = require('./network-settings.cjs');

function validateDescription(sdp, ip, { allowEmpty = false } = {}) {
  if (typeof sdp !== 'string' || Buffer.byteLength(sdp) > 65536 || !sdp.startsWith('v=0\r\n'))
    throw Error('无效的直连媒体描述');
  let count = 0;
  const lines = sdp.split('\r\n');
  for (const line of lines) {
    if (/[\x00-\x1f]/.test(line) || /^a=remote-candidates:/i.test(line)) throw Error('无效的直连媒体地址');
    if (/^a=candidate:/i.test(line)) {
      const parts = line.trim().split(/ +/), port = Number(parts[5]);
      if (++count > 16 || parts[2]?.toLowerCase() !== 'udp' || parts[4] !== ip ||
        !Number.isInteger(port) || port < 1024 || port > 65535 || parts[6] !== 'typ' || parts[7] !== 'host' ||
        parts.includes('raddr') || parts.includes('rport')) throw Error('直连只允许成员的 EasyTier UDP 地址');
    } else if (line.startsWith('c=') && line !== 'c=IN IP4 0.0.0.0' && line !== `c=IN IP4 ${ip}`) {
      throw Error('直连只允许成员的 EasyTier UDP 地址');
    } else if (/^a=rtcp:/i.test(line) && !/^a=rtcp:\d+(?: IN IP4 0\.0\.0\.0)?$/.test(line)) {
      throw Error('无效的直连 RTCP 地址');
    }
  }
  if (!allowEmpty && !count) throw Error('没有可用的 EasyTier UDP 地址');
  return sdp;
}

function createDirectShareSignaling({ members, io }) {
  const sessions = new Map();
  const viewers = new Map();
  const codecChanges = new Map();
  const valid = entry => members.get(entry.publisher) === entry.host && members.get(entry.viewer) === entry.guest &&
    entry.host.isSharing && entry.host.directShare === entry.share && entry.host.channelId === entry.channel &&
    entry.guest.channelId === entry.channel && entry.guest.channelJoinedOrder === entry.viewerOrder;
  function end(entry) {
    if (sessions.get(entry.id) !== entry) return;
    sessions.delete(entry.id); viewers.delete(entry.viewer);
    clearTimeout(entry.timer);
    for (const socketId of [entry.publisher, entry.viewer]) io.to(socketId).emit('direct-share-ended', { id:entry.id });
  }
  function useH264(host, publisher, share) {
    if (codecChanges.has(share)) return codecChanges.get(share);
    const change = (async()=>{
      const sender = io.sockets.sockets.get(publisher);
      const result = await sender?.timeout(6500).emitWithAck('direct-share-codec-request', { from:'av1', to:'h264' });
      if (!result?.ok || members.get(publisher) !== host || !host.isSharing || host.directShare !== share)
        throw Error('发送端未能切换到兼容的 H.264 编码');
      host.directCodec = 'h264';
      host.directCodecFallback = false;
      for (const entry of sessions.values()) if (entry.share === share) end(entry);
    })().finally(()=>codecChanges.delete(share));
    codecChanges.set(share,change);
    return change;
  }
  return {
    prune() { for (const entry of sessions.values()) if (!valid(entry)) end(entry); },
    bind(socket, requireMember, handle) {
      handle('direct-share-fallback-encoder', async () => {
        const host=requireMember();
        if (!host.isSharing || !host.directShare || !host.directCodecFallback) throw Error('当前共享无法切换编码');
        for (const entry of sessions.values()) {
          if (entry.share === host.directShare && !entry.videoCodecs?.includes('h264'))
            throw Error('有观众尚未确认支持 H.264');
        }
        await useH264(host,socket.id,host.directShare);
      });
      handle('direct-share-watch', async ({ target, videoCodecs } = {}) => {
        const guest = requireMember(), host = members.get(target);
        if (!host?.isSharing || !host.directShare || host === guest || !guest.channelId ||
          guest.channelId !== host.channelId || !privateIp(guest.virtualIp) || !privateIp(host.virtualIp)) throw Error('当前频道没有可直连的共享');
        if (videoCodecs !== undefined && (!Array.isArray(videoCodecs) || videoCodecs.length > 2 ||
          !videoCodecs.length || videoCodecs.some(codec => codec !== 'h264' && codec !== 'av1'))) throw Error('无效的直连解码能力');
        const share = host.directShare, channel = guest.channelId, viewerOrder = guest.channelJoinedOrder;
        const checkSlot = () => {
          if (viewers.has(socket.id)) throw Error('请先退出当前直连观看');
          const limit = host.directShareLimit || 1;
          if ([...sessions.values()].filter(entry=>entry.publisher===target).length >= limit)
            throw Error(`直连共享已达到 ${limit} 位远端观众上限`);
        };
        checkSlot();
        if (codecChanges.has(share)) await codecChanges.get(share);
        if (host.directCodec && videoCodecs && !videoCodecs.includes(host.directCodec)) {
          if (host.directCodecFallback && videoCodecs.includes('h264')) await useH264(host,target,share);
          else throw Error(`观看端不支持当前共享的 ${host.directCodec.toUpperCase()} 编码`);
        }
        if (requireMember() !== guest || members.get(target) !== host || guest.channelId !== channel ||
          guest.channelJoinedOrder !== viewerOrder || !host.isSharing || host.channelId !== channel || host.directShare !== share)
          throw Error('直连会话已失效');
        checkSlot();
        const entry = { id:randomUUID(), publisher:target, viewer:socket.id, host, guest,
          share:host.directShare, channel:guest.channelId, viewerOrder:guest.channelJoinedOrder, phase:'waiting',
          codec:host.directCodec, videoCodecs };
        sessions.set(entry.id, entry); viewers.set(socket.id, entry);
        entry.timer = setTimeout(() => end(entry), 15000); entry.timer.unref();
        io.to(target).emit('direct-share-request', { id:entry.id, viewer:socket.id, virtualIp:guest.virtualIp });
        return { id:entry.id, virtualIp:host.virtualIp };
      });
      handle('direct-share-offer', async ({ id, sdp } = {}) => {
        requireMember();
        const entry = sessions.get(id);
        if (!entry || entry.publisher !== socket.id || entry.phase !== 'waiting' || !valid(entry)) throw Error('直连会话已失效');
        // OBS WHIP can send its offer before it has any ICE candidates. Its
        // outbound check reaches the viewer through the candidate in the answer.
        const offer = validateDescription(sdp, entry.host.virtualIp, { allowEmpty:true });
        if (entry.codec) {
          const section = offer.split('\r\nm=').find(part => part.startsWith('video '));
          const codec = section?.match(/a=rtpmap:\d+ (H264|AV1)\/90000(?:\r|$)/i)?.[1].toLowerCase();
          if (codec !== entry.codec || (entry.videoCodecs && !entry.videoCodecs.includes(codec)))
            throw Error('发送端实际编码与直连协商不一致');
        }
        entry.phase = 'negotiating';
        try {
          const viewer = io.sockets.sockets.get(entry.viewer);
          if (!viewer) throw Error('观众已离开频道');
          const answer = await viewer.timeout(6500).emitWithAck('direct-share-offer', { id, from:socket.id, sdp:offer });
          if (sessions.get(id) !== entry || !valid(entry)) throw Error('直连会话已失效');
          const description = validateDescription(answer?.sdp, entry.guest.virtualIp);
          entry.phase = 'active'; clearTimeout(entry.timer);
          return { sdp:description };
        } catch { end(entry); throw Error('直连协商失败，请使用常规共享'); }
      });
      handle('direct-share-end', ({ id } = {}) => {
        requireMember(); const entry = sessions.get(id);
        if (entry && [entry.publisher, entry.viewer].includes(socket.id)) end(entry);
      });
    },
  };
}

module.exports = { createDirectShareSignaling };
