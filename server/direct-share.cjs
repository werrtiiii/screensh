const { randomUUID } = require('node:crypto');
const { privateIp } = require('./network-settings.cjs');
const { planRelay } = require('./direct-share-relay-plan.cjs');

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

const ROUTE_TTL = 6500;
const REPLAN_INTERVAL = 60000;
const REPLAN_DEBOUNCE = 5000;
const RELAY_RETRY_DELAY = 20000;

function createDirectShareSignaling({ members, io, now=Date.now }) {
  const sessions = new Map(), viewers = new Map(), reservations = new Map();
  const routes = new Map(), shareSignatures = new Map(), lastSharePlanAt = new Map(), migrations = new Map();
  const codecChanges = new Map(), suspended = new Map();
  const participant = id => members.get(id) ?? suspended.get(id);
  const current = watch => participant(watch.origin) === watch.host && participant(watch.viewer) === watch.guest &&
    watch.host.isSharing && watch.host.directShare === watch.share && watch.host.channelId === watch.channel &&
    watch.guest.channelId === watch.channel && watch.guest.channelJoinedOrder === watch.viewerOrder;
  function route(from, to) {
    const snapshot = routes.get(from), sender = participant(from), receiver = participant(to);
    if (!sender || !receiver || sender.channelId !== receiver.channelId || snapshot?.member !== sender ||
      snapshot.order !== sender.channelJoinedOrder || now() - snapshot.at >= ROUTE_TTL) return;
    const peer = snapshot.peers.get(receiver.virtualIp);
    if (peer?.member === receiver && peer.order === receiver.channelJoinedOrder) return peer.kind;
  }
  const mutual = (a,b) => route(a,b)==='p2p' && route(b,a)==='p2p';
  function originRoute(watch) {
    const a = route(watch.origin,watch.viewer), b = route(watch.viewer,watch.origin);
    if (a==='relay'||b==='relay') return 'relay';
    if (a==='p2p'&&b==='p2p') return 'p2p';
  }
  function donorFor(watch, publisher) {
    const donor = viewers.get(publisher);
    return donor?.allowRelay && donor.share === watch.share && current(donor) && donor.active?.ready &&
      donor.active.publisher === donor.origin && !donor.pending && mutual(publisher,watch.viewer) ? donor : null;
  }
  function valid(entry) {
    const { watch } = entry;
    if (!current(watch)) return false;
    if (entry.publisher === watch.origin) return true;
    return reservations.get(entry.publisher) === entry &&
      participant(entry.publisher) === entry.sender && donorFor(watch,entry.publisher)?.active.id === entry.upstream;
  }
  function closeEntry(entry) {
    if (!entry || !sessions.delete(entry.id)) return;
    const {watch} = entry;
    if (watch.active === entry) watch.active = null;
    if (watch.pending === entry) watch.pending = null;
    if (reservations.get(entry.publisher) === entry) reservations.delete(entry.publisher);
    clearTimeout(entry.timer);
    for (const socketId of [entry.publisher,watch.viewer]) io.to(socketId).emit('direct-share-ended',{id:entry.id});
  }
  function leave(watch) {
    viewers.delete(watch.viewer);
    if (watch.version) io.to(watch.viewer).emit('direct-share-relay-ended',{watchId:watch.id});
    closeEntry(watch.pending);
    closeEntry(watch.active);
  }
  const relayCoolingDown = (watch,publisher) => (watch.failedDonors.get(publisher)??0)>now();
  function candidates(watch) {
    return [...viewers.keys()].filter(id=>id!==watch.viewer && !reservations.has(id) && members.has(id) && donorFor(watch,id) && !relayCoolingDown(watch,id))
      .sort((a,b)=>Number(originRoute(viewers.get(b))==='p2p')-Number(originRoute(viewers.get(a))==='p2p') ||
        viewers.get(a).viewerOrder-viewers.get(b).viewerOrder);
  }
  function open(watch, publisher = watch.origin) {
    const donor = publisher === watch.origin ? null : donorFor(watch,publisher);
    if (!members.has(watch.origin) || !members.has(watch.viewer) || !members.has(publisher)) return;
    if (watch.pending || (publisher !== watch.origin && (!donor || reservations.has(publisher) || reservations.has(watch.viewer) || relayCoolingDown(watch,publisher)))) return;
    const id = randomUUID(), sender = members.get(publisher);
    const entry = { id, watch, sender, publisher, viewer:watch.viewer, share:watch.share,
      phase:'waiting', codec:watch.host.directCodec, videoCodecs:watch.videoCodecs, upstream:donor?.active.id };
    sessions.set(id,entry);
    watch.pending = entry;
    if (donor) reservations.set(publisher,entry);
    entry.timer = setTimeout(()=>lost(entry),donor?7500:15000);
    entry.timer.unref();
    const data = { id, viewer:watch.viewer, virtualIp:watch.guest.virtualIp };
    if (donor) io.to(publisher).emit('direct-share-relay-request',{...data, upstream:entry.upstream});
    else io.to(publisher).emit('direct-share-request',data);
    return watch.version ? { id, watchId:watch.id, from:publisher, virtualIp:sender.virtualIp, relayVersion:1 } : { id, virtualIp:sender.virtualIp };
  }
  function lost(entry) {
    if (!sessions.has(entry.id)) return;
    const {watch} = entry;
    if (!watch.version || !current(watch)) { leave(watch); return; }
    const wasActive = watch.active === entry;
    if (entry.upstream) watch.failedDonors.set(entry.publisher,now()+RELAY_RETRY_DELAY);
    if (watch.active && !wasActive) migrations.delete(watch.share);
    closeEntry(entry);
    const child = reservations.get(watch.viewer);
    if (child && !valid(child)) lost(child);
    if (watch.active || watch.pending) return;
    const alternative = wasActive ? candidates(watch).find(id=>id!==entry.publisher) : undefined;
    if (entry.publisher !== watch.origin || alternative) {
      if (!open(watch,alternative)) watch.needsDirect = true;
    } else leave(watch);
  }
  function prune() {
    for (const watch of viewers.values()) {
      if (!current(watch)) { leave(watch); continue; }
      for (const [donor,until] of watch.failedDonors) if (until<=now()) watch.failedDonors.delete(donor);
    }
    for (const entry of reservations.values()) if (!valid(entry)) lost(entry);
    for (const [id,snapshot] of routes) if (participant(id)!==snapshot.member || now()-snapshot.at>=ROUTE_TTL) routes.delete(id);
  }
  function planFor(group) {
    const edges = new Map();
    for (const donor of group) {
      if (!donor.allowRelay) continue;
      edges.set(donor.viewer,group.filter(watch=>watch!==donor && !relayCoolingDown(watch,donor.viewer) && mutual(donor.viewer,watch.viewer)));
    }
    return planRelay(group,edges,originRoute);
  }
  function advancePlan(share, plan) {
    const group = [...viewers.values()].filter(watch=>watch.share===share && watch.version && current(watch));
    if (group.some(watch=>watch.pending)) return;
    // First free a required donor, so an intermediate state can never create two hops.
    for (const watch of group) {
      if (!plan.has(watch.viewer) && watch.active?.publisher !== watch.origin) {
        open(watch); return;
      }
    }
    for (const watch of group) {
      const next = plan.get(watch.viewer);
      if (next && next!==watch.active?.publisher && !reservations.has(next) && !reservations.has(watch.viewer) && donorFor(watch,next)) {
        if (open(watch,next)) return;
      }
    }
    for (const watch of group) {
      if (watch.active?.publisher !== watch.origin && plan.get(watch.viewer)!==watch.active?.publisher) {
        open(watch); return;
      }
    }
    migrations.delete(share);
  }
  function groupSignature(group) {
    const sorted = [...group].sort((a, b) => a.viewer.localeCompare(b.viewer));
    const nodes = sorted.map(w => `${w.viewer}:${originRoute(w) ?? '-'}:${w.allowRelay ? 1 : 0}`);
    const edges = [];
    for (const donor of sorted) {
      if (!donor.allowRelay) continue;
      for (const child of sorted) {
        if (child !== donor && !relayCoolingDown(child, donor.viewer) && mutual(donor.viewer, child.viewer)) {
          edges.push(`${donor.viewer}>${child.viewer}`);
        }
      }
    }
    return `${nodes.join(',')}|${edges.join(',')}`;
  }
  let lastPlanAt = now();
  function tick() {
    prune();
    for (const watch of viewers.values()) {
      if (watch.needsDirect && !watch.active && !watch.pending && open(watch)) watch.needsDirect = false;
    }
    const groups = new Map();
    for (const watch of viewers.values()) {
      if (!watch.version || !watch.active?.ready || !members.has(watch.viewer) || !members.has(watch.origin)) continue;
      if (!groups.has(watch.share)) groups.set(watch.share, []);
      groups.get(watch.share).push(watch);
    }
    for (const share of [...shareSignatures.keys()]) {
      if (!groups.has(share)) {
        shareSignatures.delete(share);
        lastSharePlanAt.delete(share);
      }
    }
    const periodicDue = now() - lastPlanAt >= REPLAN_INTERVAL;
    if (periodicDue) lastPlanAt = now();
    for (const [share, group] of groups) {
      const sig = groupSignature(group);
      const previous = shareSignatures.get(share);
      if (previous === undefined) {
        shareSignatures.set(share, sig);
        lastSharePlanAt.set(share, now());
        continue;
      }
      const lastAt = lastSharePlanAt.get(share) ?? 0;
      if (sig !== previous && (periodicDue || now() - lastAt >= REPLAN_DEBOUNCE)) {
        shareSignatures.set(share, sig);
        lastSharePlanAt.set(share, now());
        const plan = planFor(group);
        const differs = group.some(w => (plan.get(w.viewer) ?? w.origin) !== w.active?.publisher);
        if (differs) migrations.set(share, plan);
      }
    }
    for (const [share,plan] of migrations) advancePlan(share,plan);
  }
  function useH264(host, publisher, share) {
    if (codecChanges.has(share)) return codecChanges.get(share);
    const change = (async()=>{
      const sender = io.sockets.sockets.get(publisher);
      const result = await sender?.timeout(6500).emitWithAck('direct-share-codec-request', { from:host.directCodec, to:'h264' });
      if (!result?.ok || members.get(publisher) !== host || !host.isSharing || host.directShare !== share)
        throw Error('共享者未能切换到兼容的 H.264 编码');
      host.directCodec = 'h264';
      host.directCodecFallback = false;
      for (const watch of viewers.values()) if (watch.share === share) leave(watch);
    })().finally(()=>codecChanges.delete(share));
    codecChanges.set(share,change);
    return change;
  }
  function promote(entry) {
    const {watch} = entry, previous = watch.active;
    entry.ready = true;
    watch.active = entry;
    watch.pending = null;
    clearTimeout(entry.timer);
    closeEntry(previous);
  }
  function resume(oldId, id, user) {
    const previous = suspended.get(oldId);
    if (!previous || previous.key !== user.key || previous.channelId !== user.channelId || previous.virtualIp !== user.virtualIp) return;
    suspended.delete(oldId);
    const viewer = viewers.get(oldId);
    if (viewer) {
      viewers.delete(oldId);
      viewers.set(id,viewer);
    }
    for (const watch of viewers.values()) {
      if (watch.origin === oldId) { watch.origin = id; watch.host = user; }
      if (watch.viewer === oldId) { watch.viewer = id; watch.guest = user; }
      if (watch.failedDonors.has(oldId)) {
        watch.failedDonors.set(id,watch.failedDonors.get(oldId));
        watch.failedDonors.delete(oldId);
      }
    }
    const reservation = reservations.get(oldId);
    if (reservation) { reservations.delete(oldId); reservations.set(id,reservation); }
    for (const entry of sessions.values()) {
      if (entry.publisher === oldId) { entry.publisher = id; entry.sender = user; }
      if (entry.viewer === oldId) entry.viewer = id;
    }
    const routeSnapshot = routes.get(oldId);
    if (routeSnapshot) { routes.delete(oldId); routes.set(id,{...routeSnapshot,member:user}); }
    for (const snapshot of routes.values()) {
      const peer = snapshot.peers.get(user.virtualIp);
      if (peer?.member === previous) peer.member = user;
    }
    migrations.clear();
    if (viewer && !viewer.active) leave(viewer);
    return {
      outputs: [...sessions.values()].filter(entry=>entry.publisher===id && entry.phase==='active').map(entry=>entry.id),
      ...(viewer?.active ? {watch:{target:viewer.origin,active:viewer.active.id,...(viewer.version ? {watchId:viewer.id} : {})}} : {}),
    };
  }
  return {
    prune, tick, resume,
    suspend(id,user) {
      if (!user.directResume && !viewers.get(id)?.resume) return;
      suspended.set(id,user);
      for (const watch of viewers.values()) {
        if (watch.pending && [watch.viewer,watch.origin,watch.pending.publisher].includes(id)) {
          if (!watch.active) leave(watch);
          else closeEntry(watch.pending);
        }
      }
    },
    expire(id) { suspended.delete(id); },
    isSuspended(id) { return suspended.has(id); },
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
      handle('direct-share-watch', async ({ target, videoCodecs, relayVersion, allowRelay, shareId, confirmPlayback, directResume } = {}) => {
        const guest = requireMember(), host = members.get(target);
        if (!host?.isSharing || !host.directShare || host === guest || !guest.channelId ||
          guest.channelId !== host.channelId || !privateIp(guest.virtualIp) || !privateIp(host.virtualIp)) throw Error('当前频道没有可直连的共享');
        if (videoCodecs !== undefined && (!Array.isArray(videoCodecs) || videoCodecs.length > 3 ||
          !videoCodecs.length || videoCodecs.some(codec => !['h264','hevc','av1'].includes(codec)))) throw Error('无效的直连解码能力');
        if (shareId && shareId!==host.directShare) throw Error('屏幕共享已结束');
        const share = host.directShare, channel = guest.channelId, viewerOrder = guest.channelJoinedOrder;
        const checkSlot = () => {
          if (viewers.has(socket.id)) throw Error('请先退出当前直连观看');
        };
        checkSlot();
        if (codecChanges.has(share)) await codecChanges.get(share);
        const codecs = videoCodecs ?? (host.directCodec === 'hevc' ? ['h264'] : undefined);
        if (host.directCodec && codecs && !codecs.includes(host.directCodec)) {
          if (host.directCodecFallback && codecs.includes('h264')) await useH264(host,target,share);
          else throw Error(`观看端不支持当前共享的 ${host.directCodec.toUpperCase()} 编码`);
        }
        if (requireMember() !== guest || members.get(target) !== host || guest.channelId !== channel ||
          guest.channelJoinedOrder !== viewerOrder || !host.isSharing || host.channelId !== channel || host.directShare !== share)
          throw Error('观看连接已失效，请重新观看');
        checkSlot();
        const watch = { id:randomUUID(), origin:target, viewer:socket.id, host, guest, share, channel, viewerOrder,
          version:host.directRelayVersion===1 && relayVersion===1, allowRelay:allowRelay===true, resume:directResume===true, confirmPlayback:confirmPlayback===true, videoCodecs:codecs, failedDonors:new Map() };
        viewers.set(socket.id,watch);
        const opened = open(watch,watch.version ? candidates(watch)[0] : undefined);
        if (!opened) {
          viewers.delete(socket.id);
          throw Error('观看连接已失效，请重新观看');
        }
        return opened;
      });
      handle('direct-share-relay-routes', ({rows} = {}) => {
        const member=requireMember();
        if (!Array.isArray(rows) || rows.length>2048) throw Error('无效的分流路由');
        const peers=new Map(), byIp=new Map();
        for (const peer of [...members.values(),...suspended.values()]) if (peer!==member && member.channelId && peer.channelId===member.channelId) byIp.set(peer.virtualIp,peer);
        for (const row of rows) {
          const peer=byIp.get(row?.ip);
          const kind=row?.route==='p2p' ? 'p2p' : /^relay\(\d+\)$/.test(row?.route) ? 'relay' : null;
          if (peer && kind) peers.set(row.ip,{member:peer,order:peer.channelJoinedOrder,kind});
        }
        routes.set(socket.id,{member,order:member.channelJoinedOrder,at:now(),peers});
        prune();
      });
      handle('direct-share-relay-consent', ({watchId,allowRelay} = {}) => {
        requireMember();
        const watch=viewers.get(socket.id);
        if (!watch?.version || watch.id!==watchId) throw Error('观看连接已失效，请重新观看');
        watch.allowRelay=allowRelay===true;
        prune();
      });
      handle('direct-share-relay-ready', ({id} = {}) => {
        requireMember();
        const entry=sessions.get(id), watch=entry?.watch;
        if (!watch?.version || watch.viewer!==socket.id || watch.pending!==entry || entry.phase!=='active' || !valid(entry))
          throw Error('观看连接已失效，请重新观看');
        if (entry.provisional) return;
        if (watch.active && watch.confirmPlayback) {
          entry.provisional = true;
          clearTimeout(entry.timer);
          entry.timer = setTimeout(()=>lost(entry),1000).unref();
          io.to(watch.viewer).emit('direct-share-relay-commit',{id,watchId:watch.id,provisional:true});
          return;
        }
        io.to(watch.viewer).emit('direct-share-relay-commit',{id,watchId:watch.id});
        promote(entry);
      });
      handle('direct-share-relay-presented', ({id} = {}) => {
        requireMember();
        const entry=sessions.get(id), watch=entry?.watch;
        if (!entry?.provisional || watch.viewer!==socket.id || !valid(entry)) throw Error('观看连接已失效，请重新观看');
        if (watch.active===entry) return;
        if (watch.pending!==entry) throw Error('观看连接已失效，请重新观看');
        io.to(watch.viewer).emit('direct-share-relay-commit',{id,watchId:watch.id});
        promote(entry);
      });
      handle('direct-share-relay-leave', ({watchId} = {}) => {
        requireMember();
        const watch=viewers.get(socket.id);
        if (watch?.version && watch.id===watchId) leave(watch);
        prune();
      });
      handle('direct-share-offer', async ({ id, sdp } = {}) => {
        requireMember();
        const entry = sessions.get(id);
        if (!entry || entry.publisher !== socket.id || entry.phase !== 'waiting' || !valid(entry)) throw Error('观看连接已失效，请重新观看');
        // OBS WHIP can send its offer before it has any ICE candidates. Its
        // outbound check reaches the viewer through the candidate in the answer.
        const offer = validateDescription(sdp, entry.sender.virtualIp, { allowEmpty:!entry.upstream });
        if (entry.codec) {
          const section = offer.split('\r\nm=').find(part => part.startsWith('video '));
          const rtpCodec = section?.match(/a=rtpmap:\d+ (H264|H265|HEVC|AV1)\/90000(?:\r|$)/i)?.[1].toLowerCase();
          const codec = rtpCodec === 'h265' ? 'hevc' : rtpCodec;
          if (codec !== entry.codec || (entry.videoCodecs && !entry.videoCodecs.includes(codec)))
            throw Error('共享者实际编码与直连协商不一致');
        }
        entry.phase = 'negotiating';
        try {
          const viewer = io.sockets.sockets.get(entry.viewer);
          if (!viewer) throw Error('观众已离开频道');
          const answer = await viewer.timeout(entry.watch.version ? 9000 : 6500).emitWithAck('direct-share-offer', { id, from:socket.id, sdp:offer,
            ...(entry.watch.version ? {watchId:entry.watch.id,origin:entry.watch.origin,virtualIp:entry.sender.virtualIp,relay:!!entry.upstream} : {}) });
          if (sessions.get(id) !== entry || !valid(entry)) throw Error('观看连接已失效，请重新观看');
          const description = validateDescription(answer?.sdp, entry.watch.guest.virtualIp);
          entry.phase = 'active';
          if (!entry.watch.version) { entry.watch.active=entry; entry.watch.pending=null; clearTimeout(entry.timer); }
          return { sdp:description };
        } catch { lost(entry); throw Error('直连协商失败，请使用常规共享'); }
      });
      handle('direct-share-end', ({ id } = {}) => {
        requireMember(); const entry = sessions.get(id);
        if (entry && [entry.publisher, entry.viewer].includes(socket.id)) lost(entry);
      });
    },
  };
}

module.exports = { createDirectShareSignaling };
